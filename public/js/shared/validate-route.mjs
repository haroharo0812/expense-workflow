/**
 * public/js/shared/validate-route.mjs — 承認ルート定義の検証（SPEC 6.1「ルート保存時の検証」）
 *
 * Node（サーバ: 保存 API / ルートテスト API）とブラウザ（#/admin/routes の保存前検証）の双方から import する。
 * DOM / fs / sqlite を参照しない純関数。
 *
 *   validateRoute(route, masters) → { ok, errors:[{path, message, code?}], warnings:[{path, message}], normalized }
 *
 *   route   = { code, name, priority, is_default?, is_active?, description?, condition_json, steps_json }
 *             condition_json / steps_json はオブジェクトでも JSON 文字列でもよい（JSON 入出力対応）
 *   masters = GET /api/masters と同じ形（users / departments / roles / categories / payment_methods）。
 *             省略（null）した場合はマスタ存在確認をスキップする。
 *             任意で masters.approval_routes = [{id, code, priority, is_active}] を渡すと priority 重複の警告を出す。
 *   normalized = { condition, steps } … 既定値を補完した完全形（保存時はこれを JSON.stringify して保存する）
 *
 * エラーの path 例: 'name' / 'priority' / 'steps_json' / 'steps_json[0].approver_ref' / 'condition_json.min_amount'
 * JSON サイズ超過（64 KB）のエラーには code:'TOO_LARGE' を付ける（サーバは 413 に対応付ける）。
 */

const APPROVER_TYPES = ['DEPT_MANAGER', 'DEPT_MANAGER_OF', 'USER', 'ROLE'];
const STEP_MODES = ['ANY', 'ALL'];
const SELF_ACTIONS = ['SKIP', 'ALLOW', 'ESCALATE'];
const ON_EMPTY_VALUES = ['SKIP', 'ERROR'];
const CONDITION_KEYS = ['min_amount', 'max_amount', 'department_ids', 'category_ids', 'payment_method_ids', 'applicant_role_codes', 'applicant_user_ids'];
const STEP_KEYS = ['seq', 'name', 'approver_type', 'approver_ref', 'mode', 'min_amount', 'self_action', 'on_empty', 'skip_if_same_approver'];
/** JSON 列の上限（64 KB） */
export const MAX_JSON_BYTES = 64 * 1024;
const MAX_NAME_LEN = 100;
const MAX_CODE_LEN = 50;
const MAX_AMOUNT = 99999999;

/** @param {*} v @returns {boolean} 非負整数か（数値型のみ） */
function isNonNegInt(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

/** @param {*} v @returns {number|null} 整数に変換（数値・数字文字列。それ以外は null） */
function toInt(v) {
  if (typeof v === 'number') return Number.isInteger(v) ? v : null;
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return Number(v.trim());
  return null;
}

/** @param {*} v @returns {boolean} 空扱い（null / undefined / ''） */
function isBlank(v) {
  return v === null || v === undefined || (typeof v === 'string' && v.trim() === '');
}

/**
 * JSON 文字列ならパースする。失敗は { error } を返す。
 * @param {*} v
 * @returns {{value: any, error: string|null}}
 */
function parseMaybeJson(v) {
  if (typeof v !== 'string') return { value: v, error: null };
  if (v.trim() === '') return { value: null, error: null };
  try { return { value: JSON.parse(v), error: null }; } catch { return { value: null, error: 'JSON の構文が不正です' }; }
}

/**
 * UTF-8 バイト長（ブラウザ・Node 共通の TextEncoder を使う）。
 * @param {string} s
 * @returns {number}
 */
function byteLength(s) {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s).length;
  return s.length;
}

/**
 * ID 配列の検証（null は条件なし。配列なら整数かつマスタ存在）。
 * @param {*} v
 * @param {string} path
 * @param {string} label
 * @param {Set<string>|null} existing マスタの ID 集合（null なら存在確認をしない）
 * @param {Array} errors
 * @param {{asString?: boolean}} [opts] ロールコードなど文字列 ID のとき true
 * @returns {Array|null} 正規化した配列（null = 条件なし）
 */
