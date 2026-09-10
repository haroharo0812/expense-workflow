/**
 * hash ルータ（F0 所有）
 *
 * - パターン登録（'#/reports/:id/edit' 形式。:param を抽出）
 * - クエリ解析（'#/reports?status=DRAFT' → { status: 'DRAFT' }）
 * - navigate(hash) / hashchange 監視 / 未マッチ時は既定ルート（ダッシュボード）へ
 * - 直前ページの render が返した cleanup 関数を、次のディスパッチ前に呼び出す
 *
 * モジュールのトップレベルでは window / document に触らない（Node からの import 検証のため）。
 * 実際の描画・認可判定は app.js が start(handler) に渡すハンドラで行う。
 */

/**
 * hash 文字列を path と query に分解する。
 * @param {string} hash 例: '#/reports/3/edit?tab=lines'
 * @returns {{ path: string, query: Record<string, string> }} path は先頭 '/'、末尾 '/' なし
 */
export function parseHash(hash) {
  let h = String(hash ?? '');
  if (h.startsWith('#')) h = h.slice(1);
  if (!h.startsWith('/')) h = '/' + h;
  const qi = h.indexOf('?');
  const rawPath = qi >= 0 ? h.slice(0, qi) : h;
  const qs = qi >= 0 ? h.slice(qi + 1) : '';
  const query = {};
  for (const [k, v] of new URLSearchParams(qs)) query[k] = v;
  return { path: normalizePath(rawPath), query };
}

/**
 * パスの正規化（末尾スラッシュ除去、空はルート）。
 * @param {string} p
 * @returns {string}
 */
export function normalizePath(p) {
  let s = String(p ?? '');
  if (!s.startsWith('/')) s = '/' + s;
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s || '/';
}

/**
 * path とクエリから hash を組み立てる（undefined / null / '' のキーは省く）。
 * @param {string} path 例: '#/reports' または '/reports'
 * @param {Record<string, any>} [query]
 * @returns {string} 例: '#/reports?status=DRAFT'
 */
export function buildHash(path, query) {
  let p = String(path ?? '/');
  if (p.startsWith('#')) p = p.slice(1);
  if (!p.startsWith('/')) p = '/' + p;
  const params = new URLSearchParams();
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === '') continue;
      params.set(k, String(v));
    }
  }
  const qs = params.toString();
  return '#' + p + (qs ? '?' + qs : '');
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * ルートパターンを正規表現へコンパイルする。
 * @param {string} pattern 例: '#/reports/:id/edit'
 * @returns {{ regex: RegExp, keys: string[], score: number }} score は静的セグメントが多いほど大きい（優先度）
 */
export function compilePattern(pattern) {
  const { path } = parseHash(pattern);
  const segs = path.split('/').filter(Boolean);
  const keys = [];
  let staticCount = 0;
  const parts = segs.map((s) => {
    if (s.startsWith(':')) {
      keys.push(s.slice(1));
      return '([^/]+)';
    }
    staticCount += 1;
    return escapeRegExp(s);
  });
  const regex = new RegExp('^/' + parts.join('/') + '$');
  return { regex, keys, score: staticCount * 10 + segs.length };
}

/**
 * hash ルータ。
 *
 * 使い方:
 *   const router = new Router({ defaultHash: '#/' });
 *   router.register(routes);                       // { path, title, auth, render } の配列
 *   await router.start(async (match) => {          // match = { route, params, query, path, hash }
 *     const cleanup = await match.route.render(container, ctx);
 *     return cleanup;                              // 関数を返すと次回ディスパッチ前に呼ばれる
 *   });
 */
export class Router {
  /**
   * @param {{ defaultHash?: string }} [opts]
   */
  constructor({ defaultHash = '#/' } = {}) {
    this.defaultHash = defaultHash;
    /** @type {Array<any>} */
    this.routes = [];
    /** @type {null | { route: any, params: Record<string,string>, query: Record<string,string>, path: string, hash: string }} */
    this.current = null;
    this._handler = null;
    this._cleanup = null;
    this._seq = 0;
    this._listener = null;
    this._started = false;
  }

