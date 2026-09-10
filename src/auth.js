/**
 * src/auth.js — 認証基盤
 *
 * 役割:
 *   - パスワードハッシュ（scrypt N=16384, r=8, p=1, 64 byte + 16 byte salt。SPEC 11.2）
 *   - パスワードポリシー（8〜128 文字・英字と数字を各 1 文字以上・login_id と同一不可・前後空白不可）
 *   - ログインガード（loginGuard Map: 5 分窓で 5 回失敗 → 5 分ロック。窓外エントリはログイン処理時に掃除。SPEC 11.4）
 *   - セッション（token は base64url 32 byte、DB には sha256 hex のみ保存。SPEC 11.3）
 *   - Cookie の parse / serialize
 *   - 認可ヘルパ（hasRole）と ctx.user の組み立て（buildUserContext）
 */

import crypto from 'node:crypto';
import { bind, nowIso } from './util.js';

/* ------------------------------------------------------------------ */
/* パスワード                                                          */
/* ------------------------------------------------------------------ */

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 64;
const SCRYPT_OPTS = { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: 128 * SCRYPT_N * SCRYPT_R * 2 };

/** 存在しないユーザーへのログイン試行でも scrypt を実行し所要時間を揃えるためのダミー */
const DUMMY_SALT = 'a3f1c5e7d9b2a4c6e8f0a1b3c5d7e9f1';
const DUMMY_HASH = '0'.repeat(KEY_LEN * 2);

/**
 * scrypt を Promise 化して呼ぶ。
 * @param {string} password
 * @param {Buffer} salt
 * @returns {Promise<Buffer>}
 */
function scryptAsync(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, KEY_LEN, SCRYPT_OPTS, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

/**
 * パスワードをハッシュ化する（非同期）。
 * @param {string} password
 * @returns {Promise<{salt: string, hash: string}>} hex 文字列
 */
export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scryptAsync(password, salt);
  return { salt: salt.toString('hex'), hash: key.toString('hex') };
}

/**
 * パスワードをハッシュ化する（同期版。シード投入専用）。
 * @param {string} password
 * @returns {{salt: string, hash: string}}
 */
export function hashPasswordSync(password) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(password, salt, KEY_LEN, SCRYPT_OPTS);
  return { salt: salt.toString('hex'), hash: key.toString('hex') };
}

/**
 * パスワードを検証する（timingSafeEqual）。
 * @param {string} password
 * @param {string} saltHex
 * @param {string} hashHex
 * @returns {Promise<boolean>}
 */
export async function verifyPassword(password, saltHex, hashHex) {
  const key = await scryptAsync(String(password ?? ''), Buffer.from(saltHex, 'hex'));
  const stored = Buffer.from(hashHex, 'hex');
  if (stored.length !== key.length) return false;
  return crypto.timingSafeEqual(key, stored);
}

/**
 * ユーザーが存在しない／無効な場合に所要時間を揃えるためのダミー検証。常に false。
 * @param {string} password
 * @returns {Promise<boolean>}
 */
export async function verifyDummyPassword(password) {
  await verifyPassword(password, DUMMY_SALT, DUMMY_HASH);
  return false;
}

/**
 * パスワードポリシー検査。違反があればメッセージ、なければ null。
 * @param {*} pw
 * @param {string} [loginId]
 * @returns {string|null}
 */
export function passwordPolicy(pw, loginId = '') {
  if (typeof pw !== 'string') return 'パスワードは文字列で指定してください';
  if (pw !== pw.trim()) return 'パスワードの前後に空白は使えません';
  if (pw.length < 8 || pw.length > 128) return 'パスワードは 8〜128 文字で指定してください';
  if (!/[A-Za-z]/.test(pw) || !/[0-9]/.test(pw)) return 'パスワードは英字と数字を各 1 文字以上含めてください';
  if (loginId && pw.toLowerCase() === String(loginId).trim().toLowerCase()) return 'パスワードにログインIDと同じ文字列は使えません';
  return null;
}

/**
 * ランダムな初期パスワード（英数字 12 文字。英字と数字を必ず含む）を生成する。
 * @param {number} [len]
 * @returns {string}
 */
export function generatePassword(len = 12) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  for (;;) {
    let s = '';
    const buf = crypto.randomBytes(len);
    for (let i = 0; i < len; i++) s += chars[buf[i] % chars.length];
    if (/[A-Za-z]/.test(s) && /[0-9]/.test(s)) return s;
  }
}

/* ------------------------------------------------------------------ */
/* ログインガード（SPEC 11.4）                                          */
/* ------------------------------------------------------------------ */

const FAIL_WINDOW_MS = 5 * 60 * 1000;
const LOCK_MS = 5 * 60 * 1000;
const MAX_FAILS = 5;