function checkIdList(v, path, label, existing, errors, opts = {}) {
  if (v === null || v === undefined) return null;
  if (!Array.isArray(v)) { errors.push({ path, message: `${label} は配列で指定してください` }); return null; }
  if (v.length === 0) return null;                       // 空配列は「条件なし」として扱う
  const out = [];
  v.forEach((x, i) => {
    const key = opts.asString ? (typeof x === 'string' ? x.trim() : null) : toInt(x);
    if (key === null || key === '') { errors.push({ path: `${path}[${i}]`, message: `${label} の値が不正です` }); return; }
    if (existing && !existing.has(String(key))) { errors.push({ path: `${path}[${i}]`, message: `${label} にマスタに存在しない値があります: ${key}` }); return; }
    if (!out.includes(key)) out.push(key);
  });
  return out.length ? out : null;
}

/**
 * 承認ルート定義を検証する。
 * @param {object} route
 * @param {object|null} masters
 * @returns {{ok: boolean, errors: Array<{path: string, message: string, code?: string}>, warnings: Array<{path: string, message: string}>,
 *   normalized: {condition: object, steps: object[]}}}
 */
export function validateRoute(route, masters) {
  const errors = [];
  const warnings = [];
  const r = route && typeof route === 'object' ? route : {};
  const m = masters && typeof masters === 'object' ? masters : null;

  // マスタの索引（masters 省略時は存在確認をしない）
  const users = m ? new Set((m.users ?? []).filter((u) => Number(u.is_active ?? 1) === 1).map((u) => String(u.id))) : null;
  const deptList = m ? (m.departments ?? []).filter((d) => Number(d.is_active ?? 1) === 1) : null;
  const departments = deptList ? new Set(deptList.map((d) => String(d.id))) : null;
  const deptById = deptList ? new Map(deptList.map((d) => [String(d.id), d])) : null;
  const roles = m ? new Set((m.roles ?? []).map((x) => String(x.code))) : null;
  const categories = m ? new Set((m.categories ?? m.expense_categories ?? []).filter((c) => Number(c.is_active ?? 1) === 1).map((c) => String(c.id))) : null;
  const paymentMethods = m ? new Set((m.payment_methods ?? []).filter((p) => Number(p.is_active ?? 1) === 1).map((p) => String(p.id))) : null;

  /* ---------- ヘッダ ---------- */
  if (isBlank(r.code)) errors.push({ path: 'code', message: 'コードは必須です' });
  else if (typeof r.code !== 'string' || r.code.trim().length > MAX_CODE_LEN) errors.push({ path: 'code', message: `コードは ${MAX_CODE_LEN} 文字以内の文字列で指定してください` });
  else if (!/^[A-Za-z0-9_\-]+$/.test(r.code.trim())) errors.push({ path: 'code', message: 'コードは英数字・_・- のみ使用できます' });

  if (isBlank(r.name)) errors.push({ path: 'name', message: 'ルート名は必須です' });
  else if (typeof r.name !== 'string' || r.name.trim().length > MAX_NAME_LEN) errors.push({ path: 'name', message: `ルート名は ${MAX_NAME_LEN} 文字以内で指定してください` });

  const priority = toInt(r.priority);
  if (isBlank(r.priority) || priority === null) errors.push({ path: 'priority', message: '優先度は整数で指定してください' });
  else if (priority < 0) errors.push({ path: 'priority', message: '優先度は 0 以上で指定してください' });
  else if (m && Array.isArray(m.approval_routes)) {
    const dup = m.approval_routes.find((x) => Number(x.is_active ?? 1) === 1 && Number(x.priority) === priority && String(x.id) !== String(r.id ?? ''));
    if (dup) warnings.push({ path: 'priority', message: `優先度 ${priority} は有効ルート「${dup.code ?? dup.name ?? dup.id}」と重複しています（同値は id 昇順で決定的に選択されます）` });
  }

  /* ---------- 条件 ---------- */
  const condParsed = parseMaybeJson(r.condition_json ?? r.condition);
  const normalizedCondition = {
    min_amount: null, max_amount: null, department_ids: null, category_ids: null, payment_method_ids: null, applicant_role_codes: null, applicant_user_ids: null,
  };
  if (condParsed.error) {
    errors.push({ path: 'condition_json', message: `条件の ${condParsed.error}` });
  } else if (condParsed.value !== null && condParsed.value !== undefined) {
    const c = condParsed.value;
    if (typeof c !== 'object' || Array.isArray(c)) {
      errors.push({ path: 'condition_json', message: '条件はオブジェクトで指定してください' });
    } else {
      for (const k of Object.keys(c)) {
        if (!CONDITION_KEYS.includes(k)) warnings.push({ path: `condition_json.${k}`, message: `未知の条件キー「${k}」は無視されます` });
      }
      for (const k of ['min_amount', 'max_amount']) {
        const v = c[k];
        if (v === null || v === undefined || v === '') continue;
        const n = toInt(v);
        if (n === null || n < 0) errors.push({ path: `condition_json.${k}`, message: `${k === 'min_amount' ? '下限金額' : '上限金額'}は 0 以上の整数で指定してください` });
        else if (n > MAX_AMOUNT + 1) errors.push({ path: `condition_json.${k}`, message: `${k === 'min_amount' ? '下限金額' : '上限金額'}が大きすぎます` });
        else normalizedCondition[k] = n;
      }
      if (normalizedCondition.min_amount !== null && normalizedCondition.max_amount !== null && normalizedCondition.min_amount > normalizedCondition.max_amount) {
        errors.push({ path: 'condition_json.max_amount', message: '上限金額は下限金額以上で指定してください（下限 ≤ 金額 < 上限）' });
      }
      if (normalizedCondition.min_amount !== null && normalizedCondition.max_amount !== null && normalizedCondition.min_amount === normalizedCondition.max_amount) {
        warnings.push({ path: 'condition_json.max_amount', message: '下限と上限が同じ金額のため、どの金額にも一致しません（半開区間 [下限, 上限)）' });
      }
      normalizedCondition.department_ids = checkIdList(c.department_ids, 'condition_json.department_ids', '部門', departments, errors);
      normalizedCondition.category_ids = checkIdList(c.category_ids, 'condition_json.category_ids', '経費区分', categories, errors);
      normalizedCondition.payment_method_ids = checkIdList(c.payment_method_ids, 'condition_json.payment_method_ids', '支払方法', paymentMethods, errors);
      normalizedCondition.applicant_role_codes = checkIdList(c.applicant_role_codes, 'condition_json.applicant_role_codes', 'ロール', roles, errors, { asString: true });
      normalizedCondition.applicant_user_ids = checkIdList(c.applicant_user_ids, 'condition_json.applicant_user_ids', '申請者', users, errors);
    }
  }

  /* ---------- ステップ ---------- */
  const stepsParsed = parseMaybeJson(r.steps_json ?? r.steps);
  const normalizedSteps = [];
  if (stepsParsed.error) {
    errors.push({ path: 'steps_json', message: `ステップの ${stepsParsed.error}` });
  } else if (!Array.isArray(stepsParsed.value) || stepsParsed.value.length === 0) {
    errors.push({ path: 'steps_json', message: 'ステップを 1 件以上定義してください' });
  } else {
    stepsParsed.value.forEach((s, i) => {
      const p = `steps_json[${i}]`;
      const step = s && typeof s === 'object' && !Array.isArray(s) ? s : {};
      if (!s || typeof s !== 'object' || Array.isArray(s)) errors.push({ path: p, message: 'ステップはオブジェクトで指定してください' });
      for (const k of Object.keys(step)) {
        if (!STEP_KEYS.includes(k)) warnings.push({ path: `${p}.${k}`, message: `未知の項目「${k}」は無視されます` });
      }

      const seq = toInt(step.seq);
      if (seq !== i + 1) errors.push({ path: `${p}.seq`, message: `seq は 1 からの連番で指定してください（期待値: ${i + 1}）` });

      if (isBlank(step.name)) errors.push({ path: `${p}.name`, message: 'ステップ名は必須です' });
      else if (typeof step.name !== 'string' || step.name.trim().length > MAX_NAME_LEN) errors.push({ path: `${p}.name`, message: `ステップ名は ${MAX_NAME_LEN} 文字以内で指定してください` });

      const type = step.approver_type;
      let ref = step.approver_ref;
      if (!APPROVER_TYPES.includes(type)) {
        errors.push({ path: `${p}.approver_type`, message: `承認者種別は ${APPROVER_TYPES.join(' / ')} のいずれかを指定してください` });
      } else if (type === 'DEPT_MANAGER') {
        ref = null;
      } else if (type === 'DEPT_MANAGER_OF') {
        const id = toInt(ref);
        if (id === null) errors.push({ path: `${p}.approver_ref`, message: '指定部門の部門長には部門 ID を指定してください' });
        else if (departments && !departments.has(String(id))) errors.push({ path: `${p}.approver_ref`, message: `部門 ID ${id} は存在しないか無効です` });
        else {
          ref = id;
          const d = deptById ? deptById.get(String(id)) : null;
          if (d && (d.manager_user_id === null || d.manager_user_id === undefined) && (step.on_empty ?? 'ERROR') === 'ERROR') {
            warnings.push({ path: `${p}.approver_ref`, message: `部門「${d.name ?? id}」に部門長が設定されていません（上位部門に部門長が居なければ提出時に NO_APPROVER になります）` });
          }
        }
      } else if (type === 'USER') {
        const id = toInt(ref);
        if (id === null) errors.push({ path: `${p}.approver_ref`, message: '指定ユーザーにはユーザー ID を指定してください' });
        else if (users && !users.has(String(id))) errors.push({ path: `${p}.approver_ref`, message: `ユーザー ID ${id} は存在しないか無効です` });
        else ref = id;
      } else if (type === 'ROLE') {
        const code = typeof ref === 'string' ? ref.trim() : '';
        if (!code) errors.push({ path: `${p}.approver_ref`, message: '指定ロールにはロールコードを指定してください' });
        else if (roles && !roles.has(code)) errors.push({ path: `${p}.approver_ref`, message: `ロール「${code}」は存在しません` });
        else ref = code;
      }

      const mode = step.mode === undefined || step.mode === null || step.mode === '' ? 'ANY' : step.mode;
      if (!STEP_MODES.includes(mode)) errors.push({ path: `${p}.mode`, message: `mode は ${STEP_MODES.join(' / ')} のいずれかを指定してください` });
      const selfAction = step.self_action === undefined || step.self_action === null || step.self_action === '' ? 'SKIP' : step.self_action;
      if (!SELF_ACTIONS.includes(selfAction)) errors.push({ path: `${p}.self_action`, message: `self_action は ${SELF_ACTIONS.join(' / ')} のいずれかを指定してください` });
      const onEmpty = step.on_empty === undefined || step.on_empty === null || step.on_empty === '' ? 'ERROR' : step.on_empty;
      if (!ON_EMPTY_VALUES.includes(onEmpty)) errors.push({ path: `${p}.on_empty`, message: `on_empty は ${ON_EMPTY_VALUES.join(' / ')} のいずれかを指定してください` });

      let minAmount = null;
      if (!(step.min_amount === undefined || step.min_amount === null || step.min_amount === '')) {
        const n = toInt(step.min_amount);
        if (n === null || n < 0) errors.push({ path: `${p}.min_amount`, message: '金額基準は 0 以上の整数で指定してください' });
        else minAmount = n;
      }

      let skipSame = 0;
      const raw = step.skip_if_same_approver;
      if (raw === undefined || raw === null || raw === '' || raw === 0 || raw === false || raw === '0' || raw === 'false') skipSame = 0;
      else if (raw === 1 || raw === true || raw === '1' || raw === 'true') skipSame = 1;
      else errors.push({ path: `${p}.skip_if_same_approver`, message: 'skip_if_same_approver は 0 / 1 で指定してください' });

      if (selfAction === 'ESCALATE' && (type === 'USER' || type === 'ROLE')) {
        warnings.push({ path: `${p}.self_action`, message: 'USER / ROLE の ESCALATE は SKIP と同じ動作になります' });
      }
      if (mode === 'ALL' && type !== 'ROLE') {
        warnings.push({ path: `${p}.mode`, message: 'ALL は候補者が複数になるロール指定で意味を持ちます（部門長・ユーザー指定では ANY と同じ）' });
      }

      normalizedSteps.push({
        seq: i + 1,
        name: typeof step.name === 'string' ? step.name.trim() : step.name,
        approver_type: type,
        approver_ref: ref === undefined ? null : ref,
        mode,
        min_amount: minAmount,
        self_action: selfAction,
        on_empty: onEmpty,
        skip_if_same_approver: skipSame,
      });
    });
  }

  /* ---------- サイズ ---------- */
  const stepsBytes = byteLength(JSON.stringify(normalizedSteps));
  const condBytes = byteLength(JSON.stringify(normalizedCondition));
  if (stepsBytes > MAX_JSON_BYTES) errors.push({ path: 'steps_json', message: 'ステップ定義が 64 KB を超えています', code: 'TOO_LARGE' });
  if (condBytes > MAX_JSON_BYTES) errors.push({ path: 'condition_json', message: '条件定義が 64 KB を超えています', code: 'TOO_LARGE' });

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    normalized: { condition: normalizedCondition, steps: normalizedSteps },
  };
}
