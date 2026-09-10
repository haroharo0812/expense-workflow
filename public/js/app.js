/**
 * アプリ起動・レイアウト・ルーティング（F0 所有）
 *
 * - 起動: GET /api/auth/me → 401 なら #/login へ。ログイン済みならマスタ（GET /api/masters）を読み込む
 * - レイアウト: 上部ヘッダ（アプリ名・ナビ・ユーザー名/ロール/ログアウト）+ コンテンツ（1200px 中央）
 * - ナビ: 一般 = ダッシュボード/申請/承認/アカウント、ACCOUNTING = +経理、ADMIN = +管理（サブメニュー）
 * - must_change_password=1 のときは #/account 以外を表示しない
 * - ページモジュール（./pages/*.js）の routes を登録し、auth 判定（未ログイン→login、ロール不足→「権限がありません」）の上で render を呼ぶ
 *
 * ページ契約は docs/dev/FRONTEND_CONVENTIONS.md を参照。
 */
import { Router, buildHash, parseHash } from './core/router.js';
import { api, configureApi } from './core/api.js';
import * as ui from './core/ui.js';
import * as store from './core/store.js';

import { routes as loginRoutes } from './pages/login.js';
import { routes as dashboardRoutes } from './pages/dashboard.js';
import { routes as accountRoutes } from './pages/account.js';
import { routes as reportsRoutes } from './pages/reports.js';
import { routes as approvalsRoutes } from './pages/approvals.js';
import { routes as accountingRoutes } from './pages/accounting.js';
import { routes as adminRoutes } from './pages/admin.js';
import { routes as adminRoutesRoutes } from './pages/admin-routes.js';
import { routes as adminTemplatesRoutes } from './pages/admin-templates.js';

export const APP_NAME = '経費精算ワークフロー';

/** 管理メニュー（ADMIN のみ。null は区切り線） */
export const ADMIN_MENU = [
  { label: 'ユーザー', hash: '#/admin/users' },
  { label: '部門', hash: '#/admin/departments' },
  { label: '勘定科目', hash: '#/admin/accounts' },
  { label: '税区分', hash: '#/admin/tax-codes' },
  { label: '経費区分', hash: '#/admin/categories' },
  { label: '支払方法', hash: '#/admin/payment-methods' },
  { label: 'ロール', hash: '#/admin/roles' },
  null,
  { label: '承認ルート', hash: '#/admin/routes' },
  { label: '仕訳テンプレート', hash: '#/admin/templates' },
  null,
  { label: '進行中タスク', hash: '#/admin/approval-tasks' },
  { label: '監査ログ', hash: '#/admin/audit' },
  { label: '設定', hash: '#/admin/settings' },
];

/** 上部ナビ（roles 指定はいずれかのロール保持で表示） */
export const NAV_ITEMS = [
  { key: 'dashboard', label: 'ダッシュボード', hash: '#/', match: (p) => p === '/' },
  { key: 'reports', label: '申請', hash: '#/reports', match: (p) => p.startsWith('/reports') },
  { key: 'approvals', label: '承認', hash: '#/approvals', match: (p) => p.startsWith('/approvals') },
  { key: 'accounting', label: '経理', hash: '#/accounting', roles: ['ACCOUNTING'], match: (p) => p.startsWith('/accounting') },
  { key: 'admin', label: '管理', hash: '#/admin/users', roles: ['ADMIN'], match: (p) => p.startsWith('/admin'), children: ADMIN_MENU },
  { key: 'account', label: 'アカウント', hash: '#/account', match: (p) => p === '/account' },
];

const router = new Router({ defaultHash: '#/' });

/** DOM 参照（boot で設定） */
const dom = { root: null, header: null, notice: null, view: null };
let openMenuCloser = null;

/**
 * ページから利用するアプリ API（ctx.app として渡す）。
 */
