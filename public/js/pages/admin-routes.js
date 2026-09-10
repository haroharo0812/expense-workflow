/**
 * 承認ルート設計（F4 所有）
 *   #/admin/routes            一覧（コード・名称・優先度・条件・ステップ・既定・有効・更新日時）+ 新規 / 編集 / 複製 / 無効化
 *   #/admin/routes/new        新規（?copy=<id> で複製元を読み込む）
 *   #/admin/routes/:id        編集: 2 カラム（左 = ヘッダ・条件・ステップ表、右 = 定義チェック・テスト実行・JSON 入出力）
 *   #/admin/routes?id=<id>    → #/admin/routes/<id> へ転送（F3 の IN_USE 表示からのリンク互換）
 *
 * API（docs/dev/API_SHAPES.md B3 節・B1 節。応答の condition_json / steps_json はパース済み）:
 *   GET    /admin/approval-routes?limit=500&is_active=&q=   → { items, total }
 *   GET    /admin/approval-routes/:id                        → ルート詳細（report_count 付き）
 *   POST   /admin/approval-routes                            → 201 詳細 + warnings
 *   PUT    /admin/approval-routes/:id                        → 200 詳細 + warnings（部分更新。{is_active:0} だけでも可）
 *   DELETE /admin/approval-routes/:id                        → { deleted:1 } / 409 IN_USE（申請が参照）
 *   POST   /admin/approval-routes/test                       → { matched_route, matched, by_default, shadowed_by[], steps[], warnings[], errors[], subject }
 *          body: { applicant_id, amount, category_ids, payment_method_ids, department_id?, submit_date?, route: { id?, code, name, priority, is_default, condition_json, steps_json } }
 *
 * 保存前に public/js/shared/validators.mjs の validateRoute（サーバと同一）を実行し、errors を該当項目の横に、warnings を右ペイン上部に表示する。
 * 規約: style 属性は書かない。モジュールのトップレベルで document / window に触らない。
 */
import {
  el, button, field, table, badge, badgeText, banner, card, pageHeader, link, kv, loading, replace, clear, toast, confirm, modal,
  handleApiError, fmtMoney, fmtDateTime, labelOf, dictOptions, candidateName, debounce,
  APPROVER_TYPE, STEP_MODE, ON_EMPTY, SKIP_REASON,
} from '../core/ui.js';
import { buildHash } from '../core/router.js';
import { validateRoute } from '../shared/validators.mjs';
import {
  LIST_LIMIT, chipPicker, jsonPane, checkPanel, rowOps, rowErrorSink, helpDetails, listFilterBar, activeFilter, qFilter, defaultBadge, activeBadge,
  showWarnings, inUseBlock, errorsFromApi, assignErrors, errorList, dash, intOrNull,
} from './admin-design-shared.js';

const API = '/admin/approval-routes';
const HASH = '/admin/routes';

export const routes = [
  { path: '#/admin/routes', title: '承認ルート設計', auth: 'ADMIN', render: renderList },
  { path: '#/admin/routes/new', title: '承認ルート（新規）', auth: 'ADMIN', render: renderEdit },
  { path: '#/admin/routes/:id', title: '承認ルート編集', auth: 'ADMIN', render: renderEdit },
];

/** 条件キー → 表示名 */
const CONDITION_LABELS = Object.freeze({
  department_ids: '部門', category_ids: '経費区分', payment_method_ids: '支払方法', applicant_role_codes: '申請者ロール', applicant_user_ids: '申請者',
});

/** ステップ項目の説明（ツールチップと「項目の説明」に使う） */
const STEP_HELP = Object.freeze({
  name: 'ステッパーや承認画面に表示する名称（例: 部門長承認）',
  approver_type: '候補者の決め方。申請部門の部門長 / 指定部門の部門長 / 指定ユーザー / 指定ロールを持つ全員',
  approver_ref: '承認者種別に応じた参照先（部門・ユーザー・ロール）。申請部門の部門長では不要',
  mode: 'いずれか1人（ANY）= 候補者の誰か 1 人が承認すれば完了 / 全員（ALL）= 有効な候補者全員の承認で完了',
  min_amount: '税込合計がこの金額以上のときだけ適用（未満はスキップ）。空欄は常に適用',
  self_action: '申請者本人が候補に含まれるとき: 本人を除外（空ならスキップ）/ 本人承認を許可 / 本人を除外し上位部門長へ（部門長系のみ。ユーザー・ロールでは除外と同じ）',
  on_empty: '候補者が 0 人のとき: スキップ / 提出エラー（承認者未設定を提出時に顕在化させる。既定）',
  skip_if_same_approver: 'オンのとき、候補者全員が同じ提出回の前ステップで承認済みならこのステップをスキップ（部門長 = 経理担当 のような重複を避ける）',
});

/** self_action の短い選択肢（長い説明は STEP_HELP） */
const SELF_ACTION_OPTIONS = [
  { value: 'SKIP', label: '本人を除外（空ならスキップ）' },
  { value: 'ALLOW', label: '本人承認を許可' },
  { value: 'ESCALATE', label: '本人を除外し上位部門長へ' },
];

/** よく使うステップの雛形（ロール雛形はマスタに該当ロールがあるときだけ表示） */
const STEP_PRESETS = [
  { key: 'dept', label: '部門長承認（申請部門の部門長・本人なら上位へ・候補なしはスキップ）', step: { name: '部門長承認', approver_type: 'DEPT_MANAGER', approver_ref: null, mode: 'ANY', min_amount: null, self_action: 'ESCALATE', on_empty: 'SKIP', skip_if_same_approver: 0 } },
  { key: 'exec', role: 'EXECUTIVE', label: '役員承認（EXECUTIVE ロール・いずれか1人）', step: { name: '役員承認', approver_type: 'ROLE', approver_ref: 'EXECUTIVE', mode: 'ANY', min_amount: null, self_action: 'SKIP', on_empty: 'ERROR', skip_if_same_approver: 0 } },
  { key: 'exec_all', role: 'EXECUTIVE', label: '役員承認（EXECUTIVE ロール・全員）', step: { name: '役員承認', approver_type: 'ROLE', approver_ref: 'EXECUTIVE', mode: 'ALL', min_amount: null, self_action: 'SKIP', on_empty: 'ERROR', skip_if_same_approver: 0 } },
  { key: 'acc', role: 'ACCOUNTING', label: '経理確認（ACCOUNTING ロール・同一承認者ならスキップ）', step: { name: '経理確認', approver_type: 'ROLE', approver_ref: 'ACCOUNTING', mode: 'ANY', min_amount: null, self_action: 'SKIP', on_empty: 'ERROR', skip_if_same_approver: 1 } },
  { key: 'blank', label: '空のステップ', step: { name: '', approver_type: 'DEPT_MANAGER', approver_ref: null, mode: 'ANY', min_amount: null, self_action: 'SKIP', on_empty: 'ERROR', skip_if_same_approver: 0 } },
];