/** key = login_id.trim().toLowerCase() → { fails, firstAt, lockedUntil }（プロセス内。再起動で解除） */
export const loginGuard = new Map();

/**
 * ガードのキーを正規化する。
 * @param {*} loginId
 * @returns {string}
 */
export function guardKey(loginId) {
  return String(loginId ?? '').trim().toLowerCase();
}

/**
 * ロック中なら残り秒数（1 以上）、そうでなければ 0 を返す。
 * @param {string} key
 * @param {number} [nowMs]
 * @returns {number}
 */
export function lockRemainingSec(key, nowMs = Date.now()) {
  const g = loginGuard.get(key);
  if (!g || !g.lockedUntil) return 0;
  if (g.lockedUntil <= nowMs) { loginGuard.delete(key); return 0; }
  return Math.max(1, Math.ceil((g.lockedUntil - nowMs) / 1000));
}

/**
 * 失敗を記録する。5 分窓で 5 回到達したらロックする。
 * @param {string} key
 * @param {number} [nowMs]
 * @returns {{fails: number, locked: boolean}}
 */
export function recordLoginFailure(key, nowMs = Date.now()) {
  let g = loginGuard.get(key);
  if (!g || nowMs - g.firstAt > FAIL_WINDOW_MS) g = { fails: 0, firstAt: nowMs, lockedUntil: 0 };
  g.fails += 1;
  if (g.fails >= MAX_FAILS) g.lockedUntil = nowMs + LOCK_MS;
  loginGuard.set(key, g);
  return { fails: g.fails, locked: g.lockedUntil > nowMs };
}

/**
 * 成功時に失敗記録を消す。
 * @param {string} key
 */
export function clearLoginFailures(key) {
  loginGuard.delete(key);
}

/**
 * 窓外（最初の失敗から 5 分超）かつロック満了のエントリを掃除する（Map の無制限増加防止。SPEC 11.4）。
 * ログイン処理の冒頭で cleanupSessions と同じタイミングで呼ぶ。
 * @param {number} [nowMs]
 * @returns {number} 削除件数
 */
export function sweepLoginGuard(nowMs = Date.now()) {
  let removed = 0;
  for (const [key, g] of loginGuard) {
    if (nowMs - g.firstAt > FAIL_WINDOW_MS && g.lockedUntil <= nowMs) { loginGuard.delete(key); removed += 1; }
  }
  return removed;
}

/* ------------------------------------------------------------------ */
/* セッション（SPEC 11.3）                                              */
/* ------------------------------------------------------------------ */

export const SESSION_COOKIE = 'ewf_session';
const LAST_SEEN_UPDATE_MS = 60 * 1000;

/**
 * トークンからセッション ID（sha256 hex）を求める。
 * @param {string} token
 * @returns {string}
 */
export function sessionIdOf(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

/**
 * 期限切れセッションを削除する。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} [now]
 * @returns {number} 削除件数
 */
export function cleanupSessions(db, now = nowIso()) {
  return Number(db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now).changes);
}

/**
 * 新しいセッションを発行する。平文トークンは戻り値のみ（DB には sha256 のみ保存）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} userId
 * @param {{userAgent?: string|null, sessionHours?: number, now?: Date}} [opts]
 * @returns {{token: string, sessionId: string, expiresAt: string}}
 */
export function createSession(db, userId, opts = {}) {
  const { userAgent = null, sessionHours = 12, now = new Date() } = opts;
  const token = crypto.randomBytes(32).toString('base64url');
  const sessionId = sessionIdOf(token);
  const createdAt = nowIso(now);
  const expiresAt = nowIso(new Date(now.getTime() + sessionHours * 3600 * 1000));
  db.prepare(
    'INSERT INTO sessions(id, user_id, created_at, expires_at, last_seen_at, user_agent) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(...bind([sessionId, userId, createdAt, expiresAt, createdAt, userAgent ? String(userAgent).slice(0, 500) : null]));
  return { token, sessionId, expiresAt };
}

/**
 * トークンに対応するセッションを削除する（存在しなくてもエラーにしない）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string|null} token
 * @returns {number}
 */
export function deleteSession(db, token) {
  if (!token) return 0;
  return Number(db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionIdOf(token)).changes);
}

/**
 * セッション ID（sha256）を指定して削除する。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string|null} sessionId
 * @returns {number}
 */
export function deleteSessionById(db, sessionId) {
  if (!sessionId) return 0;
  return Number(db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId).changes);
}

/**
 * ユーザーの全セッションを削除する（exceptSessionId を残すことも可）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} userId
 * @param {string|null} [exceptSessionId]
 * @returns {number}
 */
export function deleteUserSessions(db, userId, exceptSessionId = null) {
  if (exceptSessionId) {
    return Number(db.prepare('DELETE FROM sessions WHERE user_id = ? AND id <> ?').run(...bind([userId, exceptSessionId])).changes);
  }
  return Number(db.prepare('DELETE FROM sessions WHERE user_id = ?').run(bind(userId)).changes);
}

