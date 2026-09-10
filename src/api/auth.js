/**
 * src/api/auth.js — 認証 API
 *
 *   POST /api/auth/login     公開   {login_id, password} → ユーザー情報 + Set-Cookie（SPEC 11.3 / 11.4）
 *   POST /api/auth/logout    ログイン セッション破棄
 *   GET  /api/auth/me        ログイン 自分の情報
 *   PUT  /api/auth/password  ログイン {current_password, new_password}
 *   GET  /api/auth/config    公開   { company_name, show_demo_hint, demo_mode, demo_accounts }（demo_accounts は常に配列。非表示時は []）
 *
 * 規約: scrypt などの非同期処理は tx() の外で済ませ、DB 書込みは同期 tx() 内で行う。
 */

import {
  clearLoginFailures, clearSessionCookie, cleanupSessions, createSession, deleteSessionById,
  deleteUserSessions, guardKey, hashPassword, loadUser, lockRemainingSec, passwordPolicy, recordLoginFailure,
  serializeSessionCookie, sessionIdOf, sweepLoginGuard, verifyDummyPassword, verifyPassword,
} from '../auth.js';
import { DEMO_ACCOUNTS } from '../seed.js';
import { HttpError, audit, requireFields, validationError } from '../util.js';

const LOGIN_FAIL_MESSAGE = 'ログインIDまたはパスワードが違います';
/** login_id の上限（管理 API の login_id 上限と同値。ガード Map のキー長を抑える。SPEC 11.4） */
const MAX_LOGIN_ID_LEN = 50;

/**
 * ロック中なら 429 LOCKED を投げる。
 * @param {string} key
 */
function assertNotLocked(key) {
  const remain = lockRemainingSec(key);
  if (remain > 0) {
    throw new HttpError(429, 'LOCKED',
      `ログイン試行が上限に達しました。${Math.ceil(remain / 60)} 分後に再試行してください`,
      { retry_after_sec: remain }, { 'Retry-After': String(remain) });
  }
}

/**
 * ルータへ登録する。
 * @param {import('../router.js').Router} router
 */