/* ============================================================
   共通ヘルパ
   ============================================================ */

/**
 * マスタが未読込なら再取得する（失敗しても画面は続行）。
 * @param {object} app
 */
async function ensureMasters(app) {
  const m = app.masters;
  if (!m || !Array.isArray(m.users) || m.users.length === 0) {
    try { await app.refreshMasters(); } catch (e) { /* 表示は続行（存在確認はサーバに委ねる） */ }
  }
}

/**
 * validateRoute に渡す masters。マスタ未読込なら null（存在確認をスキップ）。approval_routes を付けると priority 重複の警告が出る。
 * @param {object} app
 * @param {object[]} allRoutes
 */
function mastersForValidate(app, allRoutes) {
  const m = app.masters;
  if (!m || !Array.isArray(m.users) || m.users.length === 0) return null;
  return { ...m, approval_routes: (allRoutes || []).map((r) => ({ id: r.id, code: r.code, name: r.name, priority: r.priority, is_active: r.is_active })) };
}

/**
 * 部門の階層順 options（子は全角空白でインデント）。上限 20 階層。
 * @param {object} store
 */
function departmentTreeOptions(store) {
  const list = store.getMasters().departments || [];
  const byParent = new Map();
  for (const d of list) {
    const k = d.parent_id === null || d.parent_id === undefined ? 0 : Number(d.parent_id);
    if (!byParent.has(k)) byParent.set(k, []);
    byParent.get(k).push(d);
  }
  const out = [];
  const seen = new Set();
  const visit = (parentKey, depth) => {
    const kids = (byParent.get(parentKey) || []).slice().sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0) || Number(a.id) - Number(b.id));
    for (const d of kids) {
      if (seen.has(Number(d.id))) continue;
      seen.add(Number(d.id));
      out.push({ value: Number(d.id), label: `${'　'.repeat(depth)}${d.name}` });
      if (depth < 20) visit(Number(d.id), depth + 1);
    }
  };
  visit(0, 0);
  for (const d of list) if (!seen.has(Number(d.id))) out.push({ value: Number(d.id), label: d.name });
  return out;
}

/**
 * 配列が空でなければそのまま、空なら null（条件なし）。
 * @param {any[]} a
 */
function nz(a) {
  return Array.isArray(a) && a.length ? [...a] : null;
}

/**
 * 条件の要約（一覧・テスト結果用）。
 * @param {object|null} c condition_json
 * @param {object} store
 * @returns {string[]}
 */
function conditionSummary(c, store) {
  const items = [];
  if (!c || typeof c !== 'object') return items;
  const hasMin = c.min_amount !== null && c.min_amount !== undefined;
  const hasMax = c.max_amount !== null && c.max_amount !== undefined;
  if (hasMin || hasMax) items.push(`金額: ${hasMin ? `${fmtMoney(c.min_amount)} 円以上` : ''}${hasMin && hasMax ? ' かつ ' : ''}${hasMax ? `${fmtMoney(c.max_amount)} 円未満` : ''}`);
  const names = (arr, fn) => (Array.isArray(arr) && arr.length ? arr.map(fn).join('、') : null);
  const d = names(c.department_ids, (id) => store.departmentName(id));
  if (d) items.push(`部門: ${d}（配下を含む）`);
  const cat = names(c.category_ids, (id) => store.categoryName(id));
  if (cat) items.push(`経費区分: ${cat}`);
  const pm = names(c.payment_method_ids, (id) => store.paymentMethodName(id));
  if (pm) items.push(`支払方法: ${pm}`);
  const roles = names(c.applicant_role_codes, (code) => store.roleName(code));
  if (roles) items.push(`申請者ロール: ${roles}`);
  const users = names(c.applicant_user_ids, (id) => store.userName(id));
  if (users) items.push(`申請者: ${users}`);
  return items;
}

/**
 * ステップ列の要約（例: 部門長承認 → 役員承認（全員） → 経理確認）。
 * @param {object[]} steps
 */
function stepsSummary(steps) {
  return (Array.isArray(steps) ? steps : []).map((s) => `${s.name || '(名称なし)'}${s.mode === 'ALL' ? '（全員）' : ''}`).join(' → ');
}

/**
 * 承認者の参照先を表示用の文字列にする。
 * @param {object} s ステップ
 * @param {object} store
 */
function approverRefLabel(s, store) {
  switch (s.approver_type) {
    case 'DEPT_MANAGER_OF': return store.departmentName(s.approver_ref) || '（未指定）';
    case 'USER': return store.userName(s.approver_ref) || '（未指定）';
    case 'ROLE': return store.roleName(s.approver_ref) || '（未指定）';
    default: return '申請部門から解決';
  }
}

/**
 * ルート行（API 応答）→ 画面状態。
 * @param {object|null} row
 * @param {{ copy?: boolean }} [opts]
 */
function stateFromRow(row, { copy = false } = {}) {
  const c = row && row.condition_json && typeof row.condition_json === 'object' ? row.condition_json : {};
  const steps = Array.isArray(row && row.steps_json) ? row.steps_json : [];
  return {
    id: row && !copy ? row.id : null,
    code: row ? (copy ? `${row.code}_COPY` : row.code) : '',
    name: row ? (copy ? `${row.name}（複製）` : row.name) : '',
    priority: row ? Number(row.priority) : 50,
    is_default: row && !copy ? Number(row.is_default) === 1 : false,
    is_active: row ? Number(row.is_active) === 1 : true,
    description: (row && row.description) || '',
    report_count: row && !copy ? Number(row.report_count ?? 0) : 0,
    updated_at: row && !copy ? row.updated_at : null,
    condition: {
      min_amount: intOrNull(c.min_amount), max_amount: intOrNull(c.max_amount),
      department_ids: Array.isArray(c.department_ids) ? [...c.department_ids] : [],
      category_ids: Array.isArray(c.category_ids) ? [...c.category_ids] : [],
      payment_method_ids: Array.isArray(c.payment_method_ids) ? [...c.payment_method_ids] : [],
      applicant_role_codes: Array.isArray(c.applicant_role_codes) ? [...c.applicant_role_codes] : [],
      applicant_user_ids: Array.isArray(c.applicant_user_ids) ? [...c.applicant_user_ids] : [],
    },
    steps: steps.map((s) => ({
      name: s.name ?? '', approver_type: s.approver_type ?? 'DEPT_MANAGER', approver_ref: s.approver_ref ?? null,
      mode: s.mode ?? 'ANY', min_amount: intOrNull(s.min_amount), self_action: s.self_action ?? 'SKIP', on_empty: s.on_empty ?? 'ERROR',
      skip_if_same_approver: Number(s.skip_if_same_approver) === 1 || s.skip_if_same_approver === true ? 1 : 0,
    })),
    copiedFrom: copy && row ? row.code : null,
  };
}

