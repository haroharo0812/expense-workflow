/**
 * src/router.js — 小型 API ルータと共通ミドルウェア
 *
 * 役割:
 *   - add(method, pattern, opts, handler) でルート登録（pattern は '/api/...' のフルパス。':id' がパスパラメータ）
 *   - 共通処理（SPEC 11.5 / 8.1）:
 *       Host 検証（400 BAD_HOST）→ X-Requested-With: fetch 必須（400）→ Sec-Fetch-Site 検査（403）
 *       → ルート解決（404）→ セッション検証（ctx.user）→ 権限判定（401 / 403 + 監査 ACCESS_DENIED）
 *       → ボディ読取（POST/PUT/DELETE。ボディ無しは {}。オブジェクト以外の JSON は 400）→ ハンドラ → 応答
 *   - 応答: 戻り値オブジェクト → JSON 200。HttpResponse または { status:number, json } / { status:number, headers, body }
 *     で明示。body が Buffer / string ならそのまま送る（CSV 用）。undefined → 204
 *   - エラー: HttpError → { error: { code, message, details } }。想定外は 500 + console.error
 *   - 全 API 応答に Cache-Control: no-store。1 行アクセスログ
 *
 * ハンドラ署名: async (ctx) => result
 *   ctx = { req, res, params, query, body, user, ip, db, tx, now, sessionId, config, token }
 */

import { HttpError, HttpResponse, audit, nowIso, readJsonBody } from './util.js';
import { SESSION_COOKIE, hasAnyRole, parseCookies, verifySession } from './auth.js';

/**
 * Host ヘッダのホスト部（ポート除く）が許可リストに含まれるか。
 * @param {string|undefined} hostHeader
 * @param {string[]} allowedHosts
 * @returns {boolean}
 */
export function isHostAllowed(hostHeader, allowedHosts) {
  if (!hostHeader) return false;
  const h = String(hostHeader).trim().toLowerCase();
  let host;
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    if (end < 0) return false;
    host = h.slice(0, end + 1);            // "[::1]"
  } else {
    host = h.split(':')[0];
  }
  return allowedHosts.map((a) => String(a).toLowerCase()).includes(host);
}

/**
 * JSON を送信する。
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {*} payload
 * @param {Object<string,string>} [headers]
 */