export const app = {
  name: APP_NAME,
  /** 現在のユーザー（未ログインは null） */
  get user() { return store.getUser(); },
  /** 読み込み済みマスタ */
  get masters() { return store.getMasters(); },
  refreshMasters: () => store.refreshMasters(),
  api,
  ui,
  store,
  router,
  /**
   * 画面遷移。
   * @param {string} hash 例: '#/reports/3' / buildHash('/reports', { status: 'DRAFT' })
   * @param {{ replace?: boolean }} [opts]
   */
  navigate(hash, opts) { return router.navigate(hash, opts); },
  buildHash,
  hasRole: (...codes) => store.hasRole(...codes),
  /**
   * ロールを要求する。不足なら「権限がありません」トーストを出して false。
   * @param {...string} codes
   */
  requireRole(...codes) {
    if (store.hasRole(...codes)) return true;
    ui.toast('権限がありません', 'error');
    return false;
  },
  /**
   * ログイン成功後の処理（login.js から呼ぶ）。
   * @param {object} userOrResponse /auth/login の応答（user を含む）
   * @param {string} [next] 復帰先 hash
   */
  async login(userOrResponse, next) {
    const u = store.setUser(userOrResponse);
    try { await store.loadMasters({ force: true }); } catch (e) { console.warn('マスタの読込に失敗しました', e); }
    renderShell();
    const target = u.must_change_password ? '#/account' : (next && next.startsWith('#/') && !next.startsWith('#/login') ? next : '#/');
    router.navigate(target, { replace: true });
  },
  /** ログアウト（サーバのセッション破棄 → ログイン画面へ） */
  async logout() {
    try { await api.post('/auth/logout', {}, { redirectOn401: false }); } catch (e) { /* 失効済みでも続行 */ }
    store.clearAll();
    renderShell();
    router.navigate('#/login', { replace: true });
  },
  /** /auth/me を再取得してヘッダを更新する（パスワード変更後など） */
  async refreshUser() {
    const me = await api.get('/auth/me', undefined, { redirectOn401: false });
    store.setUser(me);
    renderShell();
    return store.getUser();
  },
  /** ブラウザタブのタイトルを設定する */
  setTitle(t) { document.title = t ? `${t} - ${APP_NAME}` : APP_NAME; },
};

/* ============================================================
   レイアウト
   ============================================================ */

function closeMenus() {
  if (openMenuCloser) { openMenuCloser(); openMenuCloser = null; }
}

/**
 * ナビ項目を生成する。
 */
function buildNav(user) {
  const nav = ui.el('nav', { class: 'nav', 'aria-label': 'メイン' });
  for (const item of NAV_ITEMS) {
    if (item.roles && !store.hasRole(...item.roles)) continue;
    if (!item.children) {
      nav.appendChild(ui.el('div', { class: 'nav-item' }, ui.el('a', { class: 'nav-link', href: item.hash, dataset: { nav: item.key } }, item.label)));
      continue;
    }
    const menu = ui.el('div', { class: 'nav-menu', hidden: true, role: 'menu' });
    for (const c of item.children) {
      if (c === null) { menu.appendChild(ui.el('div', { class: 'nav-menu-sep' })); continue; }
      menu.appendChild(ui.el('a', { href: c.hash, role: 'menuitem', dataset: { navChild: c.hash } }, c.label));
    }
    const toggle = ui.el('button', { type: 'button', class: 'nav-link', dataset: { nav: item.key }, 'aria-haspopup': 'true', 'aria-expanded': 'false' }, item.label, ui.el('span', { class: 'nav-caret', 'aria-hidden': 'true' }, '▼'));
    const wrap = ui.el('div', { class: 'nav-item nav-dropdown' }, toggle, menu);
    const open = () => {
      closeMenus();
      menu.hidden = false;
      toggle.setAttribute('aria-expanded', 'true');
      openMenuCloser = () => { menu.hidden = true; toggle.setAttribute('aria-expanded', 'false'); };
    };
    toggle.addEventListener('click', (ev) => { ev.stopPropagation(); if (menu.hidden) open(); else closeMenus(); });
    wrap.addEventListener('mouseenter', open);
    wrap.addEventListener('mouseleave', closeMenus);
    menu.addEventListener('click', (ev) => { if (ev.target.closest('a')) closeMenus(); });
    nav.appendChild(wrap);
  }
  return nav;
}

