/**
 * クライアント側の状態（F0 所有）
 *
 * - currentUser（GET /api/auth/me の結果）
 * - masters キャッシュ（GET /api/masters。refreshMasters() で再取得）
 * - lookup ヘルパ: categoryName(id) / paymentMethodName(id) / taxCodeName(code) / departmentName(id) / userName(id) / accountName(code) / roleName(code)
 * - select 用 options ヘルパ: categoryOptions() 等
 * - hasRole('ACCOUNTING') / isAdmin()
 *
 * GET /api/masters の想定形（B0 実装。キー名は defensively に別名も受ける）:
 *   { categories:[{id,code,name,account_code,default_tax_code,is_active,sort_order}],
 *     payment_methods:[{id,code,name,credit_account_code,settlement_type,is_active,sort_order}],
 *     tax_codes:[{code,name,rate,deductible_rate,tax_account_code,valid_from,valid_to,is_active,sort_order}],
 *     departments:[{id,code,name,parent_id,manager_user_id,sort_order,is_active}],
 *     users:[{id,login_id,name,department_id,is_active}],
 *     accounts:[{code,name,kind,is_active,sort_order}],
 *     roles:[{code,name,is_system}],
 *     settings:{company_name,tax_rounding,fiscal_year_start_month,small_amount_special,show_demo_hint} }
 */
import { api } from './api.js';
import { ROLE_NAMES } from './ui.js';

const state = {
  /** @type {null | object} */
  user: null,
  /** @type {null | object} */
  masters: null,
  mastersLoadedAt: 0,
  /** マスタ再取得中の Promise（多重呼出の合流用） */
  loading: null,
};

/* ============================================================
   ユーザー
   ============================================================ */

/** 現在のログインユーザー（未ログインは null） */
export function getUser() {
  return state.user;
}

/**
 * ログインユーザーを設定する（ログイン成功時 / GET /auth/me 後）。
 * @param {object|null} user
 */
export function setUser(user) {
  state.user = user ? normalizeUser(user) : null;
  return state.user;
}

/**
 * /auth/me または /auth/login の応答をユーザーオブジェクトに正規化する。
 * roles は文字列コード配列に統一（サーバが [{code,name}] を返しても可）。
 * @param {object} u
 */
export function normalizeUser(u) {
  const src = u && u.user && typeof u.user === 'object' ? u.user : u;
  const roles = roleCodes(src && src.roles);
  return { ...src, roles, must_change_password: Number(src && src.must_change_password ? 1 : 0) };
}

/**
 * roles の表現揺れ（['ADMIN'] / [{code:'ADMIN'}] / 'ADMIN,ACCOUNTING'）をコード配列へ。
 * @param {any} roles
 * @returns {string[]}
 */
export function roleCodes(roles) {
  if (!roles) return [];
  if (typeof roles === 'string') return roles.split(',').map((s) => s.trim()).filter(Boolean);
  if (!Array.isArray(roles)) return [];
  return roles.map((r) => (typeof r === 'string' ? r : r && (r.code ?? r.role_code))).filter(Boolean);
}

/**
 * いずれかのロールを持つか。
 * @param {...(string|string[])} codes 例: hasRole('ACCOUNTING', 'ADMIN') / hasRole(['ACCOUNTING','ADMIN'])
 */
export function hasRole(...codes) {
  const u = state.user;
  if (!u) return false;
  const want = codes.flat().filter(Boolean);
  if (want.length === 0) return true;
  return want.some((c) => u.roles.includes(c));
}

export function isAdmin() { return hasRole('ADMIN'); }
export function isAccounting() { return hasRole('ACCOUNTING'); }

/** 自分が部門長である部門（/auth/me の manager_of があればそれ、無ければマスタから導出） */
export function managedDepartments(user = state.user) {
  if (!user) return [];
  // B0 の /auth/me は is_manager_of（部門 id または {id,name} の配列）。他の名前も受ける
  const direct = user.is_manager_of ?? user.manager_of ?? user.managed_departments ?? user.manager_departments;
  if (Array.isArray(direct)) {
    return direct.map((d) => (d && typeof d === 'object' ? d : department(d) || { id: d, name: `#${d}` }));
  }
  const m = getMasters();
  return (m.departments || []).filter((d) => Number(d.manager_user_id) === Number(user.id));
}

/** すべてクリア（ログアウト時） */
export function clearAll() {
  state.user = null;
  state.masters = null;
  state.mastersLoadedAt = 0;
  state.loading = null;
}

