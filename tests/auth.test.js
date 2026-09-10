/**
 * tests/auth.test.js — 認証・ルータ共通処理の e2e テスト
 *   ログイン成功/失敗、5 回でロック 429、セッション Cookie 属性、/me、logout 後 401、
 *   パスワード変更とポリシー、X-Requested-With 欠落 400、Host 不正 400、Sec-Fetch-Site 403、
 *   公開 config、masters、ボディ検査（415/400/413）、静的配信、セキュリティヘッダ、役割制限と ACCESS_DENIED 監査
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { loginGuard, passwordPolicy } from '../src/auth.js';
import { makeClient, rawRequest, startTestServer } from './helpers.js';

describe('auth API（デモモード）', () => {
  /** @type {Awaited<ReturnType<typeof startTestServer>>} */
  let app;
  before(async () => { app = await startTestServer(); loginGuard.clear(); });
  after(async () => { loginGuard.clear(); await app.close(); });

  test('GET /api/auth/config は公開でデモアカウントを返す', async () => {
    const c = makeClient(app.baseUrl);
    const r = await c.get('/api/auth/config');
    assert.equal(r.status, 200);
    assert.equal(r.json.company_name, 'サンプル株式会社');
    assert.equal(r.json.show_demo_hint, 1);
    assert.equal(r.json.demo_mode, 1);
    assert.equal(r.json.demo_accounts.length, 9);
    const y = r.json.demo_accounts.find((a) => a.login_id === 'yamada');
    assert.deepEqual(Object.keys(y).sort(), ['label', 'login_id', 'password']);
    assert.equal(y.password, 'pass1234');
    assert.equal(r.headers.get('cache-control'), 'no-store');
    // show_demo_hint=0 のときも demo_accounts は空配列で付く（SPEC 8 章 v1.2 の契約。SC-04）
    app.db.run("UPDATE app_settings SET value = '0' WHERE key = 'show_demo_hint'");
    try {
      const off = await c.get('/api/auth/config');
      assert.equal(off.json.show_demo_hint, 0);
      assert.deepEqual(off.json.demo_accounts, []);
    } finally {
      app.db.run("UPDATE app_settings SET value = '1' WHERE key = 'show_demo_hint'");
    }
  });

  test('ログイン: login_id が 50 文字を超えると 422 で、ガード Map にキーを残さない。窓外のエントリはログイン時に掃除される', async () => {
    const c = makeClient(app.baseUrl);
    const long = 'x'.repeat(51);
    const r = await c.post('/api/auth/login', { login_id: long, password: 'whatever1' });
    assert.equal(r.status, 422);
    assert.equal(r.json.error.details[0].field, 'login_id');
    assert.equal(loginGuard.has(long.toLowerCase()), false);
    // 存在しない ID の失敗 1 回はエントリが残るが、窓（5 分）を過ぎたエントリは次のログイン処理で掃除される
    const ghost = `ghost-${Date.now()}`;
    assert.equal((await c.post('/api/auth/login', { login_id: ghost, password: 'whatever1' })).status, 401);
    assert.ok(loginGuard.has(ghost));
    loginGuard.get(ghost).firstAt -= 6 * 60 * 1000;                 // 6 分前の失敗に見せる
    const stale = `stale-${Date.now()}`;
    loginGuard.set(stale, { fails: 5, firstAt: Date.now() - 11 * 60 * 1000, lockedUntil: Date.now() - 60 * 1000 });   // ロック満了済み
    const locked = `locked-${Date.now()}`;
    loginGuard.set(locked, { fails: 5, firstAt: Date.now() - 6 * 60 * 1000, lockedUntil: Date.now() + 60 * 1000 });   // ロック中（窓外でも残す）
    assert.equal((await c.post('/api/auth/login', { login_id: 'yamada', password: 'pass1234' })).status, 200);
    assert.equal(loginGuard.has(ghost), false, '窓外の失敗 1 回エントリは掃除される');
    assert.equal(loginGuard.has(stale), false, 'ロック満了済みも掃除される');
    assert.equal(loginGuard.has(locked), true, 'ロック中は残る');
    loginGuard.delete(locked);
  });

  test('ログイン成功: ユーザー情報と Cookie 属性', async () => {
    const c = makeClient(app.baseUrl);
    const r = await c.post('/api/auth/login', { login_id: 'yamada', password: 'pass1234' });
    assert.equal(r.status, 200);
    assert.equal(r.json.user.login_id, 'yamada');
    assert.equal(r.json.user.name, '山田 花子');
    assert.equal(r.json.user.department_name, '営業部');
    assert.deepEqual(r.json.user.roles, []);
    assert.deepEqual(r.json.user.is_manager_of, []);
    assert.equal(r.json.user.must_change_password, 0);
    assert.equal(r.setCookies.length, 1);
    const sc = r.setCookies[0];
    assert.match(sc, /^ewf_session=[A-Za-z0-9_-]{43}; /);
    assert.match(sc, /HttpOnly/);
    assert.match(sc, /SameSite=Lax/);
    assert.match(sc, /Path=\//);
    assert.match(sc, /Max-Age=43200/);
    assert.doesNotMatch(sc, /Secure/);
    // DB には sha256 のみ保存され、平文トークンは保存されない
    const token = sc.split(';')[0].split('=')[1];
    assert.equal(app.db.get('SELECT COUNT(*) AS n FROM sessions WHERE id = ?', token).n, 0);
    assert.equal(app.db.get('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?', r.json.user.id).n >= 1, true);
    // 監査 LOGIN_OK
    const a = app.db.get('SELECT * FROM audit_logs WHERE action = ? AND user_id = ? ORDER BY id DESC', 'LOGIN_OK', r.json.user.id);
    assert.ok(a);
  });

  test('ログインIDは大文字小文字を区別しない', async () => {
    const c = makeClient(app.baseUrl);
    const r = await c.post('/api/auth/login', { login_id: 'YAMADA', password: 'pass1234' });
    assert.equal(r.status, 200);
    assert.equal(r.json.user.login_id, 'yamada');
  });

  test('ログイン失敗: パスワード違い・存在しないユーザーは同じ 401', async () => {
    const c = makeClient(app.baseUrl);
    const r1 = await c.post('/api/auth/login', { login_id: 'yamada', password: 'wrong' });
    assert.equal(r1.status, 401);
    assert.equal(r1.json.error.code, 'UNAUTHORIZED');
    assert.equal(r1.json.error.message, 'ログインIDまたはパスワードが違います');
    const r2 = await c.post('/api/auth/login', { login_id: 'nobody', password: 'pass1234' });
    assert.equal(r2.status, 401);
    assert.equal(r2.json.error.message, r1.json.error.message);
    assert.equal(r2.setCookies.length, 0);
    const fails = app.db.all('SELECT detail_json FROM audit_logs WHERE action = ? ORDER BY id DESC LIMIT 2', 'LOGIN_FAIL');
    assert.equal(fails.length, 2);
    assert.equal(JSON.parse(fails[0].detail_json).login_id, 'nobody');
    loginGuard.clear();
  });

  test('ログイン: 必須項目欠落は 422 VALIDATION', async () => {
    const c = makeClient(app.baseUrl);
    const r = await c.post('/api/auth/login', { login_id: 'yamada' });
    assert.equal(r.status, 422);
    assert.equal(r.json.error.code, 'VALIDATION');
    assert.deepEqual(r.json.error.details, [{ field: 'password', message: 'パスワード は必須です' }]);
  });

  test('5 回失敗でロック: 6 回目は正しいパスワードでも 429 LOCKED + Retry-After', async () => {
    loginGuard.clear();
    const c = makeClient(app.baseUrl);
    for (let i = 0; i < 5; i++) {
      const r = await c.post('/api/auth/login', { login_id: 'ito', password: 'bad' + i });
      assert.equal(r.status, 401, `試行 ${i + 1}`);
    }
    const locked = await c.post('/api/auth/login', { login_id: 'ITO ', password: 'pass1234' });
    assert.equal(locked.status, 429);
    assert.equal(locked.json.error.code, 'LOCKED');
    assert.ok(Number(locked.headers.get('retry-after')) > 0 && Number(locked.headers.get('retry-after')) <= 300);
    assert.equal(locked.json.error.details.retry_after_sec, Number(locked.headers.get('retry-after')));
    assert.equal(locked.setCookies.length, 0);
    const failCount = app.db.get("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'LOGIN_FAIL' AND json_extract(detail_json, '$.login_id') = 'ito'").n;
    assert.equal(failCount, 5);
    const lockCount = app.db.get("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'LOGIN_LOCKED'").n;
    assert.equal(lockCount, 1);
    // ガード解除（サーバ再起動相当）後はログインできる
    loginGuard.clear();
    const ok = await c.post('/api/auth/login', { login_id: 'ito', password: 'pass1234' });
    assert.equal(ok.status, 200);
  });

  test('GET /api/auth/me: ロール・部門長・委任情報', async () => {
    const c = makeClient(app.baseUrl);
    await c.login('takahashi');
    const r = await c.get('/api/auth/me');
    assert.equal(r.status, 200);
    const u = r.json.user;
    assert.equal(u.login_id, 'takahashi');
    assert.deepEqual(u.roles, ['ACCOUNTING']);
    const adm = app.db.get('SELECT id FROM departments WHERE code = ?', 'ADM').id;
    assert.deepEqual(u.is_manager_of, [adm]);
    assert.equal(u.is_manager, true);
    assert.equal(u.department_id, adm);
    assert.equal(u.department_name, '管理部');
    assert.equal(u.delegate_user_id, null);
    assert.equal(u.delegate_user_name, null);
    assert.equal('email' in u, true);
  });

  test('未ログインの /me と /masters は 401', async () => {
    const c = makeClient(app.baseUrl);
    assert.equal((await c.get('/api/auth/me')).status, 401);
    const r = await c.get('/api/masters');
    assert.equal(r.status, 401);
    assert.equal(r.json.error.code, 'UNAUTHORIZED');
  });

  test('logout 後は Cookie が破棄され 401', async () => {
    const c = makeClient(app.baseUrl);
    await c.login('yamada');
    const r = await c.post('/api/auth/logout');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true });
    assert.match(r.setCookies[0], /^ewf_session=; .*Max-Age=0/);
    assert.equal(c.cookies.has('ewf_session'), false);
    assert.equal((await c.get('/api/auth/me')).status, 401);
    assert.ok(app.db.get("SELECT id FROM audit_logs WHERE action = 'LOGOUT' ORDER BY id DESC"));
  });

  test('ログイン成功時は受信 Cookie のセッションを破棄して新規発行する（固定化対策）', async () => {
    const c = makeClient(app.baseUrl);
    const r1 = await c.login('yamada');
    const t1 = r1.setCookies[0].split(';')[0].split('=')[1];
    const r2 = await c.login('sato');
    const t2 = r2.setCookies[0].split(';')[0].split('=')[1];
    assert.notEqual(t1, t2);
    const { createHash } = await import('node:crypto');
    const id1 = createHash('sha256').update(t1).digest('hex');
    assert.equal(app.db.get('SELECT COUNT(*) AS n FROM sessions WHERE id = ?', id1).n, 0);
    const me = await c.get('/api/auth/me');
    assert.equal(me.json.user.login_id, 'sato');
  });

  test('無効化されたユーザーはログインできず、既存セッションも無効になる', async () => {
    const c = makeClient(app.baseUrl);
    await c.login('senmu');
    assert.equal((await c.get('/api/auth/me')).status, 200);
    app.db.run('UPDATE users SET is_active = 0 WHERE login_id = ?', 'senmu');
    try {
      assert.equal((await c.get('/api/auth/me')).status, 401);
      const c2 = makeClient(app.baseUrl);
      const r = await c2.post('/api/auth/login', { login_id: 'senmu', password: 'pass1234' });
      assert.equal(r.status, 401);
    } finally {
      app.db.run('UPDATE users SET is_active = 1 WHERE login_id = ?', 'senmu');
      loginGuard.clear();
    }
  });

  test('X-Requested-With 欠落は 400', async () => {
    const res = await fetch(app.baseUrl + '/api/auth/config');
    assert.equal(res.status, 400);
    const j = await res.json();
    assert.equal(j.error.code, 'VALIDATION');
    assert.match(j.error.message, /X-Requested-With/);
  });

  test('Sec-Fetch-Site: cross-site / same-site は 403、same-origin / none は許可', async () => {
    const c = makeClient(app.baseUrl);
    assert.equal((await c.get('/api/auth/config', { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    assert.equal((await c.get('/api/auth/config', { 'Sec-Fetch-Site': 'same-site' })).status, 403);
    assert.equal((await c.get('/api/auth/config', { 'Sec-Fetch-Site': 'same-origin' })).status, 200);
    assert.equal((await c.get('/api/auth/config', { 'Sec-Fetch-Site': 'none' })).status, 200);
  });

  test('Host 不正は 400 BAD_HOST（API は JSON、静的は text）', async () => {
    const r = await rawRequest({ port: app.port, path: '/api/auth/config', headers: { Host: 'evil.example.com', 'X-Requested-With': 'fetch' } });
    assert.equal(r.status, 400);
    assert.equal(r.json.error.code, 'BAD_HOST');
    const s = await rawRequest({ port: app.port, path: '/', headers: { Host: 'evil.example.com:8787' } });
    assert.equal(s.status, 400);
    const ok = await rawRequest({ port: app.port, path: '/api/auth/config', headers: { Host: `localhost:${app.port}`, 'X-Requested-With': 'fetch' } });
    assert.equal(ok.status, 200);
    const ok6 = await rawRequest({ port: app.port, path: '/api/auth/config', headers: { Host: `[::1]:${app.port}`, 'X-Requested-With': 'fetch' } });
    assert.equal(ok6.status, 200);
  });

  test('未知の API は 404 NOT_FOUND（JSON）', async () => {
    const c = makeClient(app.baseUrl);
    const r = await c.get('/api/no-such-thing');
    assert.equal(r.status, 404);
    assert.equal(r.json.error.code, 'NOT_FOUND');
  });

  test('ボディ検査: Content-Type 違反 415 / JSON 構文エラー 400 / 1 MiB 超 413', async () => {
    const c = makeClient(app.baseUrl);
    const r415 = await c.post('/api/auth/login', 'login_id=yamada', { 'Content-Type': 'text/plain' });
    assert.equal(r415.status, 415);
    const r400 = await c.post('/api/auth/login', '{"login_id": ', { 'Content-Type': 'application/json' });
    assert.equal(r400.status, 400);
    assert.equal(r400.json.error.code, 'VALIDATION');
    const big = JSON.stringify({ login_id: 'yamada', password: 'x'.repeat(1024 * 1024 + 10) });
    const r413 = await c.post('/api/auth/login', big, { 'Content-Type': 'application/json' });
    assert.equal(r413.status, 413);
  });

  test('GET /api/masters: 有効マスタ一括の形', async () => {
    const c = makeClient(app.baseUrl);
    await c.login('yamada');
    const r = await c.get('/api/masters');
    assert.equal(r.status, 200);
    const m = r.json;
    assert.deepEqual(Object.keys(m).sort(), ['accounts', 'categories', 'departments', 'payment_methods', 'roles', 'settings', 'tax_codes', 'users']);
    assert.equal(m.categories.length, 8);
    assert.equal(m.payment_methods.length, 3);
    assert.equal(m.tax_codes.length, 6);
    assert.equal(m.departments.length, 4);
    assert.equal(m.users.length, 9);
    assert.equal(m.accounts.length, 14);
    assert.equal(m.roles.length, 3);
    assert.deepEqual(Object.keys(m.users[0]).sort(), ['department_id', 'id', 'login_id', 'name']);
    const sales = m.departments.find((d) => d.code === 'SALES');
    assert.equal(sales.manager_name, '佐藤 一郎');
    assert.equal(sales.parent_id, m.departments.find((d) => d.code === 'EXEC').id);
    assert.deepEqual(m.settings, { company_name: 'サンプル株式会社', tax_rounding: 'FLOOR', fiscal_year_start_month: 4, small_amount_special: 0, show_demo_hint: 1 });
    const t = m.tax_codes.find((x) => x.code === 'T10N50');
    assert.equal(t.deductible_rate, 50);
    assert.equal(t.valid_from, '2026-10-01');
    assert.equal(m.categories.find((x) => x.code === 'ENT').account_code, '6130');
    // 無効化したマスタは含まれない
    app.db.run('UPDATE expense_categories SET is_active = 0 WHERE code = ?', 'MISC');
    try {
      assert.equal((await c.get('/api/masters')).json.categories.length, 7);
    } finally {
      app.db.run('UPDATE expense_categories SET is_active = 1 WHERE code = ?', 'MISC');
    }
  });

  test('シード: ルート 4 本とテンプレート 4 本は既定値がすべて明示されている', () => {
    const routes = app.db.all('SELECT code, priority, is_default, steps_json, condition_json FROM approval_routes ORDER BY priority');
    assert.deepEqual(routes.map((r) => r.code), ['R_HIGH', 'R_DEV', 'R_ENT', 'R_STD']);
    assert.equal(routes.find((r) => r.code === 'R_STD').is_default, 1);
    const stepKeys = ['approver_ref', 'approver_type', 'min_amount', 'mode', 'name', 'on_empty', 'self_action', 'seq', 'skip_if_same_approver'];
    for (const r of routes) {
      const steps = JSON.parse(r.steps_json);
      assert.ok(steps.length >= 2);
      for (const s of steps) assert.deepEqual(Object.keys(s).sort(), stepKeys, `${r.code} step ${s.seq}`);
      assert.deepEqual(Object.keys(JSON.parse(r.condition_json)).sort(),
        ['applicant_role_codes', 'applicant_user_ids', 'category_ids', 'department_ids', 'max_amount', 'min_amount', 'payment_method_ids']);
    }
    const high = JSON.parse(routes[0].steps_json);
    assert.equal(high[1].mode, 'ALL');
    assert.equal(high[0].self_action, 'ESCALATE');
    assert.equal(high[0].on_empty, 'SKIP');
    assert.equal(high[2].skip_if_same_approver, 1);
    const tmpls = app.db.all('SELECT code, event, is_default, lines_json FROM journal_templates ORDER BY id');
    assert.deepEqual(tmpls.map((t) => t.code), ['J_STD', 'J_INC', 'J_LINE', 'J_PAY']);
    assert.equal(tmpls.find((t) => t.code === 'J_STD').is_default, 1);
    assert.equal(tmpls.find((t) => t.code === 'J_PAY').is_default, 1);
    const lineKeys = ['account_code', 'account_source', 'amount_source', 'department_id', 'department_source', 'description_template',
      'filter', 'group_by', 'partner_source', 'seq', 'side', 'tax_code', 'tax_code_source'];
    for (const t of tmpls) {
      for (const l of JSON.parse(t.lines_json)) assert.deepEqual(Object.keys(l).sort(), lineKeys, `${t.code} line ${l.seq}`);
    }
    const pay = JSON.parse(tmpls[3].lines_json);
    assert.deepEqual(pay[0].filter.settlement_types, ['REIMBURSE']);
    assert.equal(pay[1].account_code, '1120');
    assert.equal(pay[0].partner_source, 'APPLICANT');
    assert.equal(app.db.get('PRAGMA user_version').user_version, 2, 'v2 = approval_task_candidates.delegate_user_id');
    assert.ok(app.db.all('PRAGMA table_info(approval_task_candidates)').some((c) => c.name === 'delegate_user_id'));
    assert.equal(app.db.get('PRAGMA foreign_keys').foreign_keys, 1);
  });

  test('パスワード変更: 誤り 422 WRONG_PASSWORD / ポリシー違反 422 / 成功で他セッション失効', async () => {
    loginGuard.clear();
    const c = makeClient(app.baseUrl);
    const other = makeClient(app.baseUrl);
    await c.login('suzuki');
    await other.login('suzuki');

    let r = await c.put('/api/auth/password', { current_password: 'nope', new_password: 'newpass999' });
    assert.equal(r.status, 422);
    assert.equal(r.json.error.code, 'WRONG_PASSWORD');

    r = await c.put('/api/auth/password', { current_password: 'pass1234', new_password: 'short1' });
    assert.equal(r.status, 422);
    assert.equal(r.json.error.code, 'VALIDATION');
    assert.equal(r.json.error.details[0].field, 'new_password');

    r = await c.put('/api/auth/password', { current_password: 'pass1234', new_password: 'onlyletters' });
    assert.equal(r.status, 422);

    r = await c.put('/api/auth/password', { current_password: 'pass1234', new_password: ' spaced12 ' });
    assert.equal(r.status, 422);

    r = await c.put('/api/auth/password', { current_password: 'pass1234' });
    assert.equal(r.status, 422);
    assert.equal(r.json.error.details[0].field, 'new_password');

    r = await c.put('/api/auth/password', { current_password: 'pass1234', new_password: 'newpass999' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true });
    assert.equal((await c.get('/api/auth/me')).status, 200, '自分のセッションは残る');
    assert.equal((await other.get('/api/auth/me')).status, 401, '他セッションは失効');
    assert.ok(app.db.get("SELECT id FROM audit_logs WHERE action = 'PASSWORD_CHANGE'"));

    const c3 = makeClient(app.baseUrl);
    assert.equal((await c3.post('/api/auth/login', { login_id: 'suzuki', password: 'pass1234' })).status, 401);
    assert.equal((await c3.post('/api/auth/login', { login_id: 'suzuki', password: 'newpass999' })).status, 200);
    loginGuard.clear();
  });

  test('passwordPolicy（単体）', () => {
    assert.equal(passwordPolicy('pass1234', 'yamada'), null);
    assert.match(passwordPolicy('short1', 'x'), /8〜128/);
    assert.match(passwordPolicy('a'.repeat(129) + '1', 'x'), /8〜128/);
    assert.match(passwordPolicy('onlyletters', 'x'), /英字と数字/);
    assert.match(passwordPolicy('12345678', 'x'), /英字と数字/);
    assert.match(passwordPolicy(' pass1234', 'x'), /空白/);
    assert.match(passwordPolicy('Yamada2026', 'yamada2026'), /ログインID/);
    assert.match(passwordPolicy(12345678, 'x'), /文字列/);
  });

  test('役割制限ルート: 権限なしは 403 + 監査 ACCESS_DENIED、権限ありは 200', async () => {
    app.router.add('GET', '/api/_test/admin-only', { auth: 'ADMIN' }, async () => ({ ok: true }));
    app.router.add('GET', '/api/_test/acc-or-admin', { auth: ['ADMIN', 'ACCOUNTING'] }, async (ctx) => ({ who: ctx.user.login_id }));
    const c = makeClient(app.baseUrl);
    assert.equal((await c.get('/api/_test/admin-only')).status, 401);
    await c.login('yamada');
    const denied = await c.get('/api/_test/admin-only');
    assert.equal(denied.status, 403);
    assert.equal(denied.json.error.code, 'FORBIDDEN');
    const a = app.db.get("SELECT * FROM audit_logs WHERE action = 'ACCESS_DENIED' ORDER BY id DESC");
    assert.ok(a);
    assert.equal(a.target_id, 'GET /api/_test/admin-only');
    assert.deepEqual(JSON.parse(a.detail_json), { required: ['ADMIN'] });
    assert.equal(a.user_id, (await c.get('/api/auth/me')).json.user.id);
    assert.equal((await c.get('/api/_test/acc-or-admin')).status, 403);
    const acc = makeClient(app.baseUrl);
    await acc.login('takahashi');
    assert.equal((await acc.get('/api/_test/admin-only')).status, 403);
    assert.deepEqual((await acc.get('/api/_test/acc-or-admin')).json, { who: 'takahashi' });
    const adm = makeClient(app.baseUrl);
    await adm.login('admin', 'admin1234');
    assert.deepEqual((await adm.get('/api/_test/admin-only')).json, { ok: true });
  });

  test('ハンドラ戻り値: HttpResponse / {status,json} / Buffer body / undefined→204', async () => {
    const { HttpResponse, HttpError } = await import('../src/util.js');
    app.router.add('GET', '/api/_test/created', { auth: 'public' }, async () => ({ status: 201, json: { id: 1 } }));
    app.router.add('GET', '/api/_test/csv', { auth: 'public' }, async () => new HttpResponse(200, Buffer.from('﻿a,b\r\n', 'utf8'), { 'Content-Type': 'text/csv; charset=utf-8' }));
    app.router.add('GET', '/api/_test/empty', { auth: 'public' }, async () => undefined);
    app.router.add('GET', '/api/_test/status-field', { auth: 'public' }, async () => ({ status: 'DRAFT', id: 9 }));
    app.router.add('GET', '/api/_test/boom', { auth: 'public' }, async () => { throw new Error('boom'); });
    app.router.add('GET', '/api/_test/conflict', { auth: 'public' }, async () => { throw new HttpError(409, 'STALE_VERSION', '古い', [{ field: 'version', message: 'x' }]); });
    app.router.add('GET', '/api/_test/items/:id', { auth: 'public' }, async (ctx) => ({ params: ctx.params, query: ctx.query }));
    const c = makeClient(app.baseUrl);
    let r = await c.get('/api/_test/created');
    assert.equal(r.status, 201); assert.deepEqual(r.json, { id: 1 });
    // fetch の text() は UTF-8 BOM を除去するため、バイト長（BOM 3 byte + 5 byte）で BOM の存在を確認する
    const csvRes = await fetch(app.baseUrl + '/api/_test/csv', { headers: { 'X-Requested-With': 'fetch' } });
    const csvBytes = Buffer.from(await csvRes.arrayBuffer());
    assert.equal(csvRes.status, 200); assert.match(csvRes.headers.get('content-type'), /text\/csv/);
    assert.equal(csvRes.headers.get('cache-control'), 'no-store');
    assert.deepEqual([...csvBytes.subarray(0, 3)], [0xEF, 0xBB, 0xBF]);
    assert.equal(csvBytes.subarray(3).toString('utf8'), 'a,b\r\n');
    assert.equal(Number(csvRes.headers.get('content-length')), 8);
    r = await c.get('/api/_test/empty');
    assert.equal(r.status, 204);
    r = await c.get('/api/_test/status-field');
    assert.equal(r.status, 200); assert.deepEqual(r.json, { status: 'DRAFT', id: 9 });
    const origError = console.error; console.error = () => {};
    try { r = await c.get('/api/_test/boom'); } finally { console.error = origError; }
    assert.equal(r.status, 500); assert.equal(r.json.error.code, 'INTERNAL');
    r = await c.get('/api/_test/conflict');
    assert.equal(r.status, 409); assert.deepEqual(r.json.error, { code: 'STALE_VERSION', message: '古い', details: [{ field: 'version', message: 'x' }] });
    r = await c.get('/api/_test/items/42?limit=10&q=%E3%81%82');
    assert.deepEqual(r.json, { params: { id: '42' }, query: { limit: '10', q: 'あ' } });
  });

  test('静的配信: 存在ファイル 200 / 未知拡張子・ドットファイル・publicDir 外は 404 / セキュリティヘッダ', async () => {
    const ok = await fetch(app.baseUrl + '/js/shared/validators.mjs');
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal(ok.headers.get('cache-control'), 'no-cache');
    assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(ok.headers.get('x-frame-options'), 'DENY');
    assert.equal(ok.headers.get('referrer-policy'), 'no-referrer');
    assert.match(ok.headers.get('content-security-policy'), /default-src 'self'/);
    await ok.text();
    assert.equal((await rawRequest({ port: app.port, path: '/../server.js', headers: { Host: 'localhost' } })).status, 404);
    assert.equal((await rawRequest({ port: app.port, path: '/js/shared/..%2f..%2f..%2fserver.js', headers: { Host: 'localhost' } })).status, 404);
    assert.equal((await rawRequest({ port: app.port, path: '/.hidden', headers: { Host: 'localhost' } })).status, 404);
    assert.equal((await rawRequest({ port: app.port, path: '/js/shared', headers: { Host: 'localhost' } })).status, 404);
    assert.equal((await rawRequest({ port: app.port, path: '/config.json', headers: { Host: 'localhost' } })).status, 404);
    const api = await rawRequest({ port: app.port, path: '/api/auth/config', headers: { Host: 'localhost', 'X-Requested-With': 'fetch' } });
    assert.equal(api.headers['x-frame-options'], 'DENY');
    assert.equal(api.headers['cache-control'], 'no-store');
  });
});

describe('auth API（demoMode=false）', () => {
  let app;
  before(async () => { app = await startTestServer({ demoMode: false }); });
  after(async () => { loginGuard.clear(); await app.close(); });

  test('admin のみ作成され、初期パスワードでログインでき must_change_password=1', async () => {
    assert.equal(app.init.seeded, true);
    assert.match(app.init.adminPassword, /^[A-Za-z0-9]{12}$/);
    assert.equal(app.db.get('SELECT COUNT(*) AS n FROM users').n, 1);
    assert.equal(app.db.get('SELECT COUNT(*) AS n FROM departments').n, 0);
    assert.equal(app.db.get('SELECT COUNT(*) AS n FROM approval_routes').n, 1);
    assert.equal(app.db.get('SELECT COUNT(*) AS n FROM journal_templates').n, 4);
    const c = makeClient(app.baseUrl);
    const cfg = await c.get('/api/auth/config');
    assert.equal(cfg.json.demo_mode, 0);
    assert.equal(cfg.json.show_demo_hint, 0);
    assert.deepEqual(cfg.json.demo_accounts, [], 'demoMode=false でも demo_accounts キーは空配列で常に付く（SPEC 8 章）');
    const r = await c.post('/api/auth/login', { login_id: 'admin', password: app.init.adminPassword });
    assert.equal(r.status, 200);
    assert.equal(r.json.user.must_change_password, 1);
    assert.deepEqual(r.json.user.roles, ['ADMIN']);
    const ch = await c.put('/api/auth/password', { current_password: app.init.adminPassword, new_password: 'Admin2026ok' });
    assert.equal(ch.status, 200);
    assert.equal((await c.get('/api/auth/me')).json.user.must_change_password, 0);
  });
});