/**
 * 画面状態 → 送信ボディ（validateRoute / POST / PUT / test の route に共通）。
 * @param {object} state
 */
function payloadOf(state) {
  const c = state.condition;
  return {
    code: String(state.code ?? '').trim(),
    name: String(state.name ?? '').trim(),
    priority: state.priority,
    is_default: state.is_default ? 1 : 0,
    is_active: state.is_active ? 1 : 0,
    description: String(state.description ?? '').trim() || null,
    condition_json: {
      min_amount: c.min_amount, max_amount: c.max_amount,
      department_ids: nz(c.department_ids), category_ids: nz(c.category_ids), payment_method_ids: nz(c.payment_method_ids),
      applicant_role_codes: nz(c.applicant_role_codes), applicant_user_ids: nz(c.applicant_user_ids),
    },
    steps_json: state.steps.map((s, i) => ({
      seq: i + 1,
      name: String(s.name ?? '').trim(),
      approver_type: s.approver_type,
      approver_ref: s.approver_type === 'DEPT_MANAGER' ? null : (s.approver_ref ?? null),
      mode: s.mode,
      min_amount: s.min_amount,
      self_action: s.self_action,
      on_empty: s.on_empty,
      skip_if_same_approver: s.skip_if_same_approver ? 1 : 0,
    })),
  };
}

/**
 * 409 IN_USE をモーダルで表示する。
 * @param {import('../core/api.js').ApiError} e
 */
function showInUse(e) {
  e.handled = true;
  modal({
    title: '使用中のため削除できません', size: 'md',
    body: el('div', { class: 'stack' }, el('div', { class: 'modal-message' }, e.message), el('div', { class: 'text-strong' }, '参照している定義'), inUseBlock(e.details),
      el('div', { class: 'hint' }, '過去の申請が参照しているルートは削除できません。使用を止める場合は無効化してください。')),
    actions: [{ label: '閉じる' }],
  });
}

/* ============================================================
   一覧
   ============================================================ */

/**
 * 一覧画面。
 * @param {HTMLElement} container
 * @param {{ query: object, app: object }} ctx
 */
async function renderList(container, { query, app }) {
  const { api, store } = app;
  if (query.id) { app.navigate(`#${HASH}/${encodeURIComponent(query.id)}`, { replace: true }); return; }

  container.appendChild(pageHeader('承認ルート設計', {
    subtitle: '条件とステップを組み合わせて承認フローを自由に定義します',
    actions: [link('新規作成', `#${HASH}/new`, { className: 'btn btn-primary' })],
  }));
  container.appendChild(banner({
    kind: 'info', title: 'ルートの選ばれ方',
    body: el('ul', { class: 'help-list' },
      el('li', '提出時に、有効なルートを優先度の小さい順（同値は ID 順）に評価し、条件に「すべて」一致した最初のルートを採用します。'),
      el('li', 'どのルートにも一致しなければ「既定」のルートを採用します。既定も無ければ提出は NO_ROUTE エラーになります。'),
      el('li', '複数の条件は AND です。OR は「条件を分けた複数ルート + 優先度」で表現します。編集画面の「テスト実行」で採用ルートと候補者を保存前に確認できます。')),
  }));
  container.appendChild(card({ body: listFilterBar({ app, hashPath: HASH, query, fields: [activeFilter(query), qFilter(query, 'コード・名称・説明')] }) }).el);

  const body = el('div', { class: 'stack-sm' }, loading());
  container.appendChild(body);
  await ensureMasters(app);

  const load = async () => {
    const r = await api.get(API, { limit: LIST_LIMIT, is_active: query.is_active, q: query.q });
    return Array.isArray(r && r.items) ? r.items : [];
  };
  let wrap = null;
  const reload = async () => {
    const items = await load();
    if (wrap) wrap.update(items);
    return items;
  };

  const toggleActive = async (r) => {
    const next = Number(r.is_active) === 1 ? 0 : 1;
    if (next === 0 && !(await confirm(`ルート「${r.code} ${r.name}」を無効化します。以後の提出では選ばれなくなります（進行中の申請には影響しません）。よろしいですか？`, { okLabel: '無効化', danger: true }))) return;
    try {
      const res = await api.put(`${API}/${r.id}`, { is_active: next });
      toast(next === 0 ? '無効化しました' : '有効化しました', 'success');
      showWarnings(res.warnings);
      await reload();
    } catch (e) {
      if (e.isValidation) { e.handled = true; toast(`${e.message}\n定義に誤りがあるため有効化できません。編集画面で修正してください`, 'error'); return; }
      handleApiError(e);
    }
  };

  const items = await load();
  wrap = table({
    columns: [
      { key: 'priority', label: '優先度', num: true, title: '小さいほど先に評価されます' },
      {
        key: 'code', label: 'コード / 名称', className: 'wrap',
        render: (r) => el('div', el('div', { class: 'mono text-sm' }, r.code), el('div', { class: 'text-strong' }, r.name)),
      },
      {
        key: 'condition_json', label: '条件', className: 'wrap',
        render: (r) => {
          const items2 = conditionSummary(r.condition_json, store);
          return items2.length ? el('div', { class: 'text-sm' }, items2.map((t) => el('div', t))) : el('span', { class: 'muted text-sm' }, '条件なし（全申請に一致）');
        },
      },
      { key: 'steps_json', label: 'ステップ', className: 'wrap', render: (r) => el('span', { class: 'text-sm' }, stepsSummary(r.steps_json) || dash()) },
      {
        key: 'is_active', label: '状態', title: '既定 / 有効',
        render: (r) => el('div', { class: 'row' }, activeBadge(r.is_active), Number(r.is_default) === 1 ? defaultBadge(1) : null),
      },
      { key: 'report_count', label: '適用申請', num: true, title: 'このルートで提出された申請数', render: (r) => fmtMoney(r.report_count ?? 0) },
      { key: 'updated_at', label: '更新日時', render: (r) => el('span', { class: 'text-sm' }, fmtDateTime(r.updated_at)) },
      {
        label: '', className: 'cell-actions',
        render: (r) => el('div', { class: 'btn-group' },
          link('編集', `#${HASH}/${r.id}`, { className: 'btn btn-sm btn-secondary' }),
          link('複製', buildHash(`${HASH}/new`, { copy: r.id }), { className: 'btn btn-sm btn-secondary' }),
          button(Number(r.is_active) === 1 ? '無効化' : '有効化', { size: 'sm', kind: Number(r.is_active) === 1 ? 'danger-outline' : 'secondary', onClick: () => toggleActive(r) })),
      },
    ],
    rows: items,
    empty: '承認ルートはありません',
    rowClass: (r) => (Number(r.is_active) === 1 ? null : 'row-muted'),
    onRowClick: (r) => app.navigate(`#${HASH}/${r.id}`),
  });
  replace(body, wrap, el('div', { class: 'hint' }, `${fmtMoney(items.length)} 件。行をクリックすると編集画面を開きます。`));
}