/* ============================================================
   マスタ
   ============================================================ */

const EMPTY = Object.freeze({
  categories: [], payment_methods: [], tax_codes: [], departments: [], users: [], accounts: [], roles: [], settings: {},
});

function pick(obj, keys) {
  for (const k of keys) if (obj && Array.isArray(obj[k])) return obj[k];
  return [];
}

/**
 * /masters の応答を標準形へ正規化し、id/code 引きの Map を用意する。
 * @param {object} raw
 */
export function normalizeMasters(raw) {
  const src = raw && raw.masters && typeof raw.masters === 'object' ? raw.masters : (raw || {});
  const m = {
    categories: pick(src, ['categories', 'expense_categories', 'expenseCategories']),
    payment_methods: pick(src, ['payment_methods', 'paymentMethods']),
    tax_codes: pick(src, ['tax_codes', 'taxCodes']),
    departments: pick(src, ['departments']),
    users: pick(src, ['users']),
    accounts: pick(src, ['accounts']),
    roles: pick(src, ['roles']),
    settings: (src.settings && typeof src.settings === 'object') ? src.settings : (src.app_settings || {}),
  };
  m.byId = {
    category: new Map(m.categories.map((x) => [Number(x.id), x])),
    payment_method: new Map(m.payment_methods.map((x) => [Number(x.id), x])),
    tax_code: new Map(m.tax_codes.map((x) => [String(x.code), x])),
    department: new Map(m.departments.map((x) => [Number(x.id), x])),
    user: new Map(m.users.map((x) => [Number(x.id), x])),
    account: new Map(m.accounts.map((x) => [String(x.code), x])),
    role: new Map(m.roles.map((x) => [String(x.code), x])),
  };
  return m;
}

/**
 * マスタを取得する（キャッシュあり）。
 * @param {{ force?: boolean }} [opts]
 * @returns {Promise<object>}
 */
export async function loadMasters({ force = false } = {}) {
  if (state.masters && !force) return state.masters;
  if (state.loading) return state.loading;
  state.loading = (async () => {
    try {
      const raw = await api.get('/masters');
      state.masters = normalizeMasters(raw);
      state.mastersLoadedAt = Date.now();
      return state.masters;
    } finally {
      state.loading = null;
    }
  })();
  return state.loading;
}

/** マスタを再取得する（マスタ保守画面で保存後に呼ぶ） */
export function refreshMasters() {
  return loadMasters({ force: true });
}

/** 読み込み済みマスタ（未取得なら空の標準形） */
export function getMasters() {
  return state.masters || { ...EMPTY, byId: normalizeMasters({}).byId };
}

/* ---- 単体 lookup ---- */

/** @param {number|string|null|undefined} id */
export function category(id) { return id === null || id === undefined ? null : getMasters().byId.category.get(Number(id)) || null; }
/** @param {number|string|null|undefined} id */
export function paymentMethod(id) { return id === null || id === undefined ? null : getMasters().byId.payment_method.get(Number(id)) || null; }
/** @param {string|null|undefined} code */
export function taxCode(code) { return code === null || code === undefined ? null : getMasters().byId.tax_code.get(String(code)) || null; }
/** @param {number|string|null|undefined} id */
export function department(id) { return id === null || id === undefined ? null : getMasters().byId.department.get(Number(id)) || null; }
/** @param {number|string|null|undefined} id */
export function userRef(id) { return id === null || id === undefined ? null : getMasters().byId.user.get(Number(id)) || null; }
/** @param {string|null|undefined} code */
export function account(code) { return code === null || code === undefined ? null : getMasters().byId.account.get(String(code)) || null; }
/** @param {string|null|undefined} code */
export function role(code) { return code === null || code === undefined ? null : getMasters().byId.role.get(String(code)) || null; }

/* ---- 名称 lookup（見つからなければ '#id' / code を返す。null は ''） ---- */

