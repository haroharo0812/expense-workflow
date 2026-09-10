/**
 * src/seed.js — マスタ初期データ（SPEC 10.1）
 *
 * 役割:
 *   - seedMasters(db, { demoMode }): 設定・ロール・部門・ユーザー・科目・税区分・経費区分・支払方法・
 *     承認ルート 4 本・仕訳テンプレート 4 本を投入する。呼出側（db.js initDatabase）の tx 内で実行される。
 *   - 投入順は 部門 → ユーザー → departments.manager_user_id 更新（SPEC 4.2）。
 *   - ルート / テンプレートの JSON は 6.1 / 7.1 の既定値をすべて明示して保存する（省略形を残さない）。
 *   - demoMode=false のときは admin のみ作成し、生成した初期パスワードを戻り値で返す（呼出側が 1 回だけ表示）。
 *   - サンプル申請（10.2）は本ファイルでは扱わない（src/seed-samples.js が services 経由で投入）。
 *
 * パスワードは同期版 scrypt（hashPasswordSync）を使う（起動時 1 回のみ・tx 内で await 不可のため）。
 */

import { generatePassword, hashPasswordSync } from './auth.js';
import { bind, nowIso } from './util.js';

/** デモアカウント一覧（ログイン画面のヒント表示用。GET /api/auth/config が返す） */
export const DEMO_ACCOUNTS = [
  { login_id: 'admin', password: 'admin1234', label: '管理者（管理部）' },
  { login_id: 'shacho', password: 'pass1234', label: '社長（経営・部門長・役員）' },
  { login_id: 'senmu', password: 'pass1234', label: '専務（経営・役員）' },
  { login_id: 'sato', password: 'pass1234', label: '佐藤（営業部長）' },
  { login_id: 'yamada', password: 'pass1234', label: '山田（営業部・一般）' },
  { login_id: 'tanaka', password: 'pass1234', label: '田中（開発部長）' },
  { login_id: 'ito', password: 'pass1234', label: '伊藤（開発部・一般）' },
  { login_id: 'takahashi', password: 'pass1234', label: '高橋（管理部長・経理）' },
  { login_id: 'suzuki', password: 'pass1234', label: '鈴木（管理部・経理）' },
];

/**
 * 承認ステップの既定値を補完して完全な形にする（SPEC 6.1 の既定値）。
 * @param {object} s
 * @returns {object}
 */
export function completeStep(s) {
  return {
    seq: s.seq,
    name: s.name,
    approver_type: s.approver_type,
    approver_ref: s.approver_ref ?? null,
    mode: s.mode ?? 'ANY',
    min_amount: s.min_amount ?? null,
    self_action: s.self_action ?? 'SKIP',
    on_empty: s.on_empty ?? 'ERROR',
    skip_if_same_approver: s.skip_if_same_approver ?? 0,
  };
}

/**
 * ルート条件の既定値（全キー明示・null = 条件なし）。
 * @param {object} [c]
 * @returns {object}
 */
export function completeCondition(c = {}) {
  return {
    min_amount: c.min_amount ?? null,
    max_amount: c.max_amount ?? null,
    department_ids: c.department_ids ?? null,
    category_ids: c.category_ids ?? null,
    payment_method_ids: c.payment_method_ids ?? null,
    applicant_role_codes: c.applicant_role_codes ?? null,
    applicant_user_ids: c.applicant_user_ids ?? null,
  };
}

/**
 * 仕訳行ルールの既定値を補完して完全な形にする（SPEC 7.1 の既定値）。
 * @param {object} l
 * @returns {object}
 */