export function register(router) {
  /* ---------- ログイン ---------- */
  router.add('POST', '/api/auth/login', { auth: 'public' }, async (ctx) => {
    const { db, tx, body, config } = ctx;
    requireFields(body, ['login_id', 'password'], { login_id: 'ログインID', password: 'パスワード' });
    const loginId = String(body.login_id).trim();
    const password = String(body.password);
    // 長さ超過はどのユーザーにも一致し得ないため、ユーザーの存在有無を漏らさずに 422 で弾ける（scrypt もガード記録も行わない）
    if (loginId.length > MAX_LOGIN_ID_LEN) throw validationError([{ field: 'login_id', message: `ログインIDは ${MAX_LOGIN_ID_LEN} 文字以内で指定してください` }]);
    const key = guardKey(loginId);
    const auditCtx = { db, user: null, ip: ctx.ip, now: ctx.now };

    // 掃除（期限切れセッション・窓外のログインガード）
    cleanupSessions(db, ctx.now);
    sweepLoginGuard();

    // (1) ロック中は scrypt を実行せず 429
    if (lockRemainingSec(key) > 0) {
      audit(auditCtx, 'LOGIN_LOCKED', 'users', null, { login_id: loginId });
      assertNotLocked(key);
    }

    // (2) ユーザー取得。存在しない／無効でもダミー scrypt で所要時間を揃える
    const row = db.prepare('SELECT * FROM users WHERE login_id = ?').get(loginId);
    let ok = false;
    if (row && Number(row.is_active) === 1) {
      ok = await verifyPassword(password, row.password_salt, row.password_hash);
    } else {
      ok = await verifyDummyPassword(password);
    }

    // (3) 失敗
    if (!ok) {
      const r = recordLoginFailure(key);
      audit(auditCtx, 'LOGIN_FAIL', 'users', row?.id ?? null, { login_id: loginId, fails: r.fails });
      throw new HttpError(401, 'UNAUTHORIZED', LOGIN_FAIL_MESSAGE);
    }

    // (4) 成功: ガード解除・固定化対策（受信 Cookie のセッションを削除）・新規発行
    clearLoginFailures(key);
    const userAgent = ctx.req.headers['user-agent'] ?? null;
    const { token, sessionId } = tx(() => {
      if (ctx.token) deleteSessionById(db, sessionIdOf(ctx.token));
      const s = createSession(db, Number(row.id), { userAgent, sessionHours: config.sessionHours });
      audit({ db, user: { id: Number(row.id) }, ip: ctx.ip, now: ctx.now }, 'LOGIN_OK', 'users', row.id, { session_id: s.sessionId.slice(0, 12) });
      return s;
    });
    ctx.res.setHeader('Set-Cookie', serializeSessionCookie(token, { sessionHours: config.sessionHours, secure: config.cookieSecure }));
    const user = loadUser(db, Number(row.id));
    return { user, session_id: sessionId.slice(0, 12) };
  });

  /* ---------- ログアウト ---------- */
  router.add('POST', '/api/auth/logout', { auth: 'user' }, async (ctx) => {
    const { db, tx, config } = ctx;
    tx(() => {
      deleteSessionById(db, ctx.sessionId);
      audit(ctx, 'LOGOUT', 'users', ctx.user.id, null);
    });
    ctx.res.setHeader('Set-Cookie', clearSessionCookie({ secure: config.cookieSecure }));
    return { ok: true };
  });

  /* ---------- 自分の情報 ---------- */
  router.add('GET', '/api/auth/me', { auth: 'user' }, async (ctx) => {
    const u = ctx.user;
    let delegateName = null;
    if (u.delegate_user_id) {
      delegateName = ctx.db.get('SELECT name FROM users WHERE id = ?', u.delegate_user_id)?.name ?? null;
    }
    return { user: { ...u, delegate_user_name: delegateName, is_manager: u.is_manager_of.length > 0 } };
  });

  /* ---------- パスワード変更 ---------- */
  router.add('PUT', '/api/auth/password', { auth: 'user' }, async (ctx) => {
    const { db, tx, body, user } = ctx;
    requireFields(body, ['current_password', 'new_password'], { current_password: '現在のパスワード', new_password: '新しいパスワード' });
    const key = guardKey(user.login_id);
    assertNotLocked(key);

    const row = db.get('SELECT * FROM users WHERE id = ?', user.id);
    const ok = await verifyPassword(String(body.current_password), row.password_salt, row.password_hash);
    if (!ok) {
      const r = recordLoginFailure(key);
      throw new HttpError(422, 'WRONG_PASSWORD', '現在のパスワードが違います', [{ field: 'current_password', message: '現在のパスワードが違います' }],
        r.locked ? { 'Retry-After': String(lockRemainingSec(key)) } : undefined);
    }
    const policyError = passwordPolicy(body.new_password, user.login_id);
    if (policyError) throw validationError([{ field: 'new_password', message: policyError }]);
    if (String(body.new_password) === String(body.current_password)) {
      throw validationError([{ field: 'new_password', message: '現在のパスワードと異なるものを指定してください' }]);
    }

    const { salt, hash } = await hashPassword(String(body.new_password));
    clearLoginFailures(key);
    tx(() => {
      db.run('UPDATE users SET password_hash = ?, password_salt = ?, must_change_password = 0, updated_at = ? WHERE id = ?',
        hash, salt, ctx.now, user.id);
      // 他セッションを全削除（現在のセッションは残す）
      deleteUserSessions(db, user.id, ctx.sessionId);
      audit(ctx, 'PASSWORD_CHANGE', 'users', user.id, null);
    });
    return { ok: true };
  });

  /* ---------- 公開設定（ログイン画面用） ---------- */
  router.add('GET', '/api/auth/config', { auth: 'public' }, async (ctx) => {
    const { db, config } = ctx;
    const get = (k) => db.prepare('SELECT value FROM app_settings WHERE key = ?').get(k)?.value ?? null;
    const showDemoHint = Number(get('show_demo_hint') ?? 0);
    // demo_accounts は常に配列（show_demo_hint=0 または demoMode=false のときは空配列。SPEC 8 章）
    return {
      company_name: get('company_name') ?? '',
      show_demo_hint: showDemoHint,
      demo_mode: config.demoMode ? 1 : 0,
      demo_accounts: showDemoHint === 1 && config.demoMode ? DEMO_ACCOUNTS.map((a) => ({ ...a })) : [],
    };
  });
}
