/**
 * API クライアント（F0 所有）
 *
 * - 全リクエストに X-Requested-With: fetch / credentials: 'same-origin' を付与（CSRF 対策。SPEC 11.5）
 * - JSON 送受信。エラーは ApiError { status, code, message, details, retryAfter } として throw
 * - 401 → '#/login?next=<現在 hash>' へ遷移（ログイン API 自身など redirectOn401:false で抑止可）
 * - 409 STALE_VERSION / STATE_CHANGED → 「他の操作で更新されています。再読込してください」トースト + 例外
 * - 422 → details をそのまま呼び出し側へ（フォーム項目へ紐付けて表示する。ui.js の form.setErrors）
 * - download(path, body, fallbackName): POST → blob → Content-Disposition の filename* を解釈 → <a download> click
 *
 * 使い方:
 *   import { api, ApiError } from '../core/api.js';
 *   const { items, total } = await api.get('/reports', { scope: 'mine', status: 'DRAFT' });
 *   await api.post(`/reports/${id}/submit`, { version, comment });
 *   await api.download('/journals/exports', { from, to, mark_exported: true }, 'journal.csv');
 */
import { toast } from './ui.js';

/** HTTP ステータス別の既定メッセージ（サーバが message を返さなかったときの補完） */
const DEFAULT_MESSAGES = {
  0: 'サーバに接続できません。サーバが起動しているか確認してください',
  400: '不正なリクエストです',
  401: 'ログインが必要です',
  403: 'この操作を行う権限がありません',
  404: '対象が見つかりません',
  409: '他の操作と競合しました',
  413: '送信データが大きすぎます',
  415: '送信形式が不正です',
  422: '入力内容に誤りがあります',
  429: 'ログインが一時的にロックされています',
  500: 'サーバでエラーが発生しました',
};

/** 409 で再読込を促すコード */
const CONFLICT_RELOAD_CODES = new Set(['STALE_VERSION', 'STATE_CHANGED']);
export const CONFLICT_RELOAD_MESSAGE = '他の操作で更新されています。再読込してください';

/**
 * API エラー。
 * @property {number} status HTTP ステータス（ネットワークエラーは 0）
 * @property {string} code   エラーコード（SPEC 8.1。ネットワークエラーは 'NETWORK'）
 * @property {string} message 日本語メッセージ
 * @property {Array<any>|object|null} details 422 の項目別エラー等
 * @property {number|null} retryAfter 429 のとき再試行までの秒数
 * @property {any} body 生の応答ボディ
 */
export class ApiError extends Error {
  constructor({ status = 0, code = 'ERROR', message = '', details = null, retryAfter = null, body = null } = {}) {
    super(message || DEFAULT_MESSAGES[status] || `エラーが発生しました（HTTP ${status}）`);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.retryAfter = retryAfter;
    this.body = body;
    /** 呼び出し側で表示済みなら true にすると共通ハンドラがトーストを出さない */
    this.handled = false;
  }

  /** 422（入力検証エラー）かどうか */
  get isValidation() { return this.status === 422; }

  /** 409 の楽観ロック／状態変化（再読込が必要）かどうか */
  get isStale() { return this.status === 409 && CONFLICT_RELOAD_CODES.has(this.code); }

  /**
   * details をパス → メッセージ配列の Map に変換する（{path|field, message} の配列を想定）。
   * @returns {Map<string, string[]>}
   */
  fieldErrors() {
    return groupDetails(this.details);
  }
}

/**
 * details 配列を Map<path, message[]> にまとめる。'lines[2].amount' は 'lines.2.amount' に正規化。
 * @param {any} details
 * @returns {Map<string, string[]>}
 */
export function groupDetails(details) {
  const map = new Map();
  if (!Array.isArray(details)) return map;
  for (const d of details) {
    if (!d) continue;
    if (typeof d === 'string') {
      pushTo(map, '', d);
      continue;
    }
    const path = normalizeErrorPath(d.path ?? d.field ?? d.name ?? '');
    const msg = d.message ?? d.msg ?? JSON.stringify(d);
    pushTo(map, path, msg);
  }
  return map;
}