  /**
   * ルート定義を登録する（複数回呼べる）。
   * @param {Array<{ path: string, [k: string]: any }>} routes
   */
  register(routes) {
    for (const r of routes || []) {
      if (!r || typeof r.path !== 'string') continue;
      const compiled = compilePattern(r.path);
      this.routes.push({ ...r, _regex: compiled.regex, _keys: compiled.keys, _score: compiled.score, _order: this.routes.length });
    }
    return this;
  }

  /**
   * hash に一致するルートを返す。静的セグメントが多いものを優先（'#/reports/new' が '#/reports/:id' に勝つ）。
   * @param {string} hash
   */
  resolve(hash) {
    const { path, query } = parseHash(hash);
    let best = null;
    for (const r of this.routes) {
      const m = r._regex.exec(path);
      if (!m) continue;
      if (best && r._score <= best.route._score) continue;
      const params = {};
      r._keys.forEach((k, i) => {
        try { params[k] = decodeURIComponent(m[i + 1]); } catch { params[k] = m[i + 1]; }
      });
      best = { route: r, params, query, path, hash };
    }
    return best;
  }

  /**
   * 現在の hash（未設定なら既定ルート）。
   */
  currentHash() {
    return (typeof location !== 'undefined' && location.hash) ? location.hash : this.defaultHash;
  }

  /**
   * 画面遷移。同じ hash への遷移は hashchange が発火しないため、明示的に再ディスパッチする。
   * @param {string} hash '#/reports' または '/reports'
   * @param {{ replace?: boolean }} [opts] replace=true で履歴を積まない
   */
  navigate(hash, { replace = false } = {}) {
    let h = String(hash ?? this.defaultHash);
    if (!h.startsWith('#')) h = '#' + (h.startsWith('/') ? '' : '/') + h;
    if (location.hash === h) {
      return this.dispatch();
    }
    if (replace) {
      location.replace(h);
    } else {
      location.hash = h;
    }
    return undefined;
  }

  /**
   * 監視を開始し、現在の hash をディスパッチする。
   * @param {(match: object, isCurrent: () => boolean) => (void | (() => void) | Promise<void | (() => void)>)} handler
   */
  start(handler) {
    this._handler = handler;
    if (!this._started) {
      this._listener = () => { this.dispatch(); };
      window.addEventListener('hashchange', this._listener);
      this._started = true;
    }
    return this.dispatch();
  }

  /** 監視を停止し、cleanup を呼ぶ。 */
  stop() {
    if (this._listener) window.removeEventListener('hashchange', this._listener);
    this._listener = null;
    this._started = false;
    this._runCleanup();
  }

  /** 現在の hash を再描画する。 */
  refresh() {
    return this.dispatch();
  }

  /**
   * 現在の hash を解決してハンドラを実行する（内部用。navigate / hashchange から呼ばれる）。
   */
  async dispatch() {
    if (!this._handler) return;
    if (!location.hash) {
      location.replace(this.defaultHash);
      return;
    }
    const hash = location.hash;
    const match = this.resolve(hash);
    if (!match) {
      if (parseHash(hash).path !== parseHash(this.defaultHash).path) {
        location.replace(this.defaultHash);
        return;
      }
      // 既定ルートすら未登録: 何もしない（app.js 側で必ず登録する）
      return;
    }
    const seq = ++this._seq;
    const isCurrent = () => seq === this._seq;
    this._runCleanup();
    this.current = match;
    let result;
    try {
      result = await this._handler(match, isCurrent);
    } catch (e) {
      // ハンドラ側でエラー表示するのが原則。ここでは握りつぶさずコンソールへ
      console.error('[router] dispatch error', e);
      return;
    }
    if (typeof result === 'function') {
      if (isCurrent()) {
        this._cleanup = result;
      } else {
        // 描画中に別ルートへ遷移済み: 古い cleanup は即実行
        try { result(); } catch (e) { console.error('[router] cleanup error', e); }
      }
    }
  }

  _runCleanup() {
    const fn = this._cleanup;
    this._cleanup = null;
    if (typeof fn === 'function') {
      try { fn(); } catch (e) { console.error('[router] cleanup error', e); }
    }
  }
}
