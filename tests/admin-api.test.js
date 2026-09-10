/**
 * tests/admin-api.test.js — 管理 API（src/api/admin.js + src/services/admin.js + src/refs.js）の e2e テスト
 *
 * サーバを in-process 起動（seedSamples:false。マスタのみ）し、承認タスク・仕訳のフィクスチャは SQL で直接投入する
 * （B1 / B2 / I0 の成果物に依存しない）。
 *   権限 403 / findJsonRefs / users（CRUD・重複・ロール変更でセッション削除・無効化と affected_tasks・LAST_ADMIN・IN_USE）
 *   / departments（循環 422・部門長有効性・IN_USE）/ accounts / tax-codes / categories / payment-methods / roles（ACCOUNTING 削除 409）
 *   / approval-routes（検証 422・既定値補完・is_default 自動解除・priority 警告・413）/ journal-templates（is_default 切替・IN_USE）
 *   / reset-password → must_change_password / settings と監査ログ / audit-logs 絞り込み / backup ファイル生成
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';
import { makeClient, startTestServer } from './helpers.js';
import { findJsonRefs } from '../src/refs.js';

/* ------------------------------------------------------------------ */
/* フィクスチャ                                                        */
/* ------------------------------------------------------------------ */

let reportSeq = 0;

/**
 * PENDING の申請 + 1 段目タスク + 候補者を SQL で投入する。
 * @param {object} db
 * @param {{applicant:string, routeCode?:string, candidates:string[]}} spec
 * @returns {{reportId:number, taskId:number}}
 */
function fixturePendingReport(db, spec) {
  const u = db.get('SELECT id, department_id FROM users WHERE login_id = ?', spec.applicant);
  const route = db.get('SELECT id, condition_json, steps_json FROM approval_routes WHERE code = ?', spec.routeCode ?? 'R_STD');
  const now = '2026-09-01T09:00:00+09:00';
  reportSeq += 1;
  const r = db.run(
    `INSERT INTO expense_reports(report_no, applicant_id, department_id, title, purpose, total_amount, total_tax, status, route_id, route_snapshot_json,
                                 current_step, round, submitted_at, created_at, updated_at, version)
     VALUES (?, ?, ?, ?, '', 5000, 454, 'PENDING', ?, ?, 1, 1, ?, ?, ?, 2)`,
    `EXP-2026-9${String(reportSeq).padStart(4, '0')}`, u.id, u.department_id, `テスト申請 ${reportSeq}`, route.id,
    JSON.stringify({ id: route.id, condition: JSON.parse(route.condition_json), steps: JSON.parse(route.steps_json) }), now, now, now);
  const reportId = Number(r.lastInsertRowid);
  const cat = db.get("SELECT id FROM expense_categories WHERE code = 'TRAVEL'");
  const pm = db.get("SELECT id FROM payment_methods WHERE code = 'CASH'");
  db.run(
    `INSERT INTO expense_lines(report_id, seq, expense_date, category_id, payment_method_id, tax_code, department_id, amount, tax_amount)
     VALUES (?, 1, '2026-08-20', ?, ?, 'T10', ?, 5000, 454)`, reportId, cat.id, pm.id, u.department_id);
  const t = db.run(
    `INSERT INTO approval_tasks(report_id, round, seq, step_name, approver_type, approver_ref, mode, status)
     VALUES (?, 1, 1, '部門長承認', 'DEPT_MANAGER', NULL, 'ANY', 'PENDING')`, reportId);
  const taskId = Number(t.lastInsertRowid);
  for (const login of spec.candidates) {
    const c = db.get('SELECT id FROM users WHERE login_id = ?', login);
    db.run('INSERT INTO approval_task_candidates(task_id, user_id, is_delegate) VALUES (?, ?, 0)', taskId, c.id);
  }
  return { reportId, taskId };
}

/**
 * 監査ログの最新 1 件を取る。
 * @param {object} db @param {string} action @param {string} [targetType]
 */
function lastAudit(db, action, targetType) {
  return db.get(
    `SELECT * FROM audit_logs WHERE action = ? ${targetType ? 'AND target_type = ?' : ''} ORDER BY id DESC LIMIT 1`,
    ...(targetType ? [action, targetType] : [action]));
}

/* ------------------------------------------------------------------ */
/* テスト                                                              */
/* ------------------------------------------------------------------ */