function pushTo(map, k, v) {
  if (!map.has(k)) map.set(k, []);
  map.get(k).push(v);
}

/**
 * エラーパス表記の正規化。'lines[2].amount' / 'lines.2.amount' / 'lines/2/amount' → 'lines.2.amount'
 * @param {string} p
 */
export function normalizeErrorPath(p) {
  return String(p ?? '')
    .replace(/\[(\d+)\]/g, '.$1')
    .replace(/\//g, '.')
    .replace(/^\./, '');
}

let config = {
  /** 401 時の処理。既定は #/login?next= へ遷移 */
  onUnauthorized: defaultUnauthorized,
  /** 409 STALE_VERSION / STATE_CHANGED 時の処理。既定はトースト */
  onStale: defaultStale,
};

/**
 * 共通挙動の差し替え（app.js から呼ぶ。通常は既定のままでよい）。
 * @param {{ onUnauthorized?: (err: ApiError) => void, onStale?: (err: ApiError) => void }} opts
 */
export function configureApi(opts = {}) {
  config = { ...config, ...opts };
}

function defaultUnauthorized() {
  const cur = location.hash || '#/';
  if (cur.startsWith('#/login')) return;
  location.hash = '#/login?next=' + encodeURIComponent(cur);
}

function defaultStale(err) {
  const extra = err.message && err.message !== DEFAULT_MESSAGES[409] ? `\n（${err.message}）` : '';
  toast(CONFLICT_RELOAD_MESSAGE + extra, 'warn', { duration: 6000 });
}

/**
 * '/reports' → '/api/reports'（既に /api で始まる場合や絶対 URL はそのまま）
 * @param {string} path
 */
export function toApiPath(path) {
  const p = String(path ?? '');
  if (/^https?:\/\//.test(p) || p.startsWith('/api/') || p === '/api') return p;
  return '/api' + (p.startsWith('/') ? p : '/' + p);
}

/**
 * クエリ文字列を組み立てる。undefined / null / '' は省略。配列は同名キーを繰り返す。
 * @param {Record<string, any>} [params]
 * @returns {string} '' または '?a=b'
 */
export function buildQuery(params) {
  if (!params) return '';
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) {
      for (const x of v) if (x !== undefined && x !== null && x !== '') sp.append(k, String(x));
    } else {
      sp.set(k, String(v));
    }
  }
  const s = sp.toString();
  return s ? '?' + s : '';
}

async function parseBody(res) {
  if (res.status === 204) return null;
  const ct = res.headers.get('Content-Type') || '';
  if (ct.includes('application/json')) {
    try { return await res.json(); } catch { return null; }
  }
  try {
    const t = await res.text();
    return t === '' ? null : t;
  } catch {
    return null;
  }
}

function errorFrom(res, data) {
  const e = (data && typeof data === 'object' && data.error && typeof data.error === 'object') ? data.error : {};
  let retryAfter = null;
  const ra = res.headers.get('Retry-After');
  if (ra && /^\d+$/.test(ra)) retryAfter = Number(ra);
  const d = e.details;
  if (retryAfter == null) {
    const sec = e.retry_after_sec ?? (d && !Array.isArray(d) ? d.retry_after_sec : undefined) ?? (data && data.retry_after_sec);
    if (typeof sec === 'number') retryAfter = sec;
  }
  return new ApiError({
    status: res.status,
    code: e.code || (res.status === 401 ? 'UNAUTHORIZED' : res.status === 403 ? 'FORBIDDEN' : res.status === 404 ? 'NOT_FOUND' : 'ERROR'),
    message: e.message || (typeof data === 'string' && data.length < 200 ? data : ''),
    details: d ?? null,
    retryAfter,
    body: data,
  });
}

function handleCommon(err, { redirectOn401 = true, silentStale = false } = {}) {
  if (err.status === 401 && redirectOn401) {
    try { config.onUnauthorized(err); } catch (e) { console.error(e); }
  } else if (err.isStale && !silentStale) {
    try { config.onStale(err); } catch (e) { console.error(e); }
    err.handled = true;
  }
}