/**
 * ヘッダ（ブランド・ナビ・ユーザー情報）と must_change_password の通知帯を描画する。
 */
function renderShell() {
  if (!dom.header) return;
  const user = store.getUser();
  const company = store.companyName();
  ui.clear(dom.header);
  const inner = ui.el('div', { class: 'app-header-inner' },
    ui.el('a', { class: 'brand', href: user ? '#/' : '#/login' }, APP_NAME, company && ui.el('span', { class: 'brand-company' }, company)));
  if (user) {
    inner.appendChild(buildNav(user));
    const roleChips = ui.el('span', { class: 'user-roles' }, user.roles.map((r) => ui.el('span', { class: 'role-chip' }, store.roleName(r))));
    inner.appendChild(ui.el('div', { class: 'user-box' },
      ui.el('span', { class: 'user-name', title: user.login_id ? `ログインID: ${user.login_id}` : undefined }, `${user.name ?? user.login_id ?? ''}`),
      roleChips,
      ui.el('button', { type: 'button', class: 'btn-logout', on: { click: () => app.logout() } }, 'ログアウト')));
  }
  dom.header.appendChild(inner);
  dom.notice.hidden = !(user && user.must_change_password);
  updateNav();
}

/**
 * 現在の hash に応じてナビの active を更新する。
 */
function updateNav() {
  if (!dom.header) return;
  const { path } = parseHash(location.hash || '#/');
  dom.header.querySelectorAll('[data-nav]').forEach((a) => {
    const item = NAV_ITEMS.find((n) => n.key === a.dataset.nav);
    a.classList.toggle('active', !!(item && item.match(path)));
  });
  const cur = buildHash(path);
  dom.header.querySelectorAll('[data-nav-child]').forEach((a) => {
    a.classList.toggle('active', a.dataset.navChild === cur);
  });
}

/* ============================================================
   ディスパッチ（認可判定 → render）
   ============================================================ */

function renderForbidden(container) {
  ui.replace(container,
    ui.el('div', { class: 'error-block' },
      ui.el('div', { class: 'text-strong' }, '権限がありません'),
      ui.el('div', { class: 'mt-2' }, 'この画面を表示する権限がありません。'),
      ui.link('ダッシュボードへ戻る', '#/', { className: 'btn btn-secondary' })));
}

/**
 * ルータのハンドラ。
 * @param {{ route: any, params: object, query: object, path: string, hash: string }} match
 * @param {() => boolean} isCurrent
 */