/** @param {number|string|null|undefined} id */
export function categoryName(id) { if (id === null || id === undefined || id === '') return ''; const x = category(id); return x ? x.name : `#${id}`; }
/** @param {number|string|null|undefined} id */
export function paymentMethodName(id) { if (id === null || id === undefined || id === '') return ''; const x = paymentMethod(id); return x ? x.name : `#${id}`; }
/** @param {string|null|undefined} code */
export function taxCodeName(code) { if (code === null || code === undefined || code === '') return ''; const x = taxCode(code); return x ? x.name : String(code); }
/** @param {number|string|null|undefined} id */
export function departmentName(id) { if (id === null || id === undefined || id === '') return ''; const x = department(id); return x ? x.name : `#${id}`; }
/** @param {number|string|null|undefined} id */
export function userName(id) { if (id === null || id === undefined || id === '') return ''; const x = userRef(id); return x ? x.name : `#${id}`; }
/** @param {string|null|undefined} code */
export function accountName(code) { if (code === null || code === undefined || code === '') return ''; const x = account(code); return x ? x.name : String(code); }
/** 「6110 旅費交通費」形式 @param {string|null|undefined} code */
export function accountLabel(code) { if (code === null || code === undefined || code === '') return ''; const x = account(code); return x ? `${x.code} ${x.name}` : String(code); }
/** @param {string|null|undefined} code */
export function roleName(code) { if (code === null || code === undefined || code === '') return ''; const x = role(code); return x ? x.name : (ROLE_NAMES[code] ?? String(code)); }

/**
 * 部門の階層パス（例: '経営 / 営業部'）。深さ上限 20。
 * @param {number|string|null|undefined} id
 * @param {string} [sep]
 */
export function departmentPath(id, sep = ' / ') {
  const names = [];
  let cur = department(id);
  let guard = 0;
  while (cur && guard < 20) {
    names.unshift(cur.name);
    cur = cur.parent_id === null || cur.parent_id === undefined ? null : department(cur.parent_id);
    guard += 1;
  }
  return names.join(sep);
}

/** 設定（会社名など） */
export function settings() {
  return getMasters().settings || {};
}

/** 会社名（未設定は空文字） */
export function companyName() {
  const s = settings();
  return s.company_name ?? s.companyName ?? '';
}

/* ---- select 用 options ---- */

function isActive(x) {
  return x.is_active === undefined || x.is_active === null || x.is_active === 1 || x.is_active === true;
}

/**
 * 汎用 options 変換。
 * @param {any[]} list
 * @param {{ value?: string, label?: (x: any) => string, activeOnly?: boolean, includeValue?: any, includeLabel?: string|null }} [opts]
 *   includeValue: 編集中の既存値。list に無い値（GET /masters は有効行のみ返すため、無効化されたマスタはここに現れない）でも
 *                 「includeLabel（無効）」（includeLabel が無ければ「#値（無効）」）の選択肢を末尾に補い、選択状態を落とさない。
 *   includeLabel: includeValue の表示名（API 応答のスナップショット列 category_name / department_name 等を渡す）
 */
export function toOptions(list, { value = 'id', label = (x) => x.name, activeOnly = true, includeValue, includeLabel } = {}) {
  const hasInclude = includeValue !== undefined && includeValue !== null && includeValue !== '';
  const out = (list || [])
    .filter((x) => !activeOnly || isActive(x) || (hasInclude && String(x[value]) === String(includeValue)))
    .map((x) => ({ value: x[value], label: isActive(x) ? label(x) : `${label(x)}（無効）`, disabled: false }));
  if (hasInclude && !out.some((o) => String(o.value) === String(includeValue))) {
    const name = includeLabel !== undefined && includeLabel !== null && includeLabel !== '' ? String(includeLabel) : `#${includeValue}`;
    out.push({ value: includeValue, label: `${name}（無効）`, disabled: false });
  }
  return out;
}

export function categoryOptions(opts = {}) { return toOptions(getMasters().categories, opts); }
export function paymentMethodOptions(opts = {}) { return toOptions(getMasters().payment_methods, opts); }
export function taxCodeOptions(opts = {}) { return toOptions(getMasters().tax_codes, { value: 'code', ...opts }); }
export function departmentOptions(opts = {}) { return toOptions(getMasters().departments, opts); }
export function userOptions(opts = {}) { return toOptions(getMasters().users, { label: (x) => (x.login_id ? `${x.name}（${x.login_id}）` : x.name), ...opts }); }
/**
 * 勘定科目 options（kind で絞り込み可）。
 * @param {{ kind?: string|string[], includeValue?: any, activeOnly?: boolean }} [opts]
 */
export function accountOptions({ kind, ...opts } = {}) {
  const kinds = kind ? [kind].flat() : null;
  const list = getMasters().accounts.filter((a) => !kinds || kinds.includes(a.kind));
  return toOptions(list, { value: 'code', label: (x) => `${x.code} ${x.name}`, ...opts });
}
export function roleOptions(opts = {}) { return toOptions(getMasters().roles, { value: 'code', activeOnly: false, ...opts }); }

/** デバッグ・テスト用に内部状態を参照する */
export function _state() {
  return state;
}
