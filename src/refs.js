/**
 * src/refs.js — JSON 列内のマスタ参照検索（SPEC 4.5）
 *
 * FK が効かない approval_routes.condition_json / steps_json と journal_templates.lines_json を
 * SQLite の json_each / json_type / json_extract で走査し、指定マスタを参照している「有効な」
 * ルート・テンプレートを列挙する。マスタの削除・無効化前に services（admin.js）が呼び、
 * 参照があれば 409 IN_USE の details として返す。
 *
 * 走査対象（kind → 参照箇所）:
 *   user            condition_json.applicant_user_ids[] / steps_json[].approver_type=USER の approver_ref
 *   department      condition_json.department_ids[] / steps_json[].approver_type=DEPT_MANAGER_OF の approver_ref
 *                   / lines_json[].department_source=FIXED の department_id
 *   role            condition_json.applicant_role_codes[] / steps_json[].approver_type=ROLE の approver_ref
 *   account         lines_json[].account_source=FIXED の account_code
 *   category        condition_json.category_ids[] / lines_json[].filter.category_ids[]
 *   payment_method  condition_json.payment_method_ids[] / lines_json[].filter.payment_method_ids[]
 *   tax_code        lines_json[].tax_code_source=FIXED の tax_code / lines_json[].filter.tax_codes[]
 *
 * 無効化済み（is_active=0）のルート・テンプレートは対象外（SPEC 4.5「無効化してから再実行する」）。
 */

/** 対応する kind の一覧 */
export const REF_KINDS = ['user', 'department', 'role', 'account', 'category', 'payment_method', 'tax_code'];

/**
 * kind ごとの走査定義。
 *   cond:  condition_json 内の配列キー
 *   step:  steps_json の approver_type（approver_ref を比較）
 *   line:  lines_json の { when: [列, 値], key: 比較する列 }
 *   lineFilter: lines_json[].filter 内の配列キー
 */
const SCAN = {
  user: { cond: ['applicant_user_ids'], step: ['USER'], line: [], lineFilter: [] },
  department: { cond: ['department_ids'], step: ['DEPT_MANAGER_OF'], line: [{ when: ['department_source', 'FIXED'], key: 'department_id' }], lineFilter: [] },
  role: { cond: ['applicant_role_codes'], step: ['ROLE'], line: [], lineFilter: [] },
  account: { cond: [], step: [], line: [{ when: ['account_source', 'FIXED'], key: 'account_code' }], lineFilter: [] },
  category: { cond: ['category_ids'], step: [], line: [], lineFilter: ['category_ids'] },
  payment_method: { cond: ['payment_method_ids'], step: [], line: [], lineFilter: ['payment_method_ids'] },
  tax_code: { cond: [], step: [], line: [{ when: ['tax_code_source', 'FIXED'], key: 'tax_code' }], lineFilter: ['tax_codes'] },
};

/**
 * JSON パス用にキー名を検証する（定義表のキーのみ使うが、念のため英小文字・_ 以外を拒否）。
 * @param {string} k
 * @returns {string}
 */
function safeKey(k) {
  if (!/^[a-z_]+$/.test(k)) throw new Error(`不正な JSON キー: ${k}`);
  return k;
}

/**
 * 指定マスタを参照している有効なルート・テンプレートを返す。
 * @param {import('node:sqlite').DatabaseSync & {all?: Function}} db
 * @param {'user'|'department'|'role'|'account'|'category'|'payment_method'|'tax_code'} kind
 * @param {number|string} id マスタの ID（user / department / category / payment_method）またはコード（role / account / tax_code）
 * @returns {Array<{table: 'approval_routes'|'journal_templates', id: number, code: string, name: string, path: string}>}
 *   同じルート／テンプレート内に複数の参照があれば 1 件にまとめ、path は「, 」区切りで連結する
 */
export function findJsonRefs(db, kind, id) {
  const scan = SCAN[kind];
  if (!scan) throw new Error(`findJsonRefs: 未対応の kind です: ${kind}`);
  if (id === null || id === undefined || id === '') return [];
  // 比較は常に TEXT 化して行う（JSON 内の 3 と "3"、BigInt バインドの差を吸収する）
  const target = String(id);
  const found = new Map();
  const add = (table, row, path) => {
    const key = `${table}:${row.id}`;
    const cur = found.get(key);
    if (cur) {
      if (!cur.paths.includes(path)) cur.paths.push(path);
    } else {
      found.set(key, { table, id: Number(row.id), code: row.code, name: row.name, paths: [path] });
    }
  };
  const all = (sql, ...params) => db.prepare(sql).all(...params);

  /* ---------- approval_routes.condition_json の配列 ---------- */
  for (const k of scan.cond) {
    const key = safeKey(k);
    const rows = all(
      `SELECT r.id, r.code, r.name, je.key AS idx
         FROM approval_routes r, json_each(r.condition_json, '$.${key}') je
        WHERE r.is_active = 1
          AND json_type(r.condition_json, '$.${key}') = 'array'
          AND CAST(je.value AS TEXT) = ?`, target);
    for (const row of rows) add('approval_routes', row, `condition_json.${key}[${row.idx}]`);
  }

  /* ---------- approval_routes.steps_json の approver_ref ---------- */
  for (const type of scan.step) {
    const rows = all(
      `SELECT r.id, r.code, r.name, s.key AS idx
         FROM approval_routes r, json_each(r.steps_json) s
        WHERE r.is_active = 1
          AND json_type(s.value) = 'object'
          AND json_extract(s.value, '$.approver_type') = ?
          AND CAST(json_extract(s.value, '$.approver_ref') AS TEXT) = ?`, type, target);
    for (const row of rows) add('approval_routes', row, `steps_json[${row.idx}].approver_ref`);
  }

  /* ---------- journal_templates.lines_json の FIXED 系 ---------- */
  for (const spec of scan.line) {
    const whenKey = safeKey(spec.when[0]);
    const key = safeKey(spec.key);
    const rows = all(
      `SELECT t.id, t.code, t.name, l.key AS idx
         FROM journal_templates t, json_each(t.lines_json) l
        WHERE t.is_active = 1
          AND json_type(l.value) = 'object'
          AND json_extract(l.value, '$.${whenKey}') = ?
          AND CAST(json_extract(l.value, '$.${key}') AS TEXT) = ?`, spec.when[1], target);
    for (const row of rows) add('journal_templates', row, `lines_json[${row.idx}].${key}`);
  }

  /* ---------- journal_templates.lines_json の filter 配列 ---------- */
  for (const k of scan.lineFilter) {
    const key = safeKey(k);
    const rows = all(
      `SELECT t.id, t.code, t.name, l.key AS idx, f.key AS fidx
         FROM journal_templates t, json_each(t.lines_json) l, json_each(l.value, '$.filter.${key}') f
        WHERE t.is_active = 1
          AND json_type(l.value) = 'object'
          AND json_type(l.value, '$.filter.${key}') = 'array'
          AND CAST(f.value AS TEXT) = ?`, target);
    for (const row of rows) add('journal_templates', row, `lines_json[${row.idx}].filter.${key}[${row.fidx}]`);
  }

  return [...found.values()]
    .sort((a, b) => (a.table === b.table ? a.id - b.id : a.table < b.table ? -1 : 1))
    .map((x) => ({ table: x.table, id: x.id, code: x.code, name: x.name, path: x.paths.join(', ') }));
}
