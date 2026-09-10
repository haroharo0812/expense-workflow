/**
 * src/api/masters.js — 有効マスタ一括取得 API
 *
 *   GET /api/masters  ログイン → { categories, payment_methods, tax_codes, departments, users, accounts, roles, settings }
 *
 * loadMasters(db) は validateRoute / validateTemplate に渡す masters の形と同一なので、
 * サーバ側（services）からも直接 import して使える。
 */

/**
 * 有効マスタを一括で読み込む（is_active=1 のみ。roles は全件）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {{categories: object[], payment_methods: object[], tax_codes: object[], departments: object[],
 *   users: object[], accounts: object[], roles: object[], settings: object}}
 */
export function loadMasters(db) {
  const all = (sql) => db.prepare(sql).all().map((r) => ({ ...r }));
  const categories = all(
    `SELECT id, code, name, account_code, default_tax_code, sort_order
       FROM expense_categories WHERE is_active = 1 ORDER BY sort_order, id`);
  const paymentMethods = all(
    `SELECT id, code, name, credit_account_code, settlement_type, sort_order
       FROM payment_methods WHERE is_active = 1 ORDER BY sort_order, id`);
  const taxCodes = all(
    `SELECT code, name, rate, deductible_rate, tax_account_code, valid_from, valid_to, sort_order
       FROM tax_codes WHERE is_active = 1 ORDER BY sort_order, code`);
  const departments = all(
    `SELECT d.id, d.code, d.name, d.parent_id, d.manager_user_id, m.name AS manager_name, d.sort_order
       FROM departments d LEFT JOIN users m ON m.id = d.manager_user_id
      WHERE d.is_active = 1 ORDER BY d.sort_order, d.id`);
  const users = all(
    `SELECT id, login_id, name, department_id FROM users WHERE is_active = 1 ORDER BY id`);
  const accounts = all(
    `SELECT code, name, kind, sort_order FROM accounts WHERE is_active = 1 ORDER BY sort_order, code`);
  const roles = all(`SELECT code, name, is_system FROM roles ORDER BY is_system DESC, code`);

  const settingRows = db.prepare('SELECT key, value FROM app_settings').all();
  const raw = Object.fromEntries(settingRows.map((r) => [r.key, r.value]));
  const settings = {
    company_name: raw.company_name ?? '',
    tax_rounding: raw.tax_rounding ?? 'FLOOR',
    fiscal_year_start_month: Number(raw.fiscal_year_start_month ?? 4),
    small_amount_special: Number(raw.small_amount_special ?? 0),
    show_demo_hint: Number(raw.show_demo_hint ?? 0),
  };

  return { categories, payment_methods: paymentMethods, tax_codes: taxCodes, departments, users, accounts, roles, settings };
}

/**
 * ルータへ登録する。
 * @param {import('../router.js').Router} router
 */
export function register(router) {
  router.add('GET', '/api/masters', { auth: 'user' }, async (ctx) => loadMasters(ctx.db));
}