/**
 * 汎用リクエスト。
 * @param {string} method
 * @param {string} path '/reports' 形式（/api は自動付与）
 * @param {{ body?: any, query?: Record<string, any>, headers?: Record<string,string>, redirectOn401?: boolean, silentStale?: boolean, signal?: AbortSignal }} [opts]
 * @returns {Promise<any>} JSON（204 は null）
 * @throws {ApiError}
 */
export async function request(method, path, opts = {}) {
  const { body, query, headers, signal } = opts;
  const url = toApiPath(path) + buildQuery(query);
  const init = {
    method,
    credentials: 'same-origin',
    headers: { 'X-Requested-With': 'fetch', Accept: 'application/json', ...(headers || {}) },
    signal,
  };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body ?? {});
  }
  let res;
  try {
    res = await fetch(url, init);
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    throw new ApiError({ status: 0, code: 'NETWORK', message: DEFAULT_MESSAGES[0] });
  }
  const data = await parseBody(res);
  if (res.ok) return data;
  const err = errorFrom(res, data);
  handleCommon(err, opts);
  throw err;
}

/**
 * Content-Disposition からファイル名を取り出す（filename*=UTF-8'' を優先）。
 * @param {string|null} cd
 * @returns {string|null}
 */
export function parseFilename(cd) {
  if (!cd) return null;
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(cd);
  if (star) {
    try { return decodeURIComponent(star[1].trim().replace(/^"|"$/g, '')); } catch { /* fallthrough */ }
  }
  const quoted = /filename\s*=\s*"([^"]*)"/.exec(cd);
  if (quoted) return quoted[1];
  const bare = /filename\s*=\s*([^;]+)/.exec(cd);
  if (bare) return bare[1].trim();
  return null;
}

/**
 * Blob をファイルとして保存させる（<a download> click）。
 * @param {Blob} blob
 * @param {string} filename
 */
export function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/**
 * POST でファイルをダウンロードする（CSV 出力）。
 * @param {string} path 例: '/journals/exports'
 * @param {any} body
 * @param {string} [fallbackName] ヘッダにファイル名が無いときの名前
 * @param {{ redirectOn401?: boolean }} [opts]
 * @returns {Promise<{ filename: string, size: number, type: string }>}
 * @throws {ApiError}
 */
export async function download(path, body, fallbackName = 'download.csv', opts = {}) {
  let res;
  try {
    res = await fetch(toApiPath(path), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
  } catch {
    throw new ApiError({ status: 0, code: 'NETWORK', message: DEFAULT_MESSAGES[0] });
  }
  if (!res.ok) {
    const data = await parseBody(res);
    const err = errorFrom(res, data);
    handleCommon(err, opts);
    throw err;
  }
  const blob = await res.blob();
  const filename = parseFilename(res.headers.get('Content-Disposition')) || fallbackName;
  saveBlob(blob, filename);
  return { filename, size: blob.size, type: blob.type };
}

/** 各ページが使う API クライアント本体 */
export const api = {
  request,
  /**
   * GET
   * @param {string} path
   * @param {Record<string, any>} [query]
   * @param {object} [opts] request のオプション
   */
  get(path, query, opts = {}) { return request('GET', path, { ...opts, query }); },
  /**
   * POST（body 省略時は {}）
   * @param {string} path
   * @param {any} [body]
   * @param {object} [opts]
   */
  post(path, body = {}, opts = {}) { return request('POST', path, { ...opts, body }); },
  /**
   * PUT
   * @param {string} path
   * @param {any} [body]
   * @param {object} [opts]
   */
  put(path, body = {}, opts = {}) { return request('PUT', path, { ...opts, body }); },
  /**
   * DELETE
   * @param {string} path
   * @param {object} [opts] opts.body でボディ送信可
   */
  del(path, opts = {}) { return request('DELETE', path, opts); },
  download,
};

export default api;