/* ============================================================
   編集
   ============================================================ */

/**
 * 編集画面（新規 / 複製 / 既存）。
 * @param {HTMLElement} container
 * @param {{ params: object, query: object, app: object }} ctx
 */
async function renderEdit(container, { params, query, app }) {
  const { api, store } = app;
  const editId = params.id ? Number(params.id) : null;
  const copyId = !editId && query.copy ? Number(query.copy) : null;
  if ((params.id && !Number.isInteger(editId)) || (query.copy && !Number.isInteger(copyId))) {
    container.appendChild(banner({ kind: 'error', title: 'ID が不正です', actions: [link('一覧へ戻る', `#${HASH}`, { className: 'btn btn-secondary' })] }));
    return;
  }

  container.appendChild(loading());
  await ensureMasters(app);
  const [source, listRes] = await Promise.all([
    editId || copyId ? api.get(`${API}/${editId ?? copyId}`) : Promise.resolve(null),
    api.get(API, { limit: LIST_LIMIT }).catch(() => ({ items: [] })),
  ]);
  let allRoutes = Array.isArray(listRes && listRes.items) ? listRes.items : [];
  const state = stateFromRow(source, { copy: !!copyId });
  clear(container);

  /* ---- options ---- */
  const deptOptions = departmentTreeOptions(store);
  const userOptions = store.userOptions();
  const roleOptions = store.roleOptions();
  const categoryOptions = store.categoryOptions();
  const paymentOptions = store.paymentMethodOptions();
  const roleCodes = new Set((store.getMasters().roles || []).map((r) => String(r.code)));

  /* ---- 右ペイン: 定義チェック / JSON（先に作り、左の変更で更新する） ---- */
  const check = checkPanel({ title: '定義チェック' });
  const json = jsonPane({
    get: () => payloadOf(state),
    rows: 22,
    help: 'condition_json / steps_json を含む定義全体です。他環境へコピーしたり、貼り付けて「フォームへ反映」で取り込めます（保存は「保存」ボタン）。',
    apply: (obj) => {
      const cond = obj.condition_json ?? obj.condition;
      const steps = obj.steps_json ?? obj.steps;
      const parse = (v) => { if (typeof v === 'string') { try { return JSON.parse(v); } catch { return undefined; } } return v; };
      const c = parse(cond);
      const s = parse(steps);
      if (cond !== undefined && (c === undefined || (c !== null && (typeof c !== 'object' || Array.isArray(c))))) return 'condition_json はオブジェクトまたは null で指定してください';
      if (s === undefined || !Array.isArray(s)) return 'steps_json は配列で指定してください';
      const next = stateFromRow({
        id: state.id, code: obj.code ?? state.code, name: obj.name ?? state.name, priority: obj.priority ?? state.priority,
        is_default: obj.is_default ?? (state.is_default ? 1 : 0), is_active: obj.is_active ?? (state.is_active ? 1 : 0),
        description: obj.description ?? state.description, condition_json: c ?? {}, steps_json: s, report_count: state.report_count, updated_at: state.updated_at,
      });
      next.id = state.id;
      Object.assign(state, next);
      rebuildLeft();
      runCheck();
      return undefined;
    },
  });

  /** validateRoute を実行して定義チェックと JSON を更新する（入力のたびに debounce で呼ぶ） */
  const runCheck = () => {
    const v = validateRoute({ id: state.id, ...payloadOf(state) }, mastersForValidate(app, allRoutes));
    check.update(v);
    json.refresh();
    return v;
  };
  const changed = debounce(runCheck, 250);

  /* ---- 左ペイン ---- */
  const left = el('div', { class: 'stack' });
  const fields = { header: {}, condition: {}, steps: [], stepsErr: null };

  /** 左カラム全体を state から組み立て直す */
  function rebuildLeft() {
    fields.header = {};
    fields.condition = {};
    fields.steps = [];
    clear(left);
    left.appendChild(buildHeaderCard());
    left.appendChild(buildConditionCard());
    left.appendChild(buildStepsCard());
  }

  function buildHeaderCard() {
    const h = fields.header;
    h.code = field.text({ name: 'code', label: 'コード', required: true, maxlength: 50, mono: true, value: state.code, help: '英数字・_・-（50 文字以内）。一意', onInput: (v) => { state.code = v; changed(); } });
    h.name = field.text({ name: 'name', label: '名称', required: true, maxlength: 100, value: state.name, help: '例: 高額申請 / 開発部 / 標準', onInput: (v) => { state.name = v; changed(); } });
    h.priority = field.number({ name: 'priority', label: '優先度', required: true, min: 0, max: 999999, size: 'xs', value: state.priority, help: '小さいほど先に評価（例: 10 → 20）。同値は ID 順', onInput: (v) => { state.priority = v === null || Number.isNaN(v) ? null : v; changed(); } });
    h.description = field.textarea({ name: 'description', label: '説明', rows: 2, maxlength: 500, value: state.description, placeholder: '運用メモ（任意）', onInput: (v) => { state.description = v; changed(); } });
    h.is_default = field.checkbox({ name: 'is_default', label: '既定ルート（どの条件にも一致しない申請に適用。有効ルートで 1 件のみ）', checked: state.is_default, onChange: (v) => { state.is_default = v; changed(); } });
    h.is_active = field.checkbox({ name: 'is_active', label: '有効（オフにすると以後の提出で選ばれません）', checked: state.is_active, onChange: (v) => { state.is_active = v; changed(); } });
    const info = state.id
      ? kv([['ID', String(state.id)], ['このルートで提出された申請', `${fmtMoney(state.report_count)} 件`], ['更新日時', fmtDateTime(state.updated_at)]])
      : (state.copiedFrom ? el('div', { class: 'hint' }, `ルート「${state.copiedFrom}」を複製しています。コードを変更して保存してください（既定フラグは複製されません）。`) : null);
    return card({
      title: 'ヘッダ',
      body: el('div', { class: 'form' },
        el('div', { class: 'form-row form-row-3' }, h.code.el, h.name.el, h.priority.el),
        h.description.el,
        el('div', { class: 'row' }, h.is_default.el, h.is_active.el),
        info && el('div', { class: 'mt-2' }, info)),
    }).el;
  }

  function buildConditionCard() {
    const c = fields.condition;
    const s = state.condition;
    c.min_amount = field.number({ name: 'min_amount', label: '金額 下限（円以上）', money: true, min: 0, size: 'sm', value: s.min_amount, placeholder: '制限なし', onChange: (v) => { s.min_amount = v === null || Number.isNaN(v) ? null : v; changed(); } });
    c.max_amount = field.number({ name: 'max_amount', label: '金額 上限（円未満）', money: true, min: 0, size: 'sm', value: s.max_amount, placeholder: '制限なし', help: '税込合計が「下限 ≤ 金額 < 上限」のとき一致（半開区間）', onChange: (v) => { s.max_amount = v === null || Number.isNaN(v) ? null : v; changed(); } });
    c.department_ids = chipPicker({ name: 'department_ids', label: '部門（配下の部門を含む）', options: deptOptions, values: s.department_ids, help: '申請部門がいずれか、またはその配下なら一致（部門は提出時に申請者の所属で確定）', onChange: (v) => { s.department_ids = v; changed(); } });
    c.category_ids = chipPicker({ name: 'category_ids', label: '経費区分', options: categoryOptions, values: s.category_ids, help: '明細に 1 件でも含まれれば一致', onChange: (v) => { s.category_ids = v; changed(); } });
    c.payment_method_ids = chipPicker({ name: 'payment_method_ids', label: '支払方法', options: paymentOptions, values: s.payment_method_ids, help: '明細に 1 件でも含まれれば一致', onChange: (v) => { s.payment_method_ids = v; changed(); } });
    c.applicant_role_codes = chipPicker({ name: 'applicant_role_codes', label: '申請者ロール', options: roleOptions, values: s.applicant_role_codes, help: '申請者がいずれかのロールを保持していれば一致', onChange: (v) => { s.applicant_role_codes = v; changed(); } });
    c.applicant_user_ids = chipPicker({ name: 'applicant_user_ids', label: '申請者', options: userOptions, values: s.applicant_user_ids, help: '申請者がいずれかなら一致', onChange: (v) => { s.applicant_user_ids = v; changed(); } });
    c._summary = el('div', { class: 'field-error' });
    return card({
      title: '適用条件',
      actions: [el('span', { class: 'hint' }, '空欄 = 条件なし。複数指定した項目はすべて満たす必要があります（AND）')],
      body: el('div', { class: 'stack' },
        c._summary,
        el('div', { class: 'form-row form-row-2' }, c.min_amount.el, c.max_amount.el),
        c.department_ids.el, c.category_ids.el, c.payment_method_ids.el, c.applicant_role_codes.el, c.applicant_user_ids.el),
    }).el;
  }

  /** 承認者種別に応じた参照先の入力を作る */
  function refField(s, i) {
    const common = { name: `approver_ref_${i}`, small: true, size: 'md' };
    switch (s.approver_type) {
      case 'DEPT_MANAGER_OF':
        return field.select({ ...common, number: true, placeholder: '部門を選択', options: deptOptions, value: s.approver_ref, onChange: (v) => { s.approver_ref = v; changed(); } });
      case 'USER':
        return field.select({ ...common, number: true, placeholder: 'ユーザーを選択', options: userOptions, value: s.approver_ref, onChange: (v) => { s.approver_ref = v; changed(); } });
      case 'ROLE':
        return field.select({ ...common, placeholder: 'ロールを選択', options: roleOptions, value: s.approver_ref, onChange: (v) => { s.approver_ref = v; changed(); } });
      default: {
        const note = el('span', { class: 'muted text-sm', title: '申請部門の部門長。未設定なら上位部門へ遡って解決します' }, '申請部門から解決（不要）');
        return { el: note, setError() {}, clearError() {}, focus() {} };
      }
    }
  }

  const stepsTbody = el('tbody');

  /** ステップ表の行を state から描き直す（seq は配列順 = 1 から自動採番） */
  function renderSteps() {
    fields.steps = [];
    clear(stepsTbody);
    if (state.steps.length === 0) {
      stepsTbody.appendChild(el('tr', { class: 'table-empty' }, el('td', { colSpan: 5 }, 'ステップがありません。下の「ステップを追加」で追加してください（1 件以上必須）')));
      return;
    }
    const move = (from, to) => {
      if (to < 0 || to >= state.steps.length) return;
      const [x] = state.steps.splice(from, 1);
      state.steps.splice(to, 0, x);
      renderSteps();
      changed();
    };
    state.steps.forEach((s, i) => {
      const f = {};
      fields.steps.push(f);
      f.name = field.text({ name: `step_name_${i}`, small: true, size: 'sm', maxlength: 100, value: s.name, placeholder: '例: 部門長承認', onInput: (v) => { s.name = v; changed(); } });
      f.approver_type = field.select({
        name: `approver_type_${i}`, small: true, size: 'sm', placeholder: false, options: dictOptions(APPROVER_TYPE), value: s.approver_type,
        onChange: (v) => { s.approver_type = v; s.approver_ref = null; changed(); renderSteps(); },
      });
      f.approver_ref = refField(s, i);
      f.mode = field.select({ name: `mode_${i}`, inline: true, label: '完了条件', small: true, size: 'sm', placeholder: false, options: dictOptions(STEP_MODE), value: s.mode, onChange: (v) => { s.mode = v; changed(); } });
      f.min_amount = field.number({ name: `min_amount_${i}`, inline: true, label: '金額基準（円以上）', small: true, size: 'sm', money: true, min: 0, value: s.min_amount, placeholder: '常に適用', onChange: (v) => { s.min_amount = v === null || Number.isNaN(v) ? null : v; changed(); } });
      f.self_action = field.select({ name: `self_action_${i}`, inline: true, label: '本人が候補のとき', small: true, size: 'md', placeholder: false, options: SELF_ACTION_OPTIONS, value: s.self_action, onChange: (v) => { s.self_action = v; changed(); } });
      f.on_empty = field.select({ name: `on_empty_${i}`, inline: true, label: '候補 0 人のとき', small: true, size: 'sm', placeholder: false, options: dictOptions(ON_EMPTY), value: s.on_empty, onChange: (v) => { s.on_empty = v; changed(); } });
      f.skip_if_same_approver = field.checkbox({ name: `skip_same_${i}`, label: '前ステップと同一承認者ならスキップ', checked: !!s.skip_if_same_approver, onChange: (v) => { s.skip_if_same_approver = v ? 1 : 0; changed(); } });
      for (const [k, fld] of Object.entries(f)) if (fld.input && STEP_HELP[k]) fld.input.title = STEP_HELP[k];
      // エラー表示: 欄は赤枠、メッセージは行の全幅の欄にまとめる（セルが nowrap のため）
      const sink = rowErrorSink();
      f._rowErr = sink;
      f._row = sink.el;
      const labels = { name: 'ステップ名', approver_type: '承認者種別', approver_ref: '承認者（参照）', mode: '完了条件', min_amount: '金額基準', self_action: '本人が候補のとき', on_empty: '候補 0 人のとき', skip_if_same_approver: '同一承認者スキップ' };
      f._marks = {};
      for (const [k, label] of Object.entries(labels)) f._marks[k] = sink.field(f[k], label);
      f._marks.seq = sink;

      stepsTbody.appendChild(el('tr', { dataset: { step: i + 1 } },
        el('td', { class: 'num text-strong' }, String(i + 1)),
        el('td', f.name.el),
        el('td', f.approver_type.el),
        el('td', f.approver_ref.el),
        el('td', { class: 'cell-actions' }, rowOps({
          index: i, count: state.steps.length,
          onUp: () => move(i, i - 1), onDown: () => move(i, i + 1),
          onRemove: () => { state.steps.splice(i, 1); renderSteps(); changed(); },
        }))));
      stepsTbody.appendChild(el('tr', { class: 'row-muted', dataset: { stepDetail: i + 1 } },
        el('td'),
        el('td', { colSpan: 4 },
          el('div', { class: 'row' }, f.mode.el, f.min_amount.el, f.self_action.el, f.on_empty.el, f.skip_if_same_approver.el),
          f._row)));
    });
  }

  function buildStepsCard() {
    fields.stepsErr = el('div', { class: 'field-error' });
    const thead = el('thead', el('tr',
      el('th', { class: 'num', title: '順序（並び替えで自動採番）' }, '#'),
      el('th', { title: STEP_HELP.name }, 'ステップ名'),
      el('th', { title: STEP_HELP.approver_type }, '承認者種別'),
      el('th', { title: STEP_HELP.approver_ref }, '承認者（参照）'),
      el('th', { class: 'cell-actions' }, '操作')));
    const tbl = el('div', { class: 'table-wrap' }, el('table', { class: 'table table-compact' }, thead, stepsTbody));
    renderSteps();

    const presetSelect = el('select', { class: 'select select-sm input-sm input-w-lg', 'aria-label': 'よく使うステップを追加' },
      el('option', { value: '' }, 'よく使うステップを追加…'),
      STEP_PRESETS.filter((p) => !p.role || roleCodes.has(p.role)).map((p) => el('option', { value: p.key }, p.label)));
    presetSelect.addEventListener('change', () => {
      const p = STEP_PRESETS.find((x) => x.key === presetSelect.value);
      presetSelect.value = '';
      if (!p) return;
      state.steps.push({ ...p.step });
      renderSteps();
      changed();
    });
    const addBtn = button('ステップを追加', { kind: 'secondary', size: 'sm', onClick: () => { state.steps.push({ ...STEP_PRESETS.find((p) => p.key === 'blank').step }); renderSteps(); changed(); } });

    return card({
      title: 'ステップ（上から順に承認）',
      actions: [el('span', { class: 'hint' }, '各ステップは 2 段で表示（上段: 名称と承認者、下段: 条件）')],
      flush: true,
      body: el('div', { class: 'stack-sm' },
        el('div', { class: 'card-body' }, fields.stepsErr),
        tbl,
        el('div', { class: 'card-body stack-sm' },
          el('div', { class: 'row' }, addBtn, presetSelect),
          helpDetails('項目の説明', [
            ['ステップ名', STEP_HELP.name], ['承認者種別', STEP_HELP.approver_type], ['承認者（参照）', STEP_HELP.approver_ref],
            ['完了条件', STEP_HELP.mode], ['金額基準', STEP_HELP.min_amount], ['本人が候補のとき', STEP_HELP.self_action],
            ['候補 0 人のとき', STEP_HELP.on_empty], ['同一承認者ならスキップ', STEP_HELP.skip_if_same_approver],
            ['委任', '候補者に委任設定（ユーザー管理）があり提出日が期間内なら、代理人も候補に加わります（本人も残ります）'],
          ]))),
    }).el;
  }

  /* ---- エラーの振り分け ---- */

  /** 正規化済み path → フィールド */
  function resolveField(p) {
    const parts = p.split('.');
    if (parts[0] === 'condition_json') {
      if (parts.length === 1) return { setError: (m) => { fields.condition._summary.textContent = m; } };
      return fields.condition[parts[1]] || null;
    }
    if (parts[0] === 'steps_json') {
      if (parts.length === 1) return { setError: (m) => { fields.stepsErr.textContent = m; } };
      const i = Number(parts[1]);
      const f = fields.steps[i];
      if (!f) return null;
      if (parts.length === 2) return f._rowErr;
      return f._marks[parts[2]] || f._rowErr;
    }
    return fields.header[parts[0]] || null;
  }

  function clearErrors() {
    for (const f of Object.values(fields.header)) if (f.clearError) f.clearError();
    for (const [k, f] of Object.entries(fields.condition)) { if (k === '_summary') f.textContent = ''; else if (f.clearError) f.clearError(); }
    if (fields.stepsErr) fields.stepsErr.textContent = '';
    for (const f of fields.steps) {
      f._rowErr.clearError();
      for (const m of Object.values(f._marks)) if (m && m.clearError) m.clearError();
    }
  }

  /**
   * エラー配列をフィールドへ表示し、紐付かなかったものを定義チェックに追記する。
   * @param {Array<{path: string, message: string}>} errors
   * @param {Array} [warnings]
   */
  function showErrors(errors, warnings = []) {
    clearErrors();
    const rest = assignErrors(errors, resolveField);
    check.update({ errors, warnings }, { extra: rest.length ? [el('div', { class: 'hint' }, '項目に紐付かないエラー:'), errorList(rest)] : [] });
    const first = [...Object.values(fields.header), ...Object.values(fields.condition), ...fields.steps.flatMap((f) => Object.values(f._marks))].find((f) => f && f.hasError && f.focus);
    if (first) first.focus();
  }

  /* ---- 保存・無効化・削除 ---- */

  async function save() {
    const payload = payloadOf(state);
    const v = validateRoute({ id: state.id, ...payload }, mastersForValidate(app, allRoutes));
    if (!v.ok) {
      showErrors(v.errors, v.warnings);
      toast('入力内容に誤りがあります。赤字の項目を確認してください', 'error');
      return;
    }
    clearErrors();
    try {
      const res = state.id ? await api.put(`${API}/${state.id}`, payload) : await api.post(API, payload);
      toast('保存しました', 'success');
      showWarnings(res.warnings);
      if (!state.id) { app.navigate(`#${HASH}/${res.id}`, { replace: true }); return; }
      Object.assign(state, stateFromRow(res));
      try { const l = await api.get(API, { limit: LIST_LIMIT }); allRoutes = Array.isArray(l && l.items) ? l.items : allRoutes; } catch (e) { /* 警告用の一覧だけなので無視 */ }
      rebuildLeft();
      json.refresh(true);
      runCheck();
      renderHeader();
    } catch (e) {
      if (e.isValidation) {
        e.handled = true;
        showErrors(errorsFromApi(e.details));
        toast(e.message || '入力内容に誤りがあります', 'error');
        return;
      }
      handleApiError(e);
    }
  }

  async function toggleActive() {
    const next = state.is_active ? 0 : 1;
    if (next === 0 && !(await confirm(`ルート「${state.code} ${state.name}」を無効化します。以後の提出では選ばれなくなります（進行中の申請には影響しません）。よろしいですか？`, { okLabel: '無効化', danger: true }))) return;
    try {
      const res = await api.put(`${API}/${state.id}`, { is_active: next });
      toast(next === 0 ? '無効化しました' : '有効化しました', 'success');
      showWarnings(res.warnings);
      Object.assign(state, stateFromRow(res));
      rebuildLeft();
      json.refresh(true);
      runCheck();
      renderHeader();
    } catch (e) {
      if (e.isValidation) { e.handled = true; showErrors(errorsFromApi(e.details)); toast(`${e.message}\n定義に誤りがあるため有効化できません。修正して保存してください`, 'error'); return; }
      handleApiError(e);
    }
  }

  async function remove() {
    const msg = state.report_count > 0
      ? `このルートは ${fmtMoney(state.report_count)} 件の申請が参照しているため削除できません（無効化を使ってください）。それでも削除を試みますか？`
      : `ルート「${state.code} ${state.name}」を削除します。よろしいですか？（元に戻せません）`;
    if (!(await confirm(msg, { okLabel: '削除', danger: true }))) return;
    try {
      await api.del(`${API}/${state.id}`);
      toast('削除しました', 'success');
      app.navigate(`#${HASH}`, { replace: true });
    } catch (e) {
      if (e.status === 409 && e.code === 'IN_USE') { showInUse(e); return; }
      handleApiError(e);
    }
  }

  /* ---- テスト実行 ---- */

  function buildTestCard() {
    const t = {};
    // 初期値: 所属部門のあるユーザー（管理者に部門が無いと NO_DEPARTMENT になるため）
    const users = store.getMasters().users || [];
    const defaultApplicant = (app.user && app.user.department_id) ? app.user.id : ((users.find((u) => u.department_id !== null && u.department_id !== undefined) || users[0] || {}).id ?? null);
    t.applicant_id = field.select({ name: 'applicant_id', label: '申請者', number: true, required: true, options: userOptions, value: defaultApplicant, help: '申請部門・ロール・本人除外の判定に使います' });
    t.amount = field.number({ name: 'amount', label: '金額（税込合計）', money: true, min: 0, required: true, size: 'sm', value: 10000 });
    t.department_id = field.select({ name: 'department_id', label: '申請部門', number: true, placeholder: '申請者の所属部門', options: deptOptions, help: '省略時は申請者の所属部門で判定' });
    t.submit_date = field.date({ name: 'submit_date', label: '提出日', help: '委任期間の判定日。省略時は本日' });
    t.category_ids = chipPicker({ name: 'category_ids', label: '経費区分（明細に含まれるもの）', options: categoryOptions, emptyText: '（指定なし）' });
    t.payment_method_ids = chipPicker({ name: 'payment_method_ids', label: '支払方法（明細に含まれるもの）', options: paymentOptions, emptyText: '（指定なし）' });
    const result = el('div', { class: 'stack-sm', dataset: { testResult: '1' } }, el('div', { class: 'hint' }, '未保存の定義（左の内容）をサーバに送って評価します。保存済みの他ルートとの優先順位も判定します。'));

    const run = async () => {
      for (const f of Object.values(t)) if (f.clearError) f.clearError();
      if (t.applicant_id.value === null) { t.applicant_id.setError('申請者を選択してください'); return; }
      const amount = t.amount.value;
      if (amount === null || Number.isNaN(amount)) { t.amount.setError('金額を入力してください'); return; }
      const payload = payloadOf(state);
      const body = {
        applicant_id: t.applicant_id.value, amount,
        category_ids: t.category_ids.value, payment_method_ids: t.payment_method_ids.value,
        department_id: t.department_id.value ?? undefined,
        submit_date: t.submit_date.value || undefined,
        route: { id: state.id ?? undefined, code: payload.code || 'TEST', name: payload.name || '(テスト)', priority: payload.priority, is_default: payload.is_default, condition_json: payload.condition_json, steps_json: payload.steps_json },
      };
      replace(result, loading('評価中…'));
      try {
        const res = await api.post(`${API}/test`, body);
        replace(result, renderTestResult(res));
      } catch (e) {
        if (e.isValidation) {
          e.handled = true;
          const errs = errorsFromApi(e.details, 'route.');
          const testErrs = errs.filter((x) => Object.hasOwn(t, x.path.split(/[.[]/)[0]));
          const defErrs = errs.filter((x) => !testErrs.includes(x));
          assignErrors(testErrs, (p) => t[p.split('.')[0]] || null);
          if (defErrs.length) showErrors(defErrs);
          replace(result, banner({ kind: 'error', title: 'ルート定義に誤りがあるためテストできません', body: errorList(errs) }));
          return;
        }
        replace(result, banner({ kind: 'error', title: 'テストに失敗しました', body: el('div', e.message || '') }));
        e.handled = true;
      }
    };

    return card({
      title: 'テスト実行（保存前）',
      body: el('div', { class: 'stack' },
        el('div', { class: 'form-row form-row-2' }, t.applicant_id.el, t.amount.el),
        el('div', { class: 'form-row form-row-2' }, t.department_id.el, t.submit_date.el),
        t.category_ids.el, t.payment_method_ids.el,
        el('div', { class: 'row' }, button('テスト実行', { kind: 'primary', onClick: run })),
        el('div', { class: 'divider' }),
        result),
    }).el;
  }

  /**
   * テスト結果の描画。
   * @param {object} res POST /admin/approval-routes/test の応答
   */
  function renderTestResult(res) {
    const out = el('div', { class: 'stack-sm' });
    const mr = res.matched_route;
    const subject = res.subject || {};
    const shadowed = Array.isArray(res.shadowed_by) ? res.shadowed_by : [];
    const warnings = Array.isArray(res.warnings) ? res.warnings : [];
    const errors = Array.isArray(res.errors) ? res.errors : [];
    const codes = new Set(warnings.map((w) => w.code));

    // 採用ルート
    if (mr) {
      const isThis = (state.id && Number(mr.id) === Number(state.id)) || (!state.id && mr.id === null);
      out.appendChild(banner({
        kind: isThis && !shadowed.length ? 'success' : 'info',
        title: `採用ルート: ${mr.code ?? ''} ${mr.name ?? ''}（優先度 ${mr.priority ?? '—'}）${isThis ? '' : ' ※このルートではありません'}`,
        body: res.by_default ? el('div', { class: 'text-sm' }, '条件に一致するルートが無いため、既定ルートが選ばれました') : null,
      }));
    } else {
      out.appendChild(banner({ kind: codes.has('CONDITION_NOT_MATCHED') ? 'warn' : 'error', title: codes.has('CONDITION_NOT_MATCHED') ? 'このテスト条件では、このルートの条件に一致しません' : '適用できるルートがありません（NO_ROUTE）', body: el('div', { class: 'text-sm' }, codes.has('CONDITION_NOT_MATCHED') ? '参考として、このルートのステップを評価した結果を下に表示しています。' : '') }));
    }
    // 先に一致する既存ルート
    for (const s of shadowed) {
      out.appendChild(banner({ kind: 'warn', title: `優先度の小さいルート「${s.code ?? ''} ${s.name ?? ''}」（優先度 ${s.priority ?? '—'}）が先に一致します`, body: el('div', { class: 'text-sm' }, `このテスト条件の申請には、このルート（優先度 ${payloadOf(state).priority ?? '—'}）ではなく上記のルートが適用されます。優先度を小さくするか、条件を見直してください。`) }));
    }
    // 判定に使った条件
    const subj = [];
    subj.push(`申請者: ${subject.applicant_name ?? ''}`);
    subj.push(`金額: ${fmtMoney(subject.total_amount)} 円`);
    subj.push(`部門: ${subject.department_id ? store.departmentName(subject.department_id) : '（なし）'}`);
    if (Array.isArray(subject.category_ids) && subject.category_ids.length) subj.push(`経費区分: ${subject.category_ids.map((id) => store.categoryName(id)).join('、')}`);
    if (Array.isArray(subject.payment_method_ids) && subject.payment_method_ids.length) subj.push(`支払方法: ${subject.payment_method_ids.map((id) => store.paymentMethodName(id)).join('、')}`);
    if (Array.isArray(subject.applicant_role_codes) && subject.applicant_role_codes.length) subj.push(`ロール: ${subject.applicant_role_codes.map((c) => store.roleName(c)).join('、')}`);
    if (subject.submit_date) subj.push(`提出日: ${subject.submit_date}`);
    out.appendChild(el('div', { class: 'hint' }, `判定条件 — ${subj.join(' / ')}`));

    // ステップ（右ペインの幅に収めるため 2 列。候補者は .step-candidates で折り返す）
    const steps = Array.isArray(res.steps) ? res.steps : [];
    out.appendChild(table({
      compact: true,
      columns: [
        { label: '#', num: true, render: (s) => String(s.seq) },
        {
          label: 'ステップ / 結果 / 候補者',
          render: (s) => {
            let result;
            if (s.status === 'SKIPPED') result = el('span', badge('SKIPPED', 'task'), ' ', el('span', { class: 'muted text-sm' }, labelOf(SKIP_REASON, s.skip_reason)));
            else if (s.status === 'ERROR') result = el('span', badgeText('提出エラー', 'danger'), ' ', el('span', { class: 'muted text-sm' }, '候補 0 人 / on_empty=ERROR'));
            else result = badgeText('承認待ちになる', 'info');
            const cands = Array.isArray(s.candidates) ? s.candidates : [];
            const candRow = el('div', { class: 'step-candidates' });
            if (!cands.length) candRow.appendChild(el('span', { class: 'muted' }, '候補者: （なし）'));
            else {
              candRow.appendChild(el('span', { class: 'text-strong' }, s.mode === 'ALL' ? `全員承認（${cands.filter((c) => !c.is_delegate).length} 人）: ` : '候補者: '));
              cands.forEach((c, i) => { if (i > 0) candRow.appendChild(el('span', '、')); candRow.appendChild(candidateName(c)); });
            }
            return el('div',
              el('div', { class: 'row' }, el('span', { class: 'text-strong' }, s.step_name ?? s.name ?? ''), result),
              el('div', { class: 'muted text-sm' }, `${labelOf(APPROVER_TYPE, s.approver_type)}${s.mode === 'ALL' ? ' / 全員' : ''}`),
              candRow);
          },
        },
      ],
      rows: steps,
      empty: 'ステップがありません',
    }));

    if (errors.length) out.appendChild(banner({ kind: 'error', title: '提出時にエラーになります', body: el('ul', { class: 'help-list' }, errors.map((e) => el('li', `${e.code ? `[${e.code}] ` : ''}${e.message}`))) }));
    const otherWarnings = warnings.filter((w) => w.code !== 'SHADOWED' && w.code !== 'CONDITION_NOT_MATCHED');
    if (otherWarnings.length) out.appendChild(banner({ kind: 'warn', title: '注意', body: el('ul', { class: 'help-list' }, otherWarnings.map((w) => el('li', `${w.path ? `${w.path}: ` : ''}${w.message}`))) }));
    return out;
  }

  /* ---- ヘッダ・組み立て ---- */

  const headerHost = el('div');
  function renderHeader() {
    const actions = [link('一覧へ戻る', `#${HASH}`, { className: 'btn btn-secondary' })];
    if (state.id) {
      actions.push(link('複製', buildHash(`${HASH}/new`, { copy: state.id }), { className: 'btn btn-secondary' }));
      actions.push(button(state.is_active ? '無効化' : '有効化', { kind: state.is_active ? 'danger-outline' : 'secondary', onClick: toggleActive }));
      actions.push(button('削除', { kind: 'danger-outline', onClick: remove, title: state.report_count > 0 ? '申請が参照しているため削除できません（無効化を使います）' : 'このルートを削除' }));
    }
    actions.push(button('保存', { kind: 'primary', onClick: save }));
    const title = state.id ? `承認ルート: ${state.code}` : (state.copiedFrom ? '承認ルート（複製から新規）' : '承認ルート（新規）');
    replace(headerHost, pageHeader(title, {
      subtitle: state.id ? state.name : '条件とステップを定義し、右の「テスト実行」で確認してから保存します',
      badge: state.id ? (state.is_active ? badgeText('有効', 'ok') : badgeText('無効', 'muted')) : null,
      actions,
    }));
  }

  rebuildLeft();
  renderHeader();
  const right = el('div', { class: 'stack' },
    card({ title: '定義チェック（入力のたびに実行）', body: check.el }).el,
    buildTestCard(),
    card({ title: 'JSON 入出力', body: json.el }).el);
  container.appendChild(headerHost);
  container.appendChild(el('div', { class: 'grid grid-main-side' }, left, right));
  runCheck();
}
