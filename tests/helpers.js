/**
 * tests/helpers.js — テスト共通ヘルパ
 *
 *   startTestServer(overrides)  一時 dataDir を作成し startServer({port:0, dataDir, openBrowser:false, demoMode:true, log:false}) で
 *                               in-process 起動。戻り値 { server, db, port, baseUrl, config, dataDir, close() }。
 *                               close() はサーバ停止・DB クローズ後に一時ディレクトリを削除する。
 *   makeClient(baseUrl)         Cookie ジャー付き fetch ラッパ。get/post/put/del が { status, json, text, headers } を返す。
 *                               常に X-Requested-With: fetch を付ける。login(loginId, password) / logout() ヘルパ付き。
 *   rawRequest(opts)            node:http で任意ヘッダ（Host 等）を送るための低レベルヘルパ。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { startServer } from '../server.js';

/** 一時ファイルの置き場所（プロジェクトの data/ を汚さない） */
export const SCRATCH_DIR = process.env.EWF_TEST_SCRATCH ||
  'C:/Users/HideoA/AppData/Local/Temp/claude/C--Users-HideoA-Desktop-Calude/ea817ac2-e159-4643-88ad-39152bff9b67/scratchpad';

/**
 * テスト用サーバを起動する。
 * @param {object} [overrides] startServer への追加上書き（例: { seedSamples: false }）
 * @returns {Promise<{server: import('node:http').Server, db: any, port: number, baseUrl: string, config: object, dataDir: string, close: () => Promise<void>}>}
 */
export async function startTestServer(overrides = {}) {
  const dataDir = path.join(SCRATCH_DIR, 'test-' + crypto.randomBytes(6).toString('hex'));
  fs.mkdirSync(dataDir, { recursive: true });
  const app = await startServer({ port: 0, dataDir, openBrowser: false, demoMode: true, log: false, ...overrides });
  return {
    ...app,
    dataDir,
    async close() {
      await app.close();
      try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* Windows でロック中なら無視 */ }
    },
  };
}

/**
 * Cookie ジャー付きの API クライアントを作る。
 * @param {string} baseUrl 例: http://127.0.0.1:12345
 * @returns {{get: Function, post: Function, put: Function, del: Function, request: Function, login: Function, logout: Function, cookies: Map<string,string>, cookieHeader: () => string}}
 */
export function makeClient(baseUrl) {
  const cookies = new Map();

  const cookieHeader = () => [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');

  const storeCookies = (res) => {
    const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const sc of list) {
      const [pair, ...attrs] = sc.split(';');
      const i = pair.indexOf('=');
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      const maxAge = attrs.map((a) => a.trim()).find((a) => a.toLowerCase().startsWith('max-age='));
      if (maxAge && Number(maxAge.split('=')[1]) <= 0) cookies.delete(name);
      else cookies.set(name, value);
    }
  };

  /**
   * @param {string} method
   * @param {string} p パス（/api/...）
   * @param {*} [body] JSON 化して送る（undefined ならボディ無し）
   * @param {Object<string,string>} [headers]
   */
  async function request(method, p, body, headers = {}) {
    const h = { 'X-Requested-With': 'fetch', ...headers };
    const init = { method, headers: h, redirect: 'manual' };
    if (body !== undefined) {
      init.body = typeof body === 'string' ? body : JSON.stringify(body);
      if (!('Content-Type' in h) && !('content-type' in h)) h['Content-Type'] = 'application/json';
    }
    const ch = cookieHeader();
    if (ch) h.Cookie = ch;
    const res = await fetch(baseUrl + p, init);
    storeCookies(res);
    const text = await res.text();
    let json = null;
    const ct = res.headers.get('content-type') ?? '';
    if (ct.includes('application/json')) { try { json = JSON.parse(text); } catch { json = null; } }
    return { status: res.status, json, text, headers: res.headers, setCookies: typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [] };
  }

  return {
    cookies,
    cookieHeader,
    request,
    get: (p, headers) => request('GET', p, undefined, headers),
    post: (p, body, headers) => request('POST', p, body, headers),
    put: (p, body, headers) => request('PUT', p, body, headers),
    del: (p, body, headers) => request('DELETE', p, body, headers),
    /** ログインして応答を返す（失敗時は例外） */
    async login(loginId, password = 'pass1234') {
      const r = await request('POST', '/api/auth/login', { login_id: loginId, password });
      if (r.status !== 200) throw new Error(`login failed: ${loginId} → ${r.status} ${r.text}`);
      return r;
    },
    logout: () => request('POST', '/api/auth/logout'),
  };
}

/**
 * node:http で生のリクエストを送る（fetch では設定できない Host ヘッダ等の検証用）。
 * @param {{port:number, host?:string, method?:string, path:string, headers?:Object<string,string>, body?:string}} opts
 * @returns {Promise<{status:number, headers:import('node:http').IncomingHttpHeaders, text:string, json:any}>}
 */
export function rawRequest(opts) {
  const { port, host = '127.0.0.1', method = 'GET', path: p, headers = {}, body } = opts;
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, method, path: p, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* not json */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