export function completeLineRule(l) {
  const accountSource = l.account_source;
  const defaultTaxSource = (accountSource === 'CATEGORY' || accountSource === 'TAX') ? 'LINE' : 'NONE';
  const defaultPartner = accountSource === 'PAYMENT_METHOD' ? 'APPLICANT' : 'NONE';
  return {
    seq: l.seq,
    side: l.side,
    account_source: accountSource,
    account_code: l.account_code ?? null,
    amount_source: l.amount_source,
    group_by: l.group_by ?? 'REPORT',
    filter: l.filter ?? null,
    department_source: l.department_source ?? 'APPLICANT',
    department_id: l.department_id ?? null,
    tax_code_source: l.tax_code_source ?? defaultTaxSource,
    tax_code: l.tax_code ?? null,
    partner_source: l.partner_source ?? defaultPartner,
    description_template: l.description_template ?? '{category_name}',
  };
}

/**
 * マスタを投入する。
 * @param {import('node:sqlite').DatabaseSync & {run: Function, get: Function, all: Function}} db
 * @param {{demoMode?: boolean}} [options]
 * @returns {{adminPassword: string|null, users: Object<string, number>, departments: Object<string, number>}}
 */
export function seedMasters(db, options = {}) {
  const { demoMode = true } = options;
  const now = nowIso();
  const run = (sql, ...p) => db.prepare(sql).run(...bind(p));

  /* ---------- 設定 ---------- */
  const settings = {
    company_name: 'サンプル株式会社',
    tax_rounding: 'FLOOR',
    fiscal_year_start_month: '4',
    small_amount_special: '0',
    show_demo_hint: demoMode ? '1' : '0',
  };
  for (const [k, v] of Object.entries(settings)) run('INSERT INTO app_settings(key, value) VALUES (?, ?)', k, v);

  /* ---------- ロール ---------- */
  const roles = [
    ['ADMIN', '管理者', 1],
    ['ACCOUNTING', '経理', 1],
    ['EXECUTIVE', '役員', 1],
  ];
  for (const [code, name, sys] of roles) run('INSERT INTO roles(code, name, is_system) VALUES (?, ?, ?)', code, name, sys);

  /* ---------- 勘定科目 ---------- */
  const accounts = [
    ['1110', '現金', 'ASSET'], ['1120', '普通預金', 'ASSET'], ['1310', '仮払消費税', 'ASSET'], ['1320', '仮払金', 'ASSET'],
    ['2110', '未払金', 'LIABILITY'], ['2130', '未払金（法人カード）', 'LIABILITY'],
    ['6110', '旅費交通費', 'EXPENSE'], ['6120', '通信費', 'EXPENSE'], ['6130', '交際費', 'EXPENSE'], ['6140', '会議費', 'EXPENSE'],
    ['6150', '消耗品費', 'EXPENSE'], ['6160', '新聞図書費', 'EXPENSE'], ['6170', '支払手数料', 'EXPENSE'], ['6190', '雑費', 'EXPENSE'],
  ];
  accounts.forEach(([code, name, kind], i) =>
    run('INSERT INTO accounts(code, name, kind, is_active, sort_order) VALUES (?, ?, ?, 1, ?)', code, name, kind, (i + 1) * 10));

  /* ---------- 税区分 ---------- */
  const taxCodes = [
    ['T10', '課税仕入10%', 10, 100, '1310', null, null],
    ['T08', '課税仕入8%（軽減）', 8, 100, '1310', null, null],
    ['T10N80', '課税仕入10%（適格なし・80%控除）', 10, 80, '1310', null, '2026-09-30'],
    ['T10N50', '課税仕入10%（適格なし・50%控除）', 10, 50, '1310', '2026-10-01', '2029-09-30'],
    ['TEX', '非課税', 0, 100, null, null, null],
    ['TNA', '不課税', 0, 100, null, null, null],
  ];
  taxCodes.forEach(([code, name, rate, ded, acc, from, to], i) =>
    run('INSERT INTO tax_codes(code, name, rate, deductible_rate, tax_account_code, valid_from, valid_to, is_active, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)',
      code, name, rate, ded, acc, from, to, (i + 1) * 10));

  /* ---------- 経費区分 ---------- */
  const categories = [
    ['TRAVEL', '旅費交通費', '6110'], ['COMM', '通信費', '6120'], ['ENT', '交際費', '6130'], ['MEETING', '会議費', '6140'],
    ['SUPPLY', '消耗品費', '6150'], ['BOOK', '新聞図書費', '6160'], ['FEE', '支払手数料', '6170'], ['MISC', '雑費', '6190'],
  ];
  const categoryIds = {};
  categories.forEach(([code, name, acc], i) => {
    const r = run('INSERT INTO expense_categories(code, name, account_code, default_tax_code, is_active, sort_order) VALUES (?, ?, ?, ?, 1, ?)',
      code, name, acc, 'T10', (i + 1) * 10);
    categoryIds[code] = Number(r.lastInsertRowid);
  });

  /* ---------- 支払方法 ---------- */
  const paymentMethods = [
    ['CASH', '立替払い', '2110', 'REIMBURSE'],
    ['CARD', '法人カード', '2130', 'EXTERNAL'],
    ['ADV', '仮払金精算', '1320', 'NONE'],
  ];
  const paymentMethodIds = {};
  paymentMethods.forEach(([code, name, acc, st], i) => {
    const r = run('INSERT INTO payment_methods(code, name, credit_account_code, settlement_type, is_active, sort_order) VALUES (?, ?, ?, ?, 1, ?)',
      code, name, acc, st, (i + 1) * 10);
    paymentMethodIds[code] = Number(r.lastInsertRowid);
  });

  /* ---------- 部門 → ユーザー → 部門長 ---------- */
  const departmentIds = {};
  const userIds = {};
  let adminPassword = null;

  const insertUser = (loginId, password, name, email, deptId, mustChange = 0) => {
    const { salt, hash } = hashPasswordSync(password);
    const r = run(
      `INSERT INTO users(login_id, password_hash, password_salt, name, email, department_id, is_active, must_change_password, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      loginId, hash, salt, name, email, deptId, mustChange, now, now);
    userIds[loginId] = Number(r.lastInsertRowid);
    return userIds[loginId];
  };
  const grantRole = (loginId, role) => run('INSERT INTO user_roles(user_id, role_code) VALUES (?, ?)', userIds[loginId], role);

  if (demoMode) {
    const departments = [
      ['EXEC', '経営（役員室）', null],
      ['SALES', '営業部', 'EXEC'],
      ['DEV', '開発部', 'EXEC'],
      ['ADM', '管理部', 'EXEC'],
    ];
    departments.forEach(([code, name, parent], i) => {
      const r = run('INSERT INTO departments(code, name, parent_id, manager_user_id, sort_order, is_active) VALUES (?, ?, ?, NULL, ?, 1)',
        code, name, parent ? departmentIds[parent] : null, (i + 1) * 10);
      departmentIds[code] = Number(r.lastInsertRowid);
    });

    insertUser('admin', 'admin1234', '管理者', 'admin@example.com', departmentIds.ADM);
    insertUser('shacho', 'pass1234', '社長 太郎', 'shacho@example.com', departmentIds.EXEC);
    insertUser('senmu', 'pass1234', '専務 次郎', 'senmu@example.com', departmentIds.EXEC);
    insertUser('sato', 'pass1234', '佐藤 一郎', 'sato@example.com', departmentIds.SALES);
    insertUser('yamada', 'pass1234', '山田 花子', 'yamada@example.com', departmentIds.SALES);
    insertUser('tanaka', 'pass1234', '田中 健', 'tanaka@example.com', departmentIds.DEV);
    insertUser('ito', 'pass1234', '伊藤 美咲', 'ito@example.com', departmentIds.DEV);
    insertUser('takahashi', 'pass1234', '高橋 誠', 'takahashi@example.com', departmentIds.ADM);
    insertUser('suzuki', 'pass1234', '鈴木 恵', 'suzuki@example.com', departmentIds.ADM);

    grantRole('admin', 'ADMIN');
    grantRole('shacho', 'EXECUTIVE');
    grantRole('senmu', 'EXECUTIVE');
    grantRole('takahashi', 'ACCOUNTING');
    grantRole('suzuki', 'ACCOUNTING');

    const managers = { EXEC: 'shacho', SALES: 'sato', DEV: 'tanaka', ADM: 'takahashi' };
    for (const [dept, login] of Object.entries(managers)) {
      run('UPDATE departments SET manager_user_id = ? WHERE id = ?', userIds[login], departmentIds[dept]);
    }
  } else {
    adminPassword = generatePassword(12);
    insertUser('admin', adminPassword, '管理者', null, null, 1);
    grantRole('admin', 'ADMIN');
  }

  /* ---------- 承認ルート ---------- */
  const accountingStep = (seq) => completeStep({
    seq, name: '経理確認', approver_type: 'ROLE', approver_ref: 'ACCOUNTING', mode: 'ANY',
    self_action: 'SKIP', on_empty: 'ERROR', skip_if_same_approver: 1,
  });
  const deptManagerStep = (seq) => completeStep({
    seq, name: '部門長承認', approver_type: 'DEPT_MANAGER', approver_ref: null, mode: 'ANY',
    self_action: 'ESCALATE', on_empty: 'SKIP', skip_if_same_approver: 0,
  });
  const insertRoute = (code, name, priority, isDefault, condition, steps, description) =>
    run(`INSERT INTO approval_routes(code, name, priority, is_default, is_active, condition_json, steps_json, description, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      code, name, priority, isDefault, JSON.stringify(completeCondition(condition)), JSON.stringify(steps), description, now);

  const routes = [];
  if (demoMode) {
    routes.push(
      ['R_HIGH', '高額申請', 10, 0, { min_amount: 100000 },
        [deptManagerStep(1),
          completeStep({ seq: 2, name: '役員承認', approver_type: 'ROLE', approver_ref: 'EXECUTIVE', mode: 'ALL', self_action: 'SKIP', on_empty: 'ERROR', skip_if_same_approver: 1 }),
          accountingStep(3)],
        '税込 100,000 円以上の申請。部門長 → 役員全員（ALL）→ 経理'],
      ['R_DEV', '開発部', 12, 0, { department_ids: [departmentIds.DEV] },
        [deptManagerStep(1),
          completeStep({ seq: 2, name: '管理部長確認', approver_type: 'DEPT_MANAGER_OF', approver_ref: departmentIds.ADM, mode: 'ANY', self_action: 'SKIP', on_empty: 'ERROR', skip_if_same_approver: 1 }),
          accountingStep(3)],
        '開発部（配下含む）の申請。部門長 → 管理部長 → 経理'],
      ['R_ENT', '交際費', 15, 0, { category_ids: [categoryIds.ENT] },
        [deptManagerStep(1),
          completeStep({ seq: 2, name: '役員承認', approver_type: 'ROLE', approver_ref: 'EXECUTIVE', mode: 'ANY', self_action: 'SKIP', on_empty: 'ERROR', skip_if_same_approver: 1 }),
          accountingStep(3)],
        '交際費を含む申請。部門長 → 役員（誰か 1 人）→ 経理'],
    );
  }
  routes.push(['R_STD', '標準', 20, 1, {}, [deptManagerStep(1), accountingStep(2)], '既定ルート。部門長 → 経理']);
  for (const r of routes) insertRoute(...r);

  /* ---------- 仕訳テンプレート ---------- */
  const insertTemplate = (code, name, event, taxMode, dateSource, descTpl, lines, isDefault, description) =>
    run(`INSERT INTO journal_templates(code, name, event, tax_mode, entry_date_source, description_template, lines_json, is_default, is_active, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      code, name, event, taxMode, dateSource, descTpl, JSON.stringify(lines.map(completeLineRule)), isDefault, now);

  insertTemplate('J_STD', '標準（税抜経理）', 'APPROVAL', 'EXCLUSIVE', 'APPROVED_AT', '経費精算 {report_no} {applicant_name}', [
    { seq: 1, side: 'DR', account_source: 'CATEGORY', amount_source: 'NET', group_by: 'CATEGORY', department_source: 'APPLICANT', tax_code_source: 'LINE', partner_source: 'NONE', description_template: '{category_name}' },
    { seq: 2, side: 'DR', account_source: 'TAX', amount_source: 'TAX', group_by: 'TAX_CODE', department_source: 'APPLICANT', tax_code_source: 'LINE', partner_source: 'NONE', description_template: '仮払消費税 {tax_code_name}' },
    { seq: 3, side: 'CR', account_source: 'PAYMENT_METHOD', amount_source: 'GROSS', group_by: 'PAYMENT_METHOD', department_source: 'APPLICANT', tax_code_source: 'NONE', partner_source: 'APPLICANT', description_template: '{payment_method_name}' },
  ], 1, '費用は経費区分ごと税抜で計上し、仮払消費税を税区分ごとに別記する');

  insertTemplate('J_INC', '税込経理', 'APPROVAL', 'INCLUSIVE', 'APPROVED_AT', '経費精算 {report_no} {applicant_name}', [
    { seq: 1, side: 'DR', account_source: 'CATEGORY', amount_source: 'GROSS', group_by: 'CATEGORY', department_source: 'APPLICANT', tax_code_source: 'LINE', partner_source: 'NONE', description_template: '{category_name}' },
    { seq: 2, side: 'CR', account_source: 'PAYMENT_METHOD', amount_source: 'GROSS', group_by: 'PAYMENT_METHOD', department_source: 'APPLICANT', tax_code_source: 'NONE', partner_source: 'APPLICANT', description_template: '{payment_method_name}' },
  ], 0, '費用を税込のまま経費区分ごとに計上する（内税）');

  insertTemplate('J_LINE', '明細別（税抜）', 'APPROVAL', 'EXCLUSIVE', 'APPROVED_AT', '経費精算 {report_no} {applicant_name}', [
    { seq: 1, side: 'DR', account_source: 'CATEGORY', amount_source: 'NET', group_by: 'LINE', department_source: 'LINE', tax_code_source: 'LINE', partner_source: 'PAYEE', description_template: '{category_name} {payee} {line_description}' },
    { seq: 2, side: 'DR', account_source: 'TAX', amount_source: 'TAX', group_by: 'LINE', department_source: 'LINE', tax_code_source: 'LINE', partner_source: 'NONE', description_template: '仮払消費税 {tax_code_name}' },
    { seq: 3, side: 'CR', account_source: 'PAYMENT_METHOD', amount_source: 'GROSS', group_by: 'REPORT', department_source: 'APPLICANT', tax_code_source: 'NONE', partner_source: 'APPLICANT', description_template: '{payment_method_name}' },
  ], 0, '明細 1 行ごとに費用行を起こす（負担部門・支払先を明細から引き継ぐ）');

  const reimburseFilter = { category_ids: null, payment_method_ids: null, tax_codes: null, settlement_types: ['REIMBURSE'] };
  insertTemplate('J_PAY', '支払（振込）', 'PAYMENT', 'INCLUSIVE', 'TODAY', '経費精算 支払 {report_no} {applicant_name}', [
    { seq: 1, side: 'DR', account_source: 'PAYMENT_METHOD', amount_source: 'GROSS', group_by: 'PAYMENT_METHOD', filter: reimburseFilter, department_source: 'APPLICANT', tax_code_source: 'NONE', partner_source: 'APPLICANT', description_template: '{payment_method_name} 精算' },
    { seq: 2, side: 'CR', account_source: 'FIXED', account_code: '1120', amount_source: 'GROSS', group_by: 'REPORT', filter: reimburseFilter, department_source: 'APPLICANT', tax_code_source: 'NONE', partner_source: 'NONE', description_template: '経費精算 振込' },
  ], 1, '立替払い（REIMBURSE）明細の未払金を普通預金から支払う。法人カードの消込は会計ソフト側で行う');

  return { adminPassword, users: userIds, departments: departmentIds, categories: categoryIds, paymentMethods: paymentMethodIds };
}