async function dispatch(match, isCurrent) {
  closeMenus();
  // 前画面で開いたままのモーダル（確認ダイアログ・仕訳作成など）を閉じる。ブラウザの戻る / 進むや hash 変更で
  // 新しい画面の上に残ると、背面がスクロール不可のまま前画面の申請に対して操作できてしまうため
  ui.closeAllModals();
  const { route, params, query, path, hash } = match;
  const user = store.getUser();
  const auth = route.auth ?? 'user';

  if (auth === 'public') {
    // ログイン済みでログイン画面へ来た場合はダッシュボード（または next）へ
    if (path === '/login' && user) {
      const next = query.next && query.next.startsWith('#/') && !query.next.startsWith('#/login') ? query.next : '#/';
      router.navigate(user.must_change_password ? '#/account' : next, { replace: true });
      return undefined;
    }
  } else {
    if (!user) {
      router.navigate(buildHash('/login', { next: hash }), { replace: true });
      return undefined;
    }
    if (user.must_change_password && path !== '/account') {
      ui.toast('続行するにはパスワードを変更してください', 'warn');
      router.navigate('#/account', { replace: true });
      return undefined;
    }
  }

  app.setTitle(route.title);
  updateNav();
  const container = ui.el('div', { class: 'page', dataset: { route: route.path } });
  ui.replace(dom.view, container);
  window.scrollTo(0, 0);

  if (auth !== 'public' && auth !== 'user') {
    const roles = [auth].flat();
    if (!store.hasRole(...roles)) {
      renderForbidden(container);
      return undefined;
    }
  }

  // ページに渡す app: setTitle はこのディスパッチが最新のときだけ反映する（遅い fetch の完了後に古い画面がタブタイトルを上書きしない）。
  // それ以外のプロパティ（user / api / navigate …）は app をそのまま参照する
  const pageApp = Object.create(app, {
    setTitle: { value: (t) => { if (isCurrent()) app.setTitle(t); } },
  });
  // isCurrent: await の後に「まだこの画面が表示中か」を判定する。遷移やトーストなどの副作用を出す前に確認する（FRONTEND_CONVENTIONS §2.2）
  const ctx = { params, query, app: pageApp, hash, path, isCurrent };
  try {
    const cleanup = await route.render(container, ctx);
    return typeof cleanup === 'function' ? cleanup : undefined;
  } catch (e) {
    if (!isCurrent()) return undefined;
    if (e && e.name === 'ApiError' && e.status === 401) return undefined; // api.js が #/login へ遷移済み
    console.error('[app] render error', e);
    const msg = e && e.name === 'ApiError' ? e.message : '画面の表示中にエラーが発生しました';
    if (e && e.name === 'ApiError' && e.status === 403) {
      renderForbidden(container);
    } else {
      ui.replace(container, ui.errorBlock(msg + (e && e.name !== 'ApiError' && e.message ? `（${e.message}）` : ''), { retry: () => router.refresh() }));
    }
    return undefined;
  }
}

/* ============================================================
   起動
   ============================================================ */

/**
 * 起動処理。
 */
export async function boot() {
  dom.root = document.getElementById('app') || document.body.appendChild(ui.el('div', { id: 'app' }));
  dom.header = ui.el('header', { class: 'app-header' });
  dom.notice = ui.el('div', { class: 'notice-must-change', hidden: true }, '初期パスワードでログインしています。続行するにはパスワードを変更してください。');
  dom.view = ui.el('main', { class: 'main', id: 'view' });
  ui.replace(dom.root, dom.header, dom.notice, dom.view);
  document.title = APP_NAME;

  document.addEventListener('click', (ev) => {
    if (!ev.target.closest('.nav-dropdown')) closeMenus();
  });
  window.addEventListener('unhandledrejection', (ev) => {
    const e = ev.reason;
    if (e && e.name === 'ApiError') {
      ev.preventDefault();
      ui.reportError(e);
    }
  });

  // 401 時: ユーザー状態を破棄してログイン画面へ（現在 hash を next に）
  configureApi({
    onUnauthorized: () => {
      const cur = location.hash || '#/';
      store.clearAll();
      renderShell();
      if (!cur.startsWith('#/login')) router.navigate(buildHash('/login', { next: cur }), { replace: true });
    },
  });

  try {
    const me = await api.get('/auth/me', undefined, { redirectOn401: false });
    store.setUser(me);
    try { await store.loadMasters(); } catch (e) { console.warn('マスタの読込に失敗しました', e); }
  } catch (e) {
    if (!(e && e.name === 'ApiError' && e.status === 401)) {
      ui.toast(e && e.message ? e.message : 'サーバに接続できません', 'error', { duration: 8000 });
    }
  }
  renderShell();

  router.register([
    ...loginRoutes,
    ...dashboardRoutes,
    ...accountRoutes,
    ...reportsRoutes,
    ...approvalsRoutes,
    ...accountingRoutes,
    ...adminRoutes,
    ...adminRoutesRoutes,
    ...adminTemplatesRoutes,
  ]);
  await router.start(dispatch);
}

// ブラウザでのみ起動（Node からの import 検証では document が無いので起動しない）
if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  boot().catch((e) => {
    console.error('[app] boot failed', e);
    const root = document.getElementById('app');
    if (root) ui.replace(root, ui.errorBlock('アプリの起動に失敗しました。ページを再読込してください。'));
  });
}