/**
 * ユーザー行から ctx.user の形を組み立てる。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} row users テーブルの行
 * @returns {{id:number, login_id:string, name:string, email:string|null, department_id:number|null,
 *   department_name:string|null, roles:string[], is_manager_of:number[], must_change_password:number,
 *   delegate_user_id:number|null, delegate_from:string|null, delegate_to:string|null}}
 */
export function buildUserContext(db, row) {
  const uid = bind(row.id);
  const roles = db.prepare('SELECT role_code FROM user_roles WHERE user_id = ? ORDER BY role_code').all(uid).map((r) => r.role_code);
  const managerOf = db.prepare('SELECT id FROM departments WHERE manager_user_id = ? AND is_active = 1 ORDER BY id').all(uid).map((r) => Number(r.id));
  const dept = row.department_id == null ? null : db.prepare('SELECT name FROM departments WHERE id = ?').get(bind(row.department_id));
  return {
    id: Number(row.id),
    login_id: row.login_id,
    name: row.name,
    email: row.email ?? null,
    department_id: row.department_id == null ? null : Number(row.department_id),
    department_name: dept?.name ?? null,
    roles,
    is_manager_of: managerOf,
    must_change_password: Number(row.must_change_password ?? 0),
    delegate_user_id: row.delegate_user_id == null ? null : Number(row.delegate_user_id),
    delegate_from: row.delegate_from ?? null,
    delegate_to: row.delegate_to ?? null,
  };
}

/**
 * ユーザー ID から ctx.user を読み直す（有効ユーザーのみ。無効なら null）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {number} userId
 * @returns {ReturnType<typeof buildUserContext>|null}
 */
export function loadUser(db, userId) {
  const row = db.prepare('SELECT * FROM users WHERE id = ? AND is_active = 1').get(bind(userId));
  return row ? buildUserContext(db, row) : null;
}

/**
 * セッションを検証し、有効なら { sessionId, user } を返す。無効・期限切れ・無効ユーザーは null。
 * last_seen_at は前回更新から 60 秒以上経過した場合のみ更新する。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string|null} token
 * @param {Date} [now]
 * @returns {{sessionId: string, user: ReturnType<typeof buildUserContext>}|null}
 */
export function verifySession(db, token, now = new Date()) {
  if (!token || typeof token !== 'string' || token.length > 200) return null;
  const sessionId = sessionIdOf(token);
  const nowStr = nowIso(now);
  const row = db.prepare(
    `SELECT s.id AS session_id, s.last_seen_at, u.*
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.id = ? AND s.expires_at > ? AND u.is_active = 1`,
  ).get(sessionId, nowStr);
  if (!row) return null;
  const lastSeen = Date.parse(row.last_seen_at);
  if (!Number.isFinite(lastSeen) || now.getTime() - lastSeen >= LAST_SEEN_UPDATE_MS) {
    db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(nowStr, sessionId);
  }
  return { sessionId, user: buildUserContext(db, row) };
}

/* ------------------------------------------------------------------ */
/* Cookie                                                              */
/* ------------------------------------------------------------------ */

/**
 * Cookie ヘッダを { name: value } に分解する。
 * @param {string|undefined} header
 * @returns {Object<string,string>}
 */
export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const name = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (!name) continue;
    try { out[name] = decodeURIComponent(value); } catch { out[name] = value; }
  }
  return out;
}

/**
 * セッション Cookie の Set-Cookie 値を生成する。
 * @param {string} token
 * @param {{sessionHours?: number, secure?: boolean}} [opts]
 * @returns {string}
 */
export function serializeSessionCookie(token, opts = {}) {
  const { sessionHours = 12, secure = false } = opts;
  let s = `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${sessionHours * 3600}`;
  if (secure) s += '; Secure';
  return s;
}

/**
 * セッション Cookie を破棄する Set-Cookie 値。
 * @param {{secure?: boolean}} [opts]
 * @returns {string}
 */
export function clearSessionCookie(opts = {}) {
  let s = `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
  if (opts.secure) s += '; Secure';
  return s;
}

/* ------------------------------------------------------------------ */
/* 認可                                                                */
/* ------------------------------------------------------------------ */

/**
 * ユーザーがロールを持つか。
 * @param {{roles?: string[]}|null} user
 * @param {string} role
 * @returns {boolean}
 */
export function hasRole(user, role) {
  return !!user && Array.isArray(user.roles) && user.roles.includes(role);
}

/**
 * ユーザーがいずれかのロールを持つか。
 * @param {{roles?: string[]}|null} user
 * @param {string[]} roles
 * @returns {boolean}
 */
export function hasAnyRole(user, roles) {
  return roles.some((r) => hasRole(user, r));
}