export function sendJson(res, status, payload, headers = {}) {
  const body = Buffer.from(JSON.stringify(payload ?? null), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(body);
}

/**
 * HttpError をエラー応答に変換して送る。
 * @param {import('node:http').ServerResponse} res
 * @param {HttpError} err
 */
export function sendError(res, err) {
  sendJson(res, err.status, { error: { code: err.code, message: err.message, details: err.details ?? [] } }, err.headers ?? {});
}

/**
 * パスパターン '/api/reports/:id' をセグメント配列に変換する。
 * @param {string} pattern
 * @returns {string[]}
 */
function splitPath(pattern) {
  return pattern.replace(/\/+$/, '').split('/').filter((s, i) => !(i === 0 && s === ''));
}

export class Router {
  /**
   * @param {{db: any, tx: Function, config: object, log?: boolean}} deps
   */
  constructor({ db, tx, config, log = true }) {
    this.db = db;
    this.tx = tx;
    this.config = config;
    this.log = log;
    /** @type {Array<{method:string, segments:string[], opts:object, handler:Function, pattern:string}>} */
    this.routes = [];
  }

  /**
   * ルートを登録する。
   * @param {'GET'|'POST'|'PUT'|'DELETE'} method
   * @param {string} pattern 例: '/api/reports/:id'
   * @param {{auth?: 'public'|'user'|string|string[]}|Function} opts 省略可（既定 { auth: 'user' }）
   * @param {(ctx: object) => any} [handler]
   */
  add(method, pattern, opts, handler) {
    if (typeof opts === 'function') { handler = opts; opts = {}; }
    if (typeof handler !== 'function') throw new Error(`ハンドラが関数ではありません: ${method} ${pattern}`);
    const auth = opts?.auth ?? 'user';
    this.routes.push({ method: method.toUpperCase(), pattern, segments: splitPath(pattern), opts: { ...opts, auth }, handler });
    return this;
  }

  /** @param {string} p @param {*} o @param {Function} [h] */
  get(p, o, h) { return this.add('GET', p, o, h); }
  /** @param {string} p @param {*} o @param {Function} [h] */
  post(p, o, h) { return this.add('POST', p, o, h); }
  /** @param {string} p @param {*} o @param {Function} [h] */
  put(p, o, h) { return this.add('PUT', p, o, h); }
  /** @param {string} p @param {*} o @param {Function} [h] */
  del(p, o, h) { return this.add('DELETE', p, o, h); }

  /**
   * メソッドとパスに一致するルートを探す。
   * @param {string} method
   * @param {string} pathname
   * @returns {{route: object, params: Object<string,string>}|null}
   */
  match(method, pathname) {
    const segs = splitPath(pathname);
    for (const route of this.routes) {
      if (route.method !== method) continue;
      if (route.segments.length !== segs.length) continue;
      const params = {};
      let ok = true;
      for (let i = 0; i < segs.length; i++) {
        const p = route.segments[i];
        if (p.startsWith(':')) {
          try { params[p.slice(1)] = decodeURIComponent(segs[i]); } catch { ok = false; break; }
        } else if (p !== segs[i]) { ok = false; break; }
      }
      if (ok) return { route, params };
    }
    return null;
  }

  /**
   * /api リクエストを処理する。server.js から呼ばれる。
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {URL} url
   * @returns {Promise<void>}
   */
  async handle(req, res, url) {
    const startedAt = Date.now();
    const method = (req.method || 'GET').toUpperCase();
    const pathname = url.pathname;
    let status = 500;
    try {
      status = await this.#dispatch(req, res, url, method, pathname);
    } catch (e) {
      // #dispatch 内で送信済みのはずだが、送信前の例外に備える
      if (!res.headersSent) {
        console.error(e);
        sendError(res, new HttpError(500, 'INTERNAL', 'サーバ内部でエラーが発生しました'));
      }
      status = res.statusCode;
    } finally {
      if (this.log) console.log(`${nowIso()} ${method} ${pathname} ${status} ${Date.now() - startedAt}ms`);
    }
  }

  /**
   * 共通処理本体。送信したステータスを返す。
   * @returns {Promise<number>}
   */
  async #dispatch(req, res, url, method, pathname) {
    const config = this.config;
    const now = nowIso();
    const ip = req.socket?.remoteAddress ?? null;

    try {
      // 1) Host 検証
      if (!isHostAllowed(req.headers.host, config.allowedHosts)) {
        throw new HttpError(400, 'BAD_HOST', 'Host ヘッダが許可されていません');
      }
      // 2) CSRF: X-Requested-With: fetch 必須
      if (String(req.headers['x-requested-with'] ?? '').toLowerCase() !== 'fetch') {
        throw new HttpError(400, 'VALIDATION', 'X-Requested-With: fetch ヘッダが必要です');
      }
      // 3) Sec-Fetch-Site 検査
      const sfs = String(req.headers['sec-fetch-site'] ?? '').toLowerCase();
      if (sfs === 'cross-site' || sfs === 'same-site') {
        throw new HttpError(403, 'FORBIDDEN', 'クロスサイトからのリクエストは許可されていません');
      }
      // 4) ルート解決
      const m = this.match(method, pathname);
      if (!m) throw new HttpError(404, 'NOT_FOUND', `API が見つかりません: ${method} ${pathname}`);
      const { route, params } = m;

      // 5) セッション
      const cookies = parseCookies(req.headers.cookie);
      const token = cookies[SESSION_COOKIE] ?? null;
      const session = token ? verifySession(this.db, token) : null;
      const user = session?.user ?? null;
      const sessionId = session?.sessionId ?? null;

      // 6) 権限判定
      const auth = route.opts.auth;
      if (auth !== 'public') {
        if (!user) throw new HttpError(401, 'UNAUTHORIZED', 'ログインが必要です');
        if (auth !== 'user') {
          const required = Array.isArray(auth) ? auth : [auth];
          if (!hasAnyRole(user, required)) {
            // 監査 ACCESS_DENIED は tx 外で記録
            try {
              audit({ db: this.db, user, ip, now }, 'ACCESS_DENIED', 'route', `${method} ${pathname}`, { required });
            } catch (e) { console.error('ACCESS_DENIED の監査記録に失敗:', e); }
            throw new HttpError(403, 'FORBIDDEN', 'この操作を行う権限がありません');
          }
        }
      }

      // 7) ボディ（ボディ無し → {}。JSON プリミティブ・配列はオブジェクトでない構造不備として 400。SPEC 8.1）
      let body = null;
      if (method === 'POST' || method === 'PUT' || method === 'DELETE') {
        body = await readJsonBody(req);
        if (body === null) body = {};
        else if (typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'VALIDATION', 'JSON ボディはオブジェクトで指定してください');
      }

      // 8) ハンドラ
      const ctx = {
        req, res, params, query: Object.fromEntries(url.searchParams), body, user, ip,
        db: this.db, tx: this.tx, now, sessionId, token, config,
      };
      const result = await route.handler(ctx);

      // 9) 応答
      return this.#send(res, result);
    } catch (e) {
      if (e instanceof HttpError) {
        if (!res.headersSent) sendError(res, e);
        return e.status;
      }
      console.error(`${nowIso()} ${method} ${pathname} で想定外のエラー:`, e);
      if (!res.headersSent) sendError(res, new HttpError(500, 'INTERNAL', 'サーバ内部でエラーが発生しました'));
      return 500;
    }
  }

  /**
   * ハンドラの戻り値を送信する。
   * @returns {number} ステータス
   */
  #send(res, result) {
    if (res.headersSent || res.writableEnded) return res.statusCode;
    if (result === undefined || result === null) {
      res.writeHead(204, { 'Cache-Control': 'no-store' });
      res.end();
      return 204;
    }
    let status = 200;
    let headers = {};
    let payload = result;
    if (result instanceof HttpResponse) {
      status = result.status; headers = result.headers ?? {}; payload = result.body;
    } else if (typeof result === 'object' && typeof result.status === 'number' && ('json' in result || 'body' in result)) {
      status = result.status; headers = result.headers ?? {};
      payload = 'json' in result ? result.json : result.body;
    }
    if (Buffer.isBuffer(payload) || typeof payload === 'string') {
      const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
      res.writeHead(status, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': buf.length,
        'Cache-Control': 'no-store',
        ...headers,
      });
      res.end(buf);
      return status;
    }
    sendJson(res, status, payload, headers);
    return status;
  }
}