describe('admin API', () => {
  let app; let db; let admin;
  const ids = {};                                                  // 部門・ユーザーの id

  before(async () => {
    app = await startTestServer({ seedSamples: false });
    db = app.db;
    admin = makeClient(app.baseUrl);
    await admin.login('admin', 'admin1234');
    for (const code of ['EXEC', 'SALES', 'DEV', 'ADM']) ids[code] = db.get('SELECT id FROM departments WHERE code = ?', code).id;
    for (const login of ['admin', 'shacho', 'senmu', 'sato', 'yamada', 'tanaka', 'ito', 'takahashi', 'suzuki']) ids[login] = db.get('SELECT id FROM users WHERE login_id = ?', login).id;
    ids.ENT = db.get("SELECT id FROM expense_categories WHERE code = 'ENT'").id;
    ids.TRAVEL = db.get("SELECT id FROM expense_categories WHERE code = 'TRAVEL'").id;
    ids.CASH = db.get("SELECT id FROM payment_methods WHERE code = 'CASH'").id;
  });
  after(async () => { await app.close(); });

  /* ---------------- 権限 ---------------- */
  describe('権限', () => {
    test('未ログインは 401、非 ADMIN は 403（監査 ACCESS_DENIED）', async () => {
      const anon = makeClient(app.baseUrl);
      assert.equal((await anon.get('/api/admin/users')).status, 401);
      const y = makeClient(app.baseUrl);
      await y.login('yamada');
      const before = Number(db.get("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'ACCESS_DENIED'").n);
      const r = await y.get('/api/admin/users');
      assert.equal(r.status, 403);
      assert.equal(r.json.error.code, 'FORBIDDEN');
      assert.equal((await y.put('/api/admin/settings', { tax_rounding: 'ROUND' })).status, 403);
      assert.equal((await y.post('/api/admin/backup')).status, 403);
      const afterN = Number(db.get("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'ACCESS_DENIED'").n);
      assert.ok(afterN >= before + 3);
      // 経理でも管理 API は 403
      const t = makeClient(app.baseUrl);
      await t.login('takahashi');
      assert.equal((await t.get('/api/admin/audit-logs')).status, 403);
    });

    test('JSON ボディがオブジェクトでない（文字列 / 数値 / 配列）と 400 VALIDATION で、500 にならない（SEC-05）', async () => {
      const json = { 'Content-Type': 'application/json' };
      for (const body of ['"x"', '5', '[]', 'true']) {
        const r = await admin.put(`/api/admin/users/${ids.yamada}`, body, json);
        assert.equal(r.status, 400, `PUT users ${body}: ${r.text}`);
        assert.equal(r.json.error.code, 'VALIDATION');
      }
      assert.equal((await admin.post('/api/admin/departments', '"x"', json)).status, 400);
      assert.equal((await admin.put('/api/admin/approval-routes/1', '"x"', json)).status, 400);
      assert.equal((await admin.post('/api/admin/journal-templates', '7', json)).status, 400);
      assert.equal((await admin.put('/api/admin/settings', '"x"', json)).status, 400);
      // オブジェクトなら従来どおり業務検証（422）
      assert.equal((await admin.post('/api/admin/departments', {})).status, 422);
    });
  });

  /* ---------------- refs.js ---------------- */
  describe('findJsonRefs（JSON 列のマスタ参照）', () => {
    test('シードのルート・テンプレートの参照を検出する', () => {
      const roles = findJsonRefs(db, 'role', 'ACCOUNTING');
      assert.deepEqual(roles.map((r) => r.code).sort(), ['R_DEV', 'R_ENT', 'R_HIGH', 'R_STD']);
      assert.ok(roles.every((r) => r.table === 'approval_routes' && /steps_json\[\d\]\.approver_ref/.test(r.path)));
      assert.deepEqual(findJsonRefs(db, 'role', 'EXECUTIVE').map((r) => r.code).sort(), ['R_ENT', 'R_HIGH']);
      const dev = findJsonRefs(db, 'department', ids.DEV);
      assert.equal(dev.length, 1);
      assert.equal(dev[0].code, 'R_DEV');
      assert.equal(dev[0].path, 'condition_json.department_ids[0]');
      assert.equal(findJsonRefs(db, 'department', String(ids.DEV)).length, 1, '文字列 ID でも一致する');
      const adm = findJsonRefs(db, 'department', ids.ADM);
      assert.equal(adm[0].code, 'R_DEV');
      assert.equal(adm[0].path, 'steps_json[1].approver_ref');
      assert.deepEqual(findJsonRefs(db, 'category', ids.ENT).map((r) => r.code), ['R_ENT']);
      const acc = findJsonRefs(db, 'account', '1120');
      assert.deepEqual(acc.map((r) => [r.table, r.code, r.path]), [['journal_templates', 'J_PAY', 'lines_json[1].account_code']]);
      assert.deepEqual(findJsonRefs(db, 'user', ids.sato), []);
      assert.deepEqual(findJsonRefs(db, 'tax_code', 'T10'), []);
      assert.deepEqual(findJsonRefs(db, 'payment_method', ids.CASH), []);
      assert.deepEqual(findJsonRefs(db, 'role', 'NOPE'), []);
      assert.throws(() => findJsonRefs(db, 'unknown', 1), /未対応の kind/);
    });

    test('テンプレートの filter 配列・FIXED 税区分・部門、ルートの USER / 申請者条件も検出し、無効化済みは除外する', () => {
      const r = db.run(
        `INSERT INTO approval_routes(code, name, priority, is_default, is_active, condition_json, steps_json, description, updated_at)
         VALUES ('R_REF', 'ref', 99, 0, 1, ?, ?, NULL, '2026-09-01T00:00:00+09:00')`,
        JSON.stringify({ applicant_user_ids: [ids.yamada], payment_method_ids: [ids.CASH], applicant_role_codes: ['EXECUTIVE'] }),
        JSON.stringify([{ seq: 1, name: 'x', approver_type: 'USER', approver_ref: ids.sato, mode: 'ANY' }]));
      const routeId = Number(r.lastInsertRowid);
      const t = db.run(
        `INSERT INTO journal_templates(code, name, event, tax_mode, entry_date_source, description_template, lines_json, is_default, is_active, updated_at)
         VALUES ('J_REF', 'ref', 'APPROVAL', 'INCLUSIVE', 'TODAY', NULL, ?, 0, 1, '2026-09-01T00:00:00+09:00')`,
        JSON.stringify([
          { seq: 1, side: 'DR', account_source: 'CATEGORY', amount_source: 'GROSS', group_by: 'CATEGORY', filter: { category_ids: [ids.TRAVEL], payment_method_ids: null, tax_codes: ['T08'], settlement_types: null }, department_source: 'FIXED', department_id: ids.SALES, tax_code_source: 'FIXED', tax_code: 'TEX', partner_source: 'NONE' },
          { seq: 2, side: 'CR', account_source: 'PAYMENT_METHOD', amount_source: 'GROSS', group_by: 'REPORT', filter: null, department_source: 'APPLICANT', tax_code_source: 'NONE', partner_source: 'APPLICANT' },
        ]));
      const tmplId = Number(t.lastInsertRowid);
      assert.deepEqual(findJsonRefs(db, 'user', ids.yamada).map((x) => x.path), ['condition_json.applicant_user_ids[0]']);
      assert.deepEqual(findJsonRefs(db, 'user', ids.sato).map((x) => x.path), ['steps_json[0].approver_ref']);
      assert.deepEqual(findJsonRefs(db, 'payment_method', ids.CASH).map((x) => x.code), ['R_REF']);
      assert.deepEqual(findJsonRefs(db, 'category', ids.TRAVEL).map((x) => [x.code, x.path]), [['J_REF', 'lines_json[0].filter.category_ids[0]']]);
      assert.deepEqual(findJsonRefs(db, 'tax_code', 'T08').map((x) => x.path), ['lines_json[0].filter.tax_codes[0]']);
      assert.deepEqual(findJsonRefs(db, 'tax_code', 'TEX').map((x) => x.path), ['lines_json[0].tax_code']);
      const sales = findJsonRefs(db, 'department', ids.SALES);
      assert.deepEqual(sales.map((x) => [x.table, x.path]), [['journal_templates', 'lines_json[0].department_id']]);
      // 無効化すると対象外になる
      db.run('UPDATE approval_routes SET is_active = 0 WHERE id = ?', routeId);
      db.run('UPDATE journal_templates SET is_active = 0 WHERE id = ?', tmplId);
      assert.deepEqual(findJsonRefs(db, 'user', ids.yamada), []);
      assert.deepEqual(findJsonRefs(db, 'tax_code', 'TEX'), []);
      db.run('DELETE FROM approval_routes WHERE id = ?', routeId);
      db.run('DELETE FROM journal_templates WHERE id = ?', tmplId);
    });
  });

  /* ---------------- users ---------------- */
  describe('users', () => {
    let newUserId; let newUserPassword;

    test('一覧（非有効を含む・検索・ロール絞り込み）', async () => {
      const r = await admin.get('/api/admin/users');
      assert.equal(r.status, 200);
      assert.equal(r.json.total, 9);
      assert.equal(r.json.items.length, 9);
      const a = r.json.items.find((u) => u.login_id === 'admin');
      assert.deepEqual(a.roles, ['ADMIN']);
      assert.equal(a.department_name, '管理部');
      const sato = r.json.items.find((u) => u.login_id === 'sato');
      assert.deepEqual(sato.is_manager_of, [ids.SALES]);
      assert.ok(!('password_hash' in a) && !('password_salt' in a));
      assert.equal((await admin.get('/api/admin/users?q=yama')).json.total, 1);
      assert.equal((await admin.get('/api/admin/users?role=ACCOUNTING')).json.total, 2);
      assert.equal((await admin.get(`/api/admin/users?department_id=${ids.DEV}`)).json.total, 2);
      assert.equal((await admin.get('/api/admin/users?limit=2&offset=8')).json.items.length, 1);
      assert.equal((await admin.get('/api/admin/users/99999')).status, 404);
      assert.equal((await admin.get('/api/admin/users/abc')).status, 404);
    });

    test('作成: パスワード省略で 12 文字生成・must_change_password=1・生成パスワードでログインできる', async () => {
      const r = await admin.post('/api/admin/users', { login_id: 'newuser', name: '新規 太郎', email: 'new@example.com', department_id: ids.SALES, roles: ['ACCOUNTING'] });
      assert.equal(r.status, 201, r.text);
      newUserId = r.json.id;
      newUserPassword = r.json.initial_password;
      assert.equal(r.json.password_generated, 1);
      assert.equal(newUserPassword.length, 12);
      assert.equal(r.json.must_change_password, 1);
      assert.deepEqual(r.json.roles, ['ACCOUNTING']);
      assert.equal(r.json.department_name, '営業部');
      const c = makeClient(app.baseUrl);
      const me = await c.login('newuser', newUserPassword);
      assert.equal(me.json.user.must_change_password, 1);
      const log = lastAudit(db, 'MASTER_CREATE', 'users');
      assert.equal(log.target_id, String(newUserId));
      assert.ok(!/password_hash|password_salt|initial_password/.test(log.detail_json));
      assert.ok(!log.detail_json.includes(newUserPassword), '監査ログにパスワードを残さない');
    });

    test('作成の検証: login_id 重複（大文字小文字無視）・弱いパスワード・存在しないロール', async () => {
      let r = await admin.post('/api/admin/users', { login_id: 'YAMADA', name: 'x' });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.details[0].path, 'login_id');
      assert.equal(r.json.error.details[0].field, 'login_id');
      r = await admin.post('/api/admin/users', { login_id: 'weak1', name: 'x', password: 'short' });
      assert.equal(r.status, 422);
      assert.ok(r.json.error.details.some((d) => d.path === 'password'));
      r = await admin.post('/api/admin/users', { login_id: 'norole', name: 'x', roles: ['NOPE'] });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.details[0].path, 'roles[0]');
      r = await admin.post('/api/admin/users', { name: 'x' });
      assert.equal(r.status, 422);
      assert.ok(r.json.error.details.some((d) => d.path === 'login_id'));
      r = await admin.post('/api/admin/users', { login_id: 'badmail', name: 'x', email: 'not-an-email' });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.details[0].path, 'email');
    });

    test('更新: password 系は 422、委任設定の検証', async () => {
      let r = await admin.put(`/api/admin/users/${newUserId}`, { password: 'Abcdefg12345' });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.details[0].path, 'password');
      r = await admin.put(`/api/admin/users/${newUserId}`, { delegate_user_id: newUserId });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.details[0].path, 'delegate_user_id');
      r = await admin.put(`/api/admin/users/${newUserId}`, { delegate_user_id: ids.sato, delegate_from: '2026-09-10', delegate_to: '2026-09-01' });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.details[0].path, 'delegate_to');
      r = await admin.put(`/api/admin/users/${newUserId}`, { delegate_user_id: ids.sato, delegate_from: '2026-09-01', delegate_to: '2026-09-30' });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.delegate_user_id, ids.sato);
      assert.equal(r.json.delegate_user_name, '佐藤 一郎');
      // 委任先を外すと期間もクリア
      r = await admin.put(`/api/admin/users/${newUserId}`, { delegate_user_id: null });
      assert.equal(r.json.delegate_from, null);
      assert.equal(r.json.delegate_to, null);
      const log = lastAudit(db, 'MASTER_UPDATE', 'users');
      const detail = JSON.parse(log.detail_json);
      assert.equal(detail.before.delegate_user_id, ids.sato);
      assert.equal(detail.after.delegate_user_id, null);
    });

    test('ロール変更で当該ユーザーのセッションを全削除する', async () => {
      const c = makeClient(app.baseUrl);
      await c.login('newuser', newUserPassword);
      assert.equal((await c.get('/api/auth/me')).status, 200);
      // 同じロールを送っただけ（変更なし）ではセッションを消さない
      let r = await admin.put(`/api/admin/users/${newUserId}`, { roles: ['ACCOUNTING'] });
      assert.equal(r.status, 200);
      assert.equal((await c.get('/api/auth/me')).status, 200);
      r = await admin.put(`/api/admin/users/${newUserId}`, { roles: ['ACCOUNTING', 'EXECUTIVE'] });
      assert.equal(r.status, 200);
      assert.deepEqual(r.json.roles, ['ACCOUNTING', 'EXECUTIVE']);
      assert.equal((await c.get('/api/auth/me')).status, 401);
      assert.equal(Number(db.get('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?', newUserId).n), 0);
    });

    test('無効化: affected_tasks の集計・セッション削除・監査 MASTER_DISABLE。DELETE も無効化のみ', async () => {
      fixturePendingReport(db, { applicant: 'yamada', candidates: ['ito', 'sato'] });
      const two = fixturePendingReport(db, { applicant: 'yamada', candidates: ['ito'] });
      const c = makeClient(app.baseUrl);
      await c.login('ito');
      const r = await admin.put(`/api/admin/users/${ids.ito}`, { is_active: 0 });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.is_active, 0);
      assert.equal(r.json.affected_tasks.length, 2);
      const stuck = r.json.affected_tasks.find((t) => t.task_id === two.taskId);
      assert.equal(stuck.remaining_active_candidates, 0);
      assert.equal(stuck.step_name, '部門長承認');
      assert.match(stuck.report_no, /^EXP-2026-9/);
      assert.equal(stuck.is_current, 1);
      const other = r.json.affected_tasks.find((t) => t.task_id !== two.taskId);
      assert.equal(other.remaining_active_candidates, 1);
      assert.ok(r.json.warnings.some((w) => /代理承認/.test(w.message)));
      assert.equal((await c.get('/api/auth/me')).status, 401);
      assert.equal(lastAudit(db, 'MASTER_DISABLE', 'users').target_id, String(ids.ito));
      assert.equal(Number(db.get('SELECT COUNT(*) AS n FROM users WHERE id = ?', ids.ito).n), 1, '物理削除しない');
      // 既に無効なユーザーへの DELETE は警告付きで返す
      let d = await admin.del(`/api/admin/users/${ids.ito}`);
      assert.equal(d.status, 200);
      assert.equal(d.json.is_active, 0);
      assert.deepEqual(d.json.affected_tasks, []);
      // 再有効化 → DELETE で再び無効化（affected_tasks 付き）
      const re = await admin.put(`/api/admin/users/${ids.ito}`, { is_active: 1 });
      assert.equal(re.json.is_active, 1);
      d = await admin.del(`/api/admin/users/${ids.ito}`);
      assert.equal(d.status, 200);
      assert.equal(d.json.is_active, 0);
      assert.equal(d.json.affected_tasks.length, 2);
      assert.equal((await admin.put(`/api/admin/users/${ids.ito}`, { is_active: 1 })).status, 200);
    });

    test('LAST_ADMIN: 自分自身の無効化・最後の ADMIN の無効化と ADMIN 剥奪は 409', async () => {
      let r = await admin.put(`/api/admin/users/${ids.admin}`, { is_active: 0 });
      assert.equal(r.status, 409);
      assert.equal(r.json.error.code, 'LAST_ADMIN');
      r = await admin.del(`/api/admin/users/${ids.admin}`);
      assert.equal(r.status, 409);
      assert.equal(r.json.error.code, 'LAST_ADMIN');
      r = await admin.put(`/api/admin/users/${ids.admin}`, { roles: ['ACCOUNTING'] });
      assert.equal(r.status, 409);
      assert.equal(r.json.error.code, 'LAST_ADMIN');
      assert.equal(Number(db.get("SELECT COUNT(*) AS n FROM user_roles WHERE user_id = ? AND role_code = 'ADMIN'", ids.admin).n), 1, 'ロールは変わっていない');
      // 2 人目の管理者がいれば、その人の無効化はできる（その後は再び最後の 1 人）
      r = await admin.post('/api/admin/users', { login_id: 'admin2', name: '管理者2', roles: ['ADMIN'], password: 'Admin2pass9' });
      assert.equal(r.status, 201);
      const admin2Id = r.json.id;
      r = await admin.put(`/api/admin/users/${admin2Id}`, { is_active: 0 });
      assert.equal(r.status, 200);
      r = await admin.put(`/api/admin/users/${ids.admin}`, { roles: [] });
      assert.equal(r.status, 409);
      assert.equal(r.json.error.code, 'LAST_ADMIN');
      // 無効な admin2 から ADMIN を外すのは可（有効な管理者数に影響しない）
      r = await admin.put(`/api/admin/users/${admin2Id}`, { roles: [] });
      assert.equal(r.status, 200);
      assert.deepEqual(r.json.roles, []);
    });

    test('IN_USE: 有効ルートの USER ステップが参照するユーザーは無効化できない', async () => {
      const route = await admin.post('/api/admin/approval-routes', {
        code: 'R_USER', name: '担当者承認', priority: 5,
        steps_json: [{ seq: 1, name: '担当者承認', approver_type: 'USER', approver_ref: newUserId }],
      });
      assert.equal(route.status, 201, route.text);
      let r = await admin.put(`/api/admin/users/${newUserId}`, { is_active: 0 });
      assert.equal(r.status, 409);
      assert.equal(r.json.error.code, 'IN_USE');
      assert.equal(r.json.error.details[0].code, 'R_USER');
      assert.equal(r.json.error.details[0].path, 'steps_json[0].approver_ref');
      assert.equal(Number(db.get('SELECT is_active FROM users WHERE id = ?', newUserId).is_active), 1);
      // ルートを無効化すれば可能
      r = await admin.put(`/api/admin/approval-routes/${route.json.id}`, { is_active: 0 });
      assert.equal(r.status, 200, r.text);
      r = await admin.put(`/api/admin/users/${newUserId}`, { is_active: 0 });
      assert.equal(r.status, 200);
      assert.equal((await admin.del(`/api/admin/approval-routes/${route.json.id}`)).status, 200);
    });
  });

  /* ---------------- departments ---------------- */
  describe('departments', () => {
    let childId;

    test('一覧・作成（上位部門・部門長付き）', async () => {
      let r = await admin.get('/api/admin/departments');
      assert.equal(r.status, 200);
      assert.equal(r.json.total, 4);
      const sales = r.json.items.find((d) => d.code === 'SALES');
      assert.equal(sales.parent_name, '経営（役員室）');
      assert.equal(sales.manager_name, '佐藤 一郎');
      assert.equal(sales.user_count, 2);
      r = await admin.post('/api/admin/departments', { code: 'SALES1', name: '営業1課', parent_id: ids.SALES, manager_user_id: ids.yamada, sort_order: 25 });
      assert.equal(r.status, 201, r.text);
      childId = r.json.id;
      assert.equal(r.json.parent_code, 'SALES');
      assert.equal(r.json.manager_name, '山田 花子');
      assert.equal(r.json.is_active, 1);
      assert.deepEqual(r.json.warnings, []);
      const log = lastAudit(db, 'MASTER_CREATE', 'departments');
      assert.equal(log.target_id, String(childId));
      assert.equal(JSON.parse(log.detail_json).after.code, 'SALES1');
      // 部門長なしは警告
      r = await admin.post('/api/admin/departments', { code: 'TMP', name: '一時' });
      assert.equal(r.status, 201);
      assert.equal(r.json.warnings[0].path, 'manager_user_id');
      assert.equal((await admin.del(`/api/admin/departments/${r.json.id}`)).status, 200);
    });

    test('検証: コード重複・自己参照・循環・深さ・部門長の有効性', async () => {
      let r = await admin.post('/api/admin/departments', { code: 'SALES', name: 'dup' });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.details[0].path, 'code');
      r = await admin.put(`/api/admin/departments/${childId}`, { parent_id: childId });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.details[0].path, 'parent_id');
      // EXEC → SALES → SALES1 の下に EXEC を置くと循環
      r = await admin.put(`/api/admin/departments/${ids.EXEC}`, { parent_id: childId });
      assert.equal(r.status, 422);
      assert.match(r.json.error.details[0].message, /循環/);
      assert.equal(db.get('SELECT parent_id FROM departments WHERE id = ?', ids.EXEC).parent_id, null);
      r = await admin.put(`/api/admin/departments/${childId}`, { manager_user_id: 99999 });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.details[0].path, 'manager_user_id');
      // 無効ユーザーは部門長にできない（newuser は前のテストで無効化済み）
      const inactive = db.get("SELECT id FROM users WHERE login_id = 'newuser'").id;
      r = await admin.put(`/api/admin/departments/${childId}`, { manager_user_id: inactive });
      assert.equal(r.status, 422);
      assert.match(r.json.error.details[0].message, /無効化/);
      r = await admin.put(`/api/admin/departments/${childId}`, { parent_id: 99999 });
      assert.equal(r.status, 422);
      // 深さ上限 20 = 新しい部門の祖先は 20 件まで。DEEP_i の祖先は i + 3 件（DEEP_0..i-1 + SALES1 + SALES + EXEC）なので
      // DEEP_17（祖先 20 件）までは可、DEEP_18（祖先 21 件）で 422
      let parent = childId;
      const chain = [];
      try {
        let failedAt = -1;
        for (let i = 0; i < 30; i++) {
          const c = await admin.post('/api/admin/departments', { code: `DEEP${i}`, name: `深い${i}`, parent_id: parent });
          if (c.status === 422) {
            assert.match(c.json.error.details[0].message, /深すぎ/);
            failedAt = i;
            break;
          }
          assert.equal(c.status, 201, c.text);
          chain.push(c.json.id);
          parent = c.json.id;
        }
        assert.equal(failedAt, 18, '祖先 20 件までは可、21 件目で拒否');
      } finally {
        for (const id of chain.reverse()) assert.equal((await admin.del(`/api/admin/departments/${id}`)).status, 200);
      }
    });

    test('無効化: 有効ルートが参照する部門は 409 IN_USE、参照のない部門は無効化でき警告を返す', async () => {
      let r = await admin.put(`/api/admin/departments/${ids.DEV}`, { is_active: 0 });
      assert.equal(r.status, 409);
      assert.equal(r.json.error.code, 'IN_USE');
      assert.equal(r.json.error.details[0].table, 'approval_routes');
      assert.equal(r.json.error.details[0].code, 'R_DEV');
      assert.equal(Number(db.get('SELECT is_active FROM departments WHERE id = ?', ids.DEV).is_active), 1);
      r = await admin.put(`/api/admin/departments/${childId}`, { is_active: 0 });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.is_active, 0);
      assert.equal(lastAudit(db, 'MASTER_DISABLE', 'departments').target_id, String(childId));
      r = await admin.put(`/api/admin/departments/${childId}`, { is_active: 1 });
      assert.equal(r.json.is_active, 1);
    });

    test('削除: 参照あり（所属ユーザー・配下部門）は 409 IN_USE、参照なしは物理削除', async () => {
      let r = await admin.del(`/api/admin/departments/${ids.SALES}`);
      assert.equal(r.status, 409);
      assert.equal(r.json.error.code, 'IN_USE');
      const tables = r.json.error.details.map((d) => d.table);
      assert.ok(tables.includes('users') && tables.includes('departments'));
      assert.ok(r.json.error.details.find((d) => d.table === 'users').count >= 2);
      r = await admin.del(`/api/admin/departments/${childId}`);
      assert.equal(r.status, 200);
      assert.equal(r.json.deleted, 1);
      assert.equal(r.json.id, childId);
      assert.equal((await admin.get(`/api/admin/departments/${childId}`)).status, 404);
      const log = lastAudit(db, 'MASTER_DISABLE', 'departments');
      assert.equal(JSON.parse(log.detail_json).deleted, 1);
    });
  });

  /* ---------------- accounts ---------------- */
  describe('accounts', () => {
    test('CRUD・コード不変・kind 絞り込み・IN_USE', async () => {
      let r = await admin.get('/api/admin/accounts?kind=EXPENSE');
      assert.equal(r.json.total, 8);
      r = await admin.post('/api/admin/accounts', { code: '6200', name: '広告宣伝費', kind: 'EXPENSE', sort_order: 200 });
      assert.equal(r.status, 201, r.text);
      assert.equal(r.json.code, '6200');
      r = await admin.post('/api/admin/accounts', { code: '6200', name: 'dup', kind: 'EXPENSE' });
      assert.equal(r.status, 422);
      r = await admin.post('/api/admin/accounts', { code: '6201', name: 'x', kind: 'WRONG' });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.details[0].path, 'kind');
      r = await admin.put('/api/admin/accounts/6200', { name: '広告費' });
      assert.equal(r.status, 200);
      assert.equal(r.json.name, '広告費');
      const log = lastAudit(db, 'MASTER_UPDATE', 'accounts');
      const detail = JSON.parse(log.detail_json);
      assert.equal(detail.before.name, '広告宣伝費');
      assert.equal(detail.after.name, '広告費');
      r = await admin.put('/api/admin/accounts/6200', { code: '6299' });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.details[0].path, 'code');
      assert.equal((await admin.get('/api/admin/accounts/6200')).json.is_active, 1);
      assert.equal((await admin.get('/api/admin/accounts/62 00')).status, 404);
      // 無効化: J_PAY が FIXED で参照する 1120 は 409、6200 は可（警告なし）
      r = await admin.put('/api/admin/accounts/1120', { is_active: 0 });
      assert.equal(r.status, 409);
      assert.equal(r.json.error.details[0].code, 'J_PAY');
      r = await admin.put('/api/admin/accounts/6110', { is_active: 0 });
      assert.equal(r.status, 200, r.text);
      assert.ok(r.json.warnings.some((w) => /経費区分/.test(w.message)), '科目を使う有効な経費区分があれば警告');
      assert.equal((await admin.put('/api/admin/accounts/6110', { is_active: 1 })).json.is_active, 1);
      // 削除: 経費区分が参照する 6110 は 409、6200 は物理削除
      r = await admin.del('/api/admin/accounts/6110');
      assert.equal(r.status, 409);
      assert.equal(r.json.error.details[0].table, 'expense_categories');
      r = await admin.del('/api/admin/accounts/6200');
      assert.equal(r.status, 200);
      assert.equal(r.json.code, '6200');
      assert.equal((await admin.get('/api/admin/accounts/6200')).status, 404);
    });
  });

  /* ---------------- tax codes ---------------- */
  describe('tax-codes', () => {
    test('作成・検証（rate / deductible_rate / 期間）・警告・IN_USE', async () => {
      let r = await admin.post('/api/admin/tax-codes', { code: 'T05', name: '課税仕入5%', rate: 5 });
      assert.equal(r.status, 201, r.text);
      assert.equal(r.json.deductible_rate, 100);
      assert.equal(r.json.tax_account_code, null);
      assert.equal(r.json.warnings[0].path, 'tax_account_code');
      r = await admin.post('/api/admin/tax-codes', { code: 'TBAD', name: 'x', rate: 101 });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.details[0].path, 'rate');
      r = await admin.post('/api/admin/tax-codes', { code: 'TBAD', name: 'x', rate: 10, deductible_rate: 70 });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.details[0].path, 'deductible_rate');
      r = await admin.post('/api/admin/tax-codes', { code: 'TBAD', name: 'x', rate: 10, valid_from: '2026-10-01', valid_to: '2026-09-30' });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.details[0].path, 'valid_to');
      r = await admin.post('/api/admin/tax-codes', { code: 'TBAD', name: 'x', rate: 10, tax_account_code: '9999' });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.details[0].path, 'tax_account_code');
      r = await admin.post('/api/admin/tax-codes', { code: 'TBAD', name: 'x' });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.details[0].path, 'rate');
      r = await admin.put('/api/admin/tax-codes/T05', { tax_account_code: '1310', valid_from: '2026-04-01' });
      assert.equal(r.status, 200);
      assert.equal(r.json.tax_account_name, '仮払消費税');
      assert.deepEqual(r.json.warnings, []);
      r = await admin.del('/api/admin/tax-codes/T10');
      assert.equal(r.status, 409);
      assert.equal(r.json.error.code, 'IN_USE');
      assert.equal(r.json.error.details[0].table, 'expense_categories');
      r = await admin.del('/api/admin/tax-codes/T05');
      assert.equal(r.status, 200);
      assert.equal((await admin.get('/api/admin/tax-codes/T05')).status, 404);
      assert.equal((await admin.get('/api/admin/tax-codes')).json.total, 6);
    });
  });

  /* ---------------- categories / payment methods ---------------- */
  describe('categories / payment-methods', () => {
    test('経費区分: 作成・検証・IN_USE（ルート条件）・削除', async () => {
      let r = await admin.post('/api/admin/categories', { code: 'AD', name: '広告費', account_code: '9999', default_tax_code: 'T10' });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.details[0].path, 'account_code');
      r = await admin.post('/api/admin/categories', { code: 'AD', name: '広告費', account_code: '6190', default_tax_code: 'T10' });
      assert.equal(r.status, 201, r.text);
      const id = r.json.id;
      assert.equal(r.json.account_name, '雑費');
      assert.equal(r.json.default_tax_code_name, '課税仕入10%');
      r = await admin.post('/api/admin/categories', { code: 'AD2', name: 'x', account_code: '1110', default_tax_code: 'T10' });
      assert.equal(r.status, 201);
      assert.ok(r.json.warnings.some((w) => /費用科目/.test(w.message)));
      assert.equal((await admin.del(`/api/admin/categories/${r.json.id}`)).status, 200);
      r = await admin.put(`/api/admin/categories/${ids.ENT}`, { is_active: 0 });
      assert.equal(r.status, 409);
      assert.equal(r.json.error.details[0].code, 'R_ENT');
      r = await admin.put(`/api/admin/categories/${id}`, { default_tax_code: 'T08', sort_order: 5 });
      assert.equal(r.status, 200);
      assert.equal(r.json.default_tax_code, 'T08');
      assert.equal((await admin.get('/api/admin/categories?is_active=1')).json.total, 9);
      r = await admin.del(`/api/admin/categories/${id}`);
      assert.equal(r.status, 200);
      assert.equal(r.json.deleted, 1);
      // 明細が参照する区分は削除不可（フィクスチャの TRAVEL）
      r = await admin.del(`/api/admin/categories/${ids.TRAVEL}`);
      assert.equal(r.status, 409);
      assert.equal(r.json.error.details[0].table, 'expense_lines');
    });

    test('支払方法: 作成・検証・削除', async () => {
      let r = await admin.post('/api/admin/payment-methods', { code: 'BANK', name: '振込済', credit_account_code: '1120', settlement_type: 'NOPE' });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.details[0].path, 'settlement_type');
      r = await admin.post('/api/admin/payment-methods', { code: 'BANK', name: '振込済', credit_account_code: '1120', settlement_type: 'NONE' });
      assert.equal(r.status, 201, r.text);
      assert.equal(r.json.credit_account_name, '普通預金');
      r = await admin.put(`/api/admin/payment-methods/${r.json.id}`, { name: '銀行振込済' });
      assert.equal(r.json.name, '銀行振込済');
      assert.equal((await admin.get('/api/admin/payment-methods')).json.total, 4);
      assert.equal((await admin.del(`/api/admin/payment-methods/${r.json.id}`)).status, 200);
      r = await admin.del(`/api/admin/payment-methods/${ids.CASH}`);
      assert.equal(r.status, 409);
    });

    test('支払方法: 提出済み申請明細が参照する精算種別の変更は 409 IN_USE、DRAFT のみ参照なら変更可（ACC-1）', async () => {
      // CASH は fixturePendingReport（PENDING）の明細から参照されている
      let r = await admin.put(`/api/admin/payment-methods/${ids.CASH}`, { settlement_type: 'EXTERNAL' });
      assert.equal(r.status, 409, r.text);
      assert.equal(r.json.error.code, 'IN_USE');
      assert.equal(r.json.error.details[0].table, 'expense_lines');
      assert.equal(r.json.error.details[0].column, 'payment_method_id');
      assert.ok(r.json.error.details[0].count >= 1);
      assert.match(r.json.error.message, /精算種別を変更できません/);
      assert.equal(db.get('SELECT settlement_type FROM payment_methods WHERE id = ?', ids.CASH).settlement_type, 'REIMBURSE');
      // 同じ値の指定や他項目の更新は通る
      r = await admin.put(`/api/admin/payment-methods/${ids.CASH}`, { settlement_type: 'REIMBURSE', name: '立替払い' });
      assert.equal(r.status, 200, r.text);
      // DRAFT だけが参照する支払方法は変更できる（提出時に再評価されるため）
      r = await admin.post('/api/admin/payment-methods', { code: 'TMP', name: '一時', credit_account_code: '2110', settlement_type: 'NONE' });
      assert.equal(r.status, 201, r.text);
      const pmId = r.json.id;
      const u = db.get("SELECT id, department_id FROM users WHERE login_id = 'yamada'");
      const rep = db.run(
        `INSERT INTO expense_reports(report_no, applicant_id, department_id, title, purpose, total_amount, total_tax, status, round, created_at, updated_at, version)
         VALUES (NULL, ?, ?, '下書き', '', 1000, 90, 'DRAFT', 0, '2026-09-01T09:00:00+09:00', '2026-09-01T09:00:00+09:00', 1)`, u.id, u.department_id);
      const reportId = Number(rep.lastInsertRowid);
      db.run(`INSERT INTO expense_lines(report_id, seq, expense_date, category_id, payment_method_id, tax_code, department_id, amount, tax_amount)
              VALUES (?, 1, '2026-08-20', ?, ?, 'T10', ?, 1000, 90)`, reportId, ids.TRAVEL, pmId, u.department_id);
      r = await admin.put(`/api/admin/payment-methods/${pmId}`, { settlement_type: 'REIMBURSE' });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.settlement_type, 'REIMBURSE');
      db.run('DELETE FROM expense_reports WHERE id = ?', reportId);
      assert.equal((await admin.del(`/api/admin/payment-methods/${pmId}`)).status, 200);
    });
  });

  /* ---------------- roles ---------------- */
  describe('roles', () => {
    test('ACCOUNTING の削除は 409（システムロール）、追加ロールの参照チェックと削除', async () => {
      let r = await admin.del('/api/admin/roles/ACCOUNTING');
      assert.equal(r.status, 409);
      assert.equal(r.json.error.code, 'IN_USE');
      assert.equal(r.json.error.details[0].reason, 'SYSTEM_ROLE');
      assert.equal(Number(db.get("SELECT COUNT(*) AS n FROM roles WHERE code = 'ACCOUNTING'").n), 1);
      r = await admin.post('/api/admin/roles', { code: 'manager', name: 'x' });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.details[0].path, 'code');
      r = await admin.post('/api/admin/roles', { code: 'MANAGER', name: '管理職' });
      assert.equal(r.status, 201, r.text);
      assert.equal(r.json.is_system, 0);
      assert.equal(r.json.user_count, 0);
      r = await admin.put('/api/admin/roles/MANAGER', { name: '管理職層', is_system: 1 });
      assert.equal(r.status, 422);
      r = await admin.put('/api/admin/roles/MANAGER', { name: '管理職層' });
      assert.equal(r.json.name, '管理職層');
      // ユーザーに割り当てると FK 参照で削除不可
      r = await admin.put(`/api/admin/users/${ids.sato}`, { roles: ['MANAGER'] });
      assert.equal(r.status, 200);
      r = await admin.del('/api/admin/roles/MANAGER');
      assert.equal(r.status, 409);
      assert.equal(r.json.error.details[0].table, 'user_roles');
      assert.equal((await admin.put(`/api/admin/users/${ids.sato}`, { roles: [] })).status, 200);
      // 有効ルートの ROLE ステップが参照していると削除不可（JSON 参照）
      const route = await admin.post('/api/admin/approval-routes', { code: 'R_MGR', name: '管理職承認', priority: 7, steps_json: [{ seq: 1, name: '管理職承認', approver_type: 'ROLE', approver_ref: 'MANAGER' }] });
      assert.equal(route.status, 201);
      r = await admin.del('/api/admin/roles/MANAGER');
      assert.equal(r.status, 409);
      assert.equal(r.json.error.details[0].table, 'approval_routes');
      assert.equal(r.json.error.details[0].code, 'R_MGR');
      assert.equal((await admin.put(`/api/admin/approval-routes/${route.json.id}`, { is_active: 0 })).status, 200);
      r = await admin.del('/api/admin/roles/MANAGER');
      assert.equal(r.status, 200);
      assert.equal(r.json.code, 'MANAGER');
      assert.equal((await admin.del(`/api/admin/approval-routes/${route.json.id}`)).status, 200);
      assert.equal((await admin.get('/api/admin/roles')).json.total, 3);
    });
  });

  /* ---------------- approval routes ---------------- */
  describe('approval-routes', () => {
    let newRouteId;

    test('一覧は JSON 列をパース済みで返す', async () => {
      const r = await admin.get('/api/admin/approval-routes');
      assert.equal(r.status, 200);
      assert.equal(r.json.total, 4);
      const std = r.json.items.find((x) => x.code === 'R_STD');
      assert.equal(std.is_default, 1);
      assert.equal(typeof std.condition_json, 'object');
      assert.ok(Array.isArray(std.steps_json));
      assert.equal(std.steps_json[1].approver_ref, 'ACCOUNTING');
      assert.equal(std.report_count, 2, 'フィクスチャの申請 2 件が R_STD を参照');
    });

    test('保存の検証 422（path 付き）', async () => {
      let r = await admin.post('/api/admin/approval-routes', { code: 'R_X', name: 'x', priority: 30, steps_json: [] });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.code, 'VALIDATION');
      assert.ok(r.json.error.details.some((d) => d.path === 'steps_json'));
      r = await admin.post('/api/admin/approval-routes', { code: 'R_X', name: 'x', priority: 30, steps_json: [{ seq: 1, name: 'a', approver_type: 'USER', approver_ref: 99999 }] });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.details[0].path, 'steps_json[0].approver_ref');
      r = await admin.post('/api/admin/approval-routes', { code: 'R_X', name: 'x', priority: 30, condition_json: { min_amount: 100, max_amount: 50 }, steps_json: [{ seq: 1, name: 'a', approver_type: 'DEPT_MANAGER' }] });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.details[0].path, 'condition_json.max_amount');
      r = await admin.post('/api/admin/approval-routes', { code: 'R STD', name: 'x', priority: 30, steps_json: [{ seq: 1, name: 'a', approver_type: 'DEPT_MANAGER' }] });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.details[0].path, 'code');
      r = await admin.post('/api/admin/approval-routes', { code: 'R_STD', name: 'x', priority: 30, steps_json: [{ seq: 1, name: 'a', approver_type: 'DEPT_MANAGER' }] });
      assert.equal(r.status, 422, 'コード重複');
      assert.equal(r.json.error.details[0].path, 'code');
      r = await admin.post('/api/admin/approval-routes', { code: 'R_X', name: 'x', priority: 30, steps_json: 'not json{' });
      assert.equal(r.status, 422);
    });

    test('省略形で保存すると既定値を補完して保存し、priority 重複は warnings', async () => {
      const r = await admin.post('/api/admin/approval-routes', {
        code: 'R_MIN', name: '最小', priority: 20,
        condition_json: { department_ids: [ids.SALES], min_amount: '1000' },
        steps_json: [{ seq: 1, name: '部門長', approver_type: 'DEPT_MANAGER' }, { seq: 2, name: '経理', approver_type: 'ROLE', approver_ref: 'ACCOUNTING', mode: 'ALL' }],
      });
      assert.equal(r.status, 201, r.text);
      newRouteId = r.json.id;
      assert.deepEqual(r.json.condition_json, { min_amount: 1000, max_amount: null, department_ids: [ids.SALES], category_ids: null, payment_method_ids: null, applicant_role_codes: null, applicant_user_ids: null });
      assert.deepEqual(r.json.steps_json[0], { seq: 1, name: '部門長', approver_type: 'DEPT_MANAGER', approver_ref: null, mode: 'ANY', min_amount: null, self_action: 'SKIP', on_empty: 'ERROR', skip_if_same_approver: 0 });
      assert.equal(r.json.steps_json[1].mode, 'ALL');
      assert.ok(r.json.warnings.some((w) => w.path === 'priority' && /R_STD/.test(w.message)));
      // DB には完全形の JSON 文字列が保存されている
      const row = db.get('SELECT condition_json, steps_json FROM approval_routes WHERE id = ?', newRouteId);
      assert.equal(JSON.parse(row.steps_json)[0].on_empty, 'ERROR');
      assert.equal(JSON.parse(row.condition_json).min_amount, 1000);
      assert.equal(lastAudit(db, 'MASTER_CREATE', 'approval_routes').target_id, String(newRouteId));
    });

    test('is_default=1 にすると既存の既定ルートを自動解除する', async () => {
      let r = await admin.put(`/api/admin/approval-routes/${newRouteId}`, { is_default: 1 });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.is_default, 1);
      const std = db.get("SELECT id, is_default FROM approval_routes WHERE code = 'R_STD'");
      assert.equal(Number(std.is_default), 0);
      assert.equal(Number(db.get('SELECT COUNT(*) AS n FROM approval_routes WHERE is_default = 1 AND is_active = 1').n), 1);
      // 戻す
      r = await admin.put(`/api/admin/approval-routes/${std.id}`, { is_default: 1 });
      assert.equal(r.status, 200);
      assert.equal(Number(db.get('SELECT is_default FROM approval_routes WHERE id = ?', newRouteId).is_default), 0);
      // 既定を外して既定なしになると警告
      r = await admin.put(`/api/admin/approval-routes/${std.id}`, { is_default: 0 });
      assert.ok(r.json.warnings.some((w) => /NO_ROUTE/.test(w.message)));
      assert.equal((await admin.put(`/api/admin/approval-routes/${std.id}`, { is_default: 1 })).json.is_default, 1);
    });

    test('JSON が 64 KB を超えると 413', async () => {
      const steps = Array.from({ length: 400 }, (_, i) => ({ seq: i + 1, name: 'S'.repeat(100), approver_type: 'DEPT_MANAGER' }));
      const r = await admin.post('/api/admin/approval-routes', { code: 'R_BIG', name: 'big', priority: 40, steps_json: steps });
      assert.equal(r.status, 413);
      assert.equal(r.json.error.details[0].path, 'steps_json');
    });

    test('無効化（MASTER_DISABLE）と削除（申請が参照していれば 409）', async () => {
      let r = await admin.put(`/api/admin/approval-routes/${newRouteId}`, { is_active: 0 });
      assert.equal(r.status, 200);
      assert.equal(r.json.is_active, 0);
      assert.equal(lastAudit(db, 'MASTER_DISABLE', 'approval_routes').target_id, String(newRouteId));
      const std = db.get("SELECT id FROM approval_routes WHERE code = 'R_STD'");
      r = await admin.del(`/api/admin/approval-routes/${std.id}`);
      assert.equal(r.status, 409);
      assert.equal(r.json.error.code, 'IN_USE');
      assert.equal(r.json.error.details[0].table, 'expense_reports');
      r = await admin.del(`/api/admin/approval-routes/${newRouteId}`);
      assert.equal(r.status, 200);
      assert.equal(r.json.deleted, 1);
      assert.equal((await admin.get(`/api/admin/approval-routes/${newRouteId}`)).status, 404);
    });

    test('定義が古くて検証に落ちるルートでも、JSON に触れない無効化は通る（定義は据え置き）', async () => {
      const c = await admin.post('/api/admin/approval-routes', { code: 'R_STALE', name: '古い', priority: 50, steps_json: [{ seq: 1, name: 'a', approver_type: 'DEPT_MANAGER' }] });
      assert.equal(c.status, 201);
      // 検証をすり抜けた古い定義を模す（存在しないユーザーを参照）
      db.run('UPDATE approval_routes SET steps_json = ? WHERE id = ?', JSON.stringify([{ seq: 1, name: 'a', approver_type: 'USER', approver_ref: 99999 }]), c.json.id);
      let r = await admin.put(`/api/admin/approval-routes/${c.json.id}`, { name: '改名' });
      assert.equal(r.status, 422, '有効のままの更新は検証に落ちる');
      r = await admin.put(`/api/admin/approval-routes/${c.json.id}`, { is_active: 0 });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.is_active, 0);
      assert.equal(r.json.steps_json[0].approver_ref, 99999, '定義は書き換えない');
      assert.ok(r.json.warnings.some((w) => /無効化のため無視/.test(w.message)));
      r = await admin.put(`/api/admin/approval-routes/${c.json.id}`, { is_active: 1 });
      assert.equal(r.status, 422, '再有効化は検証を通す必要がある');
      assert.equal((await admin.del(`/api/admin/approval-routes/${c.json.id}`)).status, 200);
    });
  });

  /* ---------------- journal templates ---------------- */
  describe('journal-templates', () => {
    let newTmplId;

    test('検証 422（INCLUSIVE で NET）と PAYMENT の TODAY 固定', async () => {
      let r = await admin.post('/api/admin/journal-templates', {
        code: 'J_X', name: 'x', event: 'APPROVAL', tax_mode: 'INCLUSIVE', entry_date_source: 'APPROVED_AT',
        lines_json: [{ seq: 1, side: 'DR', account_source: 'CATEGORY', amount_source: 'NET' }, { seq: 2, side: 'CR', account_source: 'PAYMENT_METHOD', amount_source: 'GROSS' }],
      });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.details[0].path, 'lines_json[0].amount_source');
      r = await admin.post('/api/admin/journal-templates', {
        code: 'J_X', name: 'x', event: 'PAYMENT', tax_mode: 'INCLUSIVE', entry_date_source: 'APPROVED_AT',
        lines_json: [{ seq: 1, side: 'DR', account_source: 'PAYMENT_METHOD', amount_source: 'GROSS' }, { seq: 2, side: 'CR', account_source: 'FIXED', account_code: '1120', amount_source: 'GROSS' }],
      });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.details[0].path, 'entry_date_source');
      r = await admin.post('/api/admin/journal-templates', { code: 'J_X', name: 'x', event: 'APPROVAL', tax_mode: 'INCLUSIVE', entry_date_source: 'TODAY', lines_json: [] });
      assert.equal(r.status, 422);
      r = await admin.post('/api/admin/journal-templates', { code: 'J_STD', name: 'dup', event: 'APPROVAL', tax_mode: 'INCLUSIVE', entry_date_source: 'TODAY', lines_json: [{ seq: 1, side: 'DR', account_source: 'CATEGORY', amount_source: 'GROSS' }, { seq: 2, side: 'CR', account_source: 'PAYMENT_METHOD', amount_source: 'GROSS' }] });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.details[0].path, 'code');
    });

    test('作成（既定値補完）と is_default の event ごとの切替', async () => {
      let r = await admin.post('/api/admin/journal-templates', {
        code: 'J_NEW', name: '税込（新）', event: 'APPROVAL', tax_mode: 'INCLUSIVE', entry_date_source: 'TODAY', is_default: 1,
        description_template: '経費 {report_no}',
        lines_json: [{ seq: 1, side: 'DR', account_source: 'CATEGORY', amount_source: 'GROSS', group_by: 'CATEGORY' }, { seq: 2, side: 'CR', account_source: 'PAYMENT_METHOD', amount_source: 'GROSS' }],
      });
      assert.equal(r.status, 201, r.text);
      newTmplId = r.json.id;
      assert.equal(r.json.is_default, 1);
      assert.equal(r.json.lines_json[1].partner_source, 'APPLICANT', 'PAYMENT_METHOD の既定 partner');
      assert.equal(r.json.lines_json[0].tax_code_source, 'LINE');
      assert.equal(r.json.lines_json[1].group_by, 'REPORT');
      assert.equal(r.json.lines_json[0].description_template, '{category_name}');
      const list = (await admin.get('/api/admin/journal-templates')).json.items;
      assert.equal(list.find((t) => t.code === 'J_STD').is_default, 0, 'APPROVAL の既定が切り替わる');
      assert.equal(list.find((t) => t.code === 'J_PAY').is_default, 1, 'PAYMENT の既定は影響なし');
      assert.equal(list.find((t) => t.code === 'J_NEW').is_default, 1);
      assert.equal((await admin.get('/api/admin/journal-templates?event=PAYMENT')).json.total, 1);
      // 戻す
      const std = db.get("SELECT id FROM journal_templates WHERE code = 'J_STD'");
      r = await admin.put(`/api/admin/journal-templates/${std.id}`, { is_default: 1 });
      assert.equal(r.status, 200, r.text);
      assert.equal(Number(db.get('SELECT is_default FROM journal_templates WHERE id = ?', newTmplId).is_default), 0);
      // 名前だけの更新でも定義は再検証され保存形は保たれる（警告は返るがエラーではない）
      r = await admin.put(`/api/admin/journal-templates/${newTmplId}`, { name: '税込（改）' });
      assert.equal(r.status, 200);
      assert.equal(r.json.name, '税込（改）');
      assert.equal(r.json.lines_json.length, 2);
    });

    test('削除: 仕訳伝票が参照していれば 409、なければ物理削除', async () => {
      const std = db.get("SELECT id FROM journal_templates WHERE code = 'J_STD'");
      const rep = db.get("SELECT id FROM expense_reports ORDER BY id LIMIT 1");
      db.run(
        `INSERT INTO journal_entries(entry_no, report_id, template_id, event, entry_date, description, status, total_debit, total_credit, created_by, created_at, version)
         VALUES ('JE-2026-99999', ?, ?, 'APPROVAL', '2026-09-01', 't', 'CONFIRMED', 5000, 5000, ?, '2026-09-01T00:00:00+09:00', 1)`, rep.id, std.id, ids.admin);
      let r = await admin.del(`/api/admin/journal-templates/${std.id}`);
      assert.equal(r.status, 409);
      assert.equal(r.json.error.code, 'IN_USE');
      assert.equal(r.json.error.details[0].table, 'journal_entries');
      r = await admin.del(`/api/admin/journal-templates/${newTmplId}`);
      assert.equal(r.status, 200);
      assert.equal(r.json.deleted, 1);
      assert.equal((await admin.get(`/api/admin/journal-templates/${newTmplId}`)).status, 404);
      db.run("DELETE FROM journal_entries WHERE entry_no = 'JE-2026-99999'");
    });

    test('定義が古くて検証に落ちるテンプレートでも、lines_json に触れない無効化は通る', async () => {
      const c = await admin.post('/api/admin/journal-templates', {
        code: 'J_STALE', name: '古い', event: 'APPROVAL', tax_mode: 'INCLUSIVE', entry_date_source: 'TODAY',
        lines_json: [{ seq: 1, side: 'DR', account_source: 'CATEGORY', amount_source: 'GROSS' }, { seq: 2, side: 'CR', account_source: 'PAYMENT_METHOD', amount_source: 'GROSS' }],
      });
      assert.equal(c.status, 201, c.text);
      db.run('UPDATE journal_templates SET lines_json = ? WHERE id = ?',
        JSON.stringify([{ seq: 1, side: 'DR', account_source: 'FIXED', account_code: '9999', amount_source: 'GROSS' }, { seq: 2, side: 'CR', account_source: 'PAYMENT_METHOD', amount_source: 'GROSS' }]), c.json.id);
      let r = await admin.put(`/api/admin/journal-templates/${c.json.id}`, { name: '改名' });
      assert.equal(r.status, 422);
      r = await admin.put(`/api/admin/journal-templates/${c.json.id}`, { is_active: 0 });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.is_active, 0);
      assert.equal(r.json.lines_json[0].account_code, '9999');
      assert.ok(r.json.warnings.some((w) => /無効化のため無視/.test(w.message)));
      assert.equal((await admin.del(`/api/admin/journal-templates/${c.json.id}`)).status, 200);
    });
  });

  /* ---------------- reset-password ---------------- */
  describe('reset-password', () => {
    test('生成 → must_change_password=1・旧パスワード無効・監査 PASSWORD_RESET（パスワードは記録しない）', async () => {
      const c = makeClient(app.baseUrl);
      await c.login('yamada');
      const r = await admin.post(`/api/admin/users/${ids.yamada}/reset-password`, {});
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.password_generated, 1);
      assert.equal(r.json.new_password.length, 12);
      assert.equal(r.json.must_change_password, 1);
      assert.equal((await c.get('/api/auth/me')).status, 401, '既存セッションは削除される');
      const old = await c.post('/api/auth/login', { login_id: 'yamada', password: 'pass1234' });
      assert.equal(old.status, 401);
      const me = await c.login('yamada', r.json.new_password);
      assert.equal(me.json.user.must_change_password, 1);
      assert.equal(Number(db.get('SELECT must_change_password FROM users WHERE id = ?', ids.yamada).must_change_password), 1);
      const log = lastAudit(db, 'PASSWORD_RESET', 'users');
      assert.equal(log.target_id, String(ids.yamada));
      assert.ok(!log.detail_json.includes(r.json.new_password));
      assert.equal(JSON.parse(log.detail_json).password_generated, 1);
    });

    test('指定パスワード: ポリシー違反は 422、適合なら設定される', async () => {
      let r = await admin.post(`/api/admin/users/${ids.yamada}/reset-password`, { new_password: 'yamada' });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.details[0].path, 'new_password');
      r = await admin.post(`/api/admin/users/${ids.yamada}/reset-password`, { new_password: 'pass1234' });
      assert.equal(r.status, 200);
      assert.equal(r.json.password_generated, 0);
      assert.equal(r.json.new_password, 'pass1234');
      const c = makeClient(app.baseUrl);
      assert.equal((await c.login('yamada', 'pass1234')).status, 200);
      assert.equal((await admin.post('/api/admin/users/99999/reset-password', {})).status, 404);
    });
  });

  /* ---------------- settings ---------------- */
  describe('settings', () => {
    test('取得・更新（before/after 監査）・未知キーと範囲外は 422', async () => {
      let r = await admin.get('/api/admin/settings');
      assert.equal(r.status, 200);
      assert.deepEqual(Object.keys(r.json).sort(), ['company_name', 'fiscal_year_start_month', 'show_demo_hint', 'small_amount_special', 'tax_rounding']);
      assert.equal(r.json.tax_rounding, 'FLOOR');
      assert.equal(r.json.fiscal_year_start_month, 4);
      r = await admin.put('/api/admin/settings', { tax_rounding: 'ROUND', small_amount_special: 1, company_name: 'テスト株式会社' });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.tax_rounding, 'ROUND');
      assert.equal(r.json.small_amount_special, 1);
      assert.equal(r.json.company_name, 'テスト株式会社');
      assert.deepEqual(r.json.changed.sort(), ['company_name', 'small_amount_special', 'tax_rounding']);
      const log = lastAudit(db, 'SETTINGS_UPDATE', 'app_settings');
      const detail = JSON.parse(log.detail_json);
      assert.deepEqual(detail.before, { tax_rounding: 'FLOOR', small_amount_special: '0', company_name: 'サンプル株式会社' });
      assert.deepEqual(detail.after, { tax_rounding: 'ROUND', small_amount_special: '1', company_name: 'テスト株式会社' });
      assert.equal(log.user_id, ids.admin);
      // 同じ値の再送は changed 空・監査なし
      const n = Number(db.get("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'SETTINGS_UPDATE'").n);
      r = await admin.put('/api/admin/settings', { tax_rounding: 'ROUND' });
      assert.deepEqual(r.json.changed, []);
      assert.equal(Number(db.get("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'SETTINGS_UPDATE'").n), n);
      r = await admin.put('/api/admin/settings', { unknown_key: 1 });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.details[0].path, 'unknown_key');
      r = await admin.put('/api/admin/settings', { fiscal_year_start_month: 13 });
      assert.equal(r.status, 422);
      r = await admin.put('/api/admin/settings', { tax_rounding: 'CEIL' });
      assert.equal(r.status, 422);
      r = await admin.put('/api/admin/settings', { show_demo_hint: 0, fiscal_year_start_month: '1' });
      assert.equal(r.status, 200);
      assert.equal(r.json.show_demo_hint, 0);
      assert.equal(r.json.fiscal_year_start_month, 1);
      // GET /api/masters にも反映される
      const m = await admin.get('/api/masters');
      assert.equal(m.json.settings.tax_rounding, 'ROUND');
      assert.equal(m.json.settings.fiscal_year_start_month, 1);
      await admin.put('/api/admin/settings', { tax_rounding: 'FLOOR', small_amount_special: 0, show_demo_hint: 1, fiscal_year_start_month: 4, company_name: 'サンプル株式会社' });
    });
  });

  /* ---------------- audit logs ---------------- */
  describe('audit-logs', () => {
    test('絞り込み（action / target_type / user_id / 期間 / q）とページング', async () => {
      let r = await admin.get('/api/admin/audit-logs?action=SETTINGS_UPDATE');
      assert.equal(r.status, 200);
      assert.ok(r.json.total >= 2);
      assert.ok(r.json.items.every((i) => i.action === 'SETTINGS_UPDATE'));
      const it = r.json.items[0];
      assert.equal(it.user_login_id, 'admin');
      assert.equal(it.user_name, '管理者');
      assert.equal(typeof it.detail, 'object');
      assert.ok('before' in it.detail && 'after' in it.detail);
      assert.match(it.created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+09:00$/);
      r = await admin.get('/api/admin/audit-logs?action=SETTINGS_UPDATE,BACKUP&limit=1');
      assert.equal(r.json.items.length, 1);
      assert.equal(r.json.limit, 1);
      r = await admin.get(`/api/admin/audit-logs?target_type=users&target_id=${ids.yamada}`);
      assert.ok(r.json.items.some((i) => i.action === 'PASSWORD_RESET'));
      assert.ok(r.json.items.every((i) => i.target_type === 'users' && i.target_id === String(ids.yamada)));
      r = await admin.get(`/api/admin/audit-logs?user_id=${ids.yamada}`);
      assert.ok(r.json.items.every((i) => i.user_id === ids.yamada));
      assert.ok(r.json.items.some((i) => i.action === 'LOGIN_OK'));
      const today = db.get("SELECT substr(MAX(created_at), 1, 10) AS d FROM audit_logs").d;
      r = await admin.get(`/api/admin/audit-logs?from=${today}&to=${today}`);
      const all = await admin.get('/api/admin/audit-logs');
      assert.equal(r.json.total, all.json.total);
      r = await admin.get('/api/admin/audit-logs?from=2000-01-01&to=2000-01-02');
      assert.equal(r.json.total, 0);
      r = await admin.get('/api/admin/audit-logs?q=ACCESS_DEN');
      assert.ok(r.json.total >= 1 && r.json.items.every((i) => i.action === 'ACCESS_DENIED'));
      r = await admin.get('/api/admin/audit-logs?from=2026/01/01');
      assert.equal(r.status, 422);
      // 新しい順
      const ids2 = all.json.items.map((i) => i.id);
      assert.deepEqual(ids2, [...ids2].sort((a, b) => b - a));
    });
  });

  /* ---------------- backup ---------------- */
  describe('backup', () => {
    test('VACUUM INTO で data/backup-YYYYMMDD-HHmmss.db を生成し、開ける DB になっている', async () => {
      const r = await admin.post('/api/admin/backup');
      assert.equal(r.status, 200, r.text);
      assert.match(r.json.file_name, /^backup-\d{8}-\d{6}(-\d+)?\.db$/);
      assert.equal(path.dirname(r.json.path), app.config.dataDir);
      assert.ok(fs.existsSync(r.json.path));
      assert.ok(r.json.size_bytes > 0);
      assert.equal(fs.statSync(r.json.path).size, r.json.size_bytes);
      const copy = new DatabaseSync(r.json.path, { readOnly: true });
      try {
        const n = Number(copy.prepare('SELECT COUNT(*) AS n FROM users').get().n);
        assert.equal(n, Number(db.get('SELECT COUNT(*) AS n FROM users').n));
        assert.equal(Number(copy.prepare('PRAGMA user_version').get().user_version), Number(db.get('PRAGMA user_version').user_version));
      } finally { copy.close(); }
      const log = lastAudit(db, 'BACKUP');
      assert.equal(log.target_id, r.json.file_name);
      // 連続実行しても別名で保存される
      const r2 = await admin.post('/api/admin/backup');
      assert.equal(r2.status, 200);
      assert.notEqual(r2.json.file_name, r.json.file_name);
      assert.ok(fs.existsSync(r2.json.path));
    });
  });
});
