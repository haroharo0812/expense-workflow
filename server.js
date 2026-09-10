/**
 * server.js — エントリポイント
 *
 * 役割:
 *   - Node.js バージョン検査（v22.16 未満、または node:sqlite が読み込めない起動は日本語メッセージで終了。
 *     node:sqlite に依存する自前モジュールは検査後に動的 import する）
 *   - process.env.TZ = 'Asia/Tokyo'
 *   - 設定読込（優先順位: overrides > 環境変数 EWF_* > config.json > 既定値。dataDir は本ファイルの所在基準）
 *   - DB 初期化（マイグレーション・シード）、API ルータ登録（src/api/*.js を動的 import）
 *   - 静的配信（SPEC 11.5 の規則と MIME）、セキュリティヘッダ
 *   - READY ログ、EADDRINUSE メッセージ、ブラウザ起動、SIGINT/SIGTERM で wal_checkpoint → close
 *   - --reset-demo: data/expense.db（-wal / -shm 含む）を削除して再シードし終了（削除できない＝サーバ稼働中なら exit 1）
 *
 * 直接実行時（node server.js）のみ main() を起動する。テストは startServer() を in-process で呼ぶ。
 */

// ---- バージョン検査 ----
// ESM では静的 import がモジュール本体より先に評価されるため、node:sqlite に依存する自前モジュール（src/db.js 等）は
// 静的 import せず、この検査の後で動的 import（トップレベル await）する。全版に存在する Node 標準モジュールだけを静的 import する。
{
  const [maj, min] = process.versions.node.split('.').map(Number);
  if (maj < 22 || (maj === 22 && min < 16)) {
    console.error(`Node.js v22.16 以上が必要です（現在: v${process.versions.node}）。nodejs.org から v24 LTS をインストールしてください。`);
    process.exit(1);
  }
}
process.env.TZ = 'Asia/Tokyo';

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { exec } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// node:sqlite が読み込めない環境（旧 Node、または --no-experimental-sqlite 付き起動）も同じ日本語メッセージで終了する
try {
  await import('node:sqlite');
} catch {
  console.error(`Node.js v22.16 以上が必要です（現在: v${process.versions.node}。この起動では node:sqlite が利用できません）。nodejs.org から v24 LTS をインストールし、--no-experimental-sqlite を付けずに起動してください。`);
  process.exit(1);
}
const { initDatabase, openDb } = await import('./src/db.js');
const { Router, isHostAllowed, sendJson } = await import('./src/router.js');
const { nowIso } = await import('./src/util.js');

const __dirname = import.meta.dirname;

/** 設定の既定値（SPEC 1 章） */
export const DEFAULT_CONFIG = Object.freeze({
  host: '127.0.0.1',
  port: 8787,
  dataDir: 'data',
  sessionHours: 12,
  cookieSecure: false,
  allowedHosts: ['localhost', '127.0.0.1', '[::1]'],
  openBrowser: true,
  demoMode: true,
  // 以下は SPEC 外の内部オプション（テスト・運用補助）
  log: true,          // 1 行アクセスログ
  seedSamples: true,  // 新規 DB のとき seed-samples.js を実行する
});

/** API モジュール名（この順に register(router) を呼ぶ） */
const API_MODULES = ['auth', 'masters', 'dashboard', 'reports', 'approvals', 'journals', 'admin'];

/** 静的配信 MIME（SPEC 11.5。未知拡張子は 404） */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

/** 全応答に付与するセキュリティヘッダ */
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
};

/**
 * 環境変数の 0/1 を boolean に変換する（未設定は undefined）。
 * @param {string|undefined} v
 * @returns {boolean|undefined}
 */
function envBool(v) {
  if (v === undefined || v === '') return undefined;
  return !['0', 'false', 'no', 'off'].includes(String(v).trim().toLowerCase());
}

/**
 * 設定を読み込む。overrides > 環境変数 > config.json > 既定値。
 * @param {object} [overrides]
 * @returns {object} 解決済み設定（dataDir / dbPath は絶対パス）
 */
export function loadConfig(overrides = {}) {
  let fileConfig = {};
  const configPath = overrides.configPath ?? path.join(__dirname, 'config.json');
  if (fs.existsSync(configPath)) {
    try {
      fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (e) {
      throw new Error(`config.json の読み込みに失敗しました（JSON の構文を確認してください）: ${e.message}`);
    }
  }
  const env = {};
  if (process.env.EWF_PORT !== undefined && process.env.EWF_PORT !== '') env.port = Number(process.env.EWF_PORT);
  if (process.env.EWF_HOST) env.host = process.env.EWF_HOST;
  if (process.env.EWF_DATA_DIR) env.dataDir = process.env.EWF_DATA_DIR;
  const ob = envBool(process.env.EWF_OPEN_BROWSER); if (ob !== undefined) env.openBrowser = ob;
  const dm = envBool(process.env.EWF_DEMO); if (dm !== undefined) env.demoMode = dm;

  const cleanOverrides = Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined));
  const config = { ...DEFAULT_CONFIG, ...fileConfig, ...env, ...cleanOverrides };
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) {
    throw new Error(`port の値が不正です: ${config.port}`);
  }
  if (!Array.isArray(config.allowedHosts) || config.allowedHosts.length === 0) config.allowedHosts = [...DEFAULT_CONFIG.allowedHosts];
  config.dataDir = path.resolve(__dirname, String(config.dataDir));
  config.dbPath = path.join(config.dataDir, 'expense.db');
  config.publicDir = path.resolve(__dirname, 'public');
  return config;
}

/**
 * DB ファイル（-wal / -shm 含む）を削除する。存在しないものは無視するが、使用中（EPERM / EBUSY 等）で削除できなければ例外を投げる
 * （サーバ稼働中に --reset-demo を実行したときに「初期化しました」と誤表示しないため）。
 * @param {string} dbPath
 */
export function removeDbFiles(dbPath) {
  for (const suffix of ['', '-wal', '-shm']) {
    const p = dbPath + suffix;
    try {
      fs.rmSync(p, { force: true });
    } catch (e) {
      if (e?.code === 'ENOENT') continue;
      throw new Error(`${p} を削除できません（サーバが起動中の可能性があります。先に停止してください）: ${e?.code ?? e?.message}`);
    }
  }
}

/**
 * ブラウザで URL を開く（Windows: start コマンド）。失敗しても起動は継続する。
 * @param {string} url
 */
export function openBrowser(url) {
  const cmd = process.platform === 'win32' ? `start "" "${url}"`
    : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd, (err) => { if (err) console.warn(`ブラウザを自動起動できませんでした。手動で ${url} を開いてください`); });
}

/**
 * API モジュールを順に動的 import して register(router) を呼ぶ。
 * モジュール自身が存在しない場合は警告して続行（他担当が未完成でも起動できるように）。
 * @param {Router} router
 * @returns {Promise<string[]>} 登録できたモジュール名
 */
async function registerApis(router) {
  const loaded = [];
  for (const name of API_MODULES) {
    const rel = `./src/api/${name}.js`;
    try {
      const m = await import(rel);
      if (typeof m.register !== 'function') {
        console.warn(`警告: ${rel} に register(router) がエクスポートされていません。スキップします`);
        continue;
      }
      m.register(router);
      loaded.push(name);
    } catch (e) {
      const missingSelf = e?.code === 'ERR_MODULE_NOT_FOUND' &&
        new RegExp(`src[\\\\/]api[\\\\/]${name}\\.js`).test(String(e.message ?? '') + String(e.url ?? ''));
      if (missingSelf) {
        console.warn(`警告: ${rel} が未作成のためスキップします（該当 API は 404 になります）`);
        continue;
      }
      throw e;
    }
  }
  return loaded;
}

/**
 * 静的ファイルを配信する（SPEC 11.5）。
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {URL} url
 * @param {object} config
 * @returns {number} ステータス
 */
function serveStatic(req, res, url, config) {
  const notFound = () => {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end('404 Not Found');
    return 404;
  };
  if (req.method !== 'GET' && req.method !== 'HEAD') return notFound();
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); } catch { return notFound(); }
  if (pathname === '/' || pathname === '') pathname = '/index.html';
  if (pathname.includes('\0')) return notFound();
  // "." 始まりのセグメントは拒否
  if (pathname.split('/').some((seg) => seg.startsWith('.'))) return notFound();
  const publicDir = config.publicDir;
  const p = path.resolve(publicDir, '.' + pathname);
  if (!p.startsWith(publicDir + path.sep)) return notFound();
  const mime = MIME[path.extname(p).toLowerCase()];
  if (!mime) return notFound();
  let st;
  try { st = fs.statSync(p); } catch { return notFound(); }
  if (!st.isFile()) return notFound();
  res.writeHead(200, { 'Content-Type': mime, 'Content-Length': st.size, 'Cache-Control': 'no-cache' });
  if (req.method === 'HEAD') { res.end(); return 200; }
  fs.createReadStream(p).pipe(res);
  return 200;
}

/**
 * サーバを起動する。
 * @param {object} [overrides] 設定の上書き（port / host / dataDir / openBrowser / demoMode / log / seedSamples / sessionHours / cookieSecure / allowedHosts）
 * @returns {Promise<{server: import('node:http').Server, db: any, port: number, baseUrl: string, config: object,
 *   router: Router, init: {seeded: boolean, adminPassword: string|null}, close: () => Promise<void>}>}
 */
export async function startServer(overrides = {}) {
  const config = loadConfig(overrides);
  fs.mkdirSync(config.dataDir, { recursive: true });

  const db = openDb(config.dbPath);
  let init;
  try {
    init = await initDatabase(db, { demoMode: config.demoMode, seedSamples: config.seedSamples });
  } catch (e) {
    db.close();
    throw e;
  }

  const router = new Router({ db, tx: db.tx, config, log: config.log });
  const loaded = await registerApis(router);

  const server = http.createServer((req, res) => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('400 Bad Request');
      return;
    }
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      router.handle(req, res, url).catch((e) => {
        console.error(e);
        if (!res.headersSent) sendJson(res, 500, { error: { code: 'INTERNAL', message: 'サーバ内部でエラーが発生しました', details: [] } });
      });
      return;
    }
    const startedAt = Date.now();
    let status;
    if (!isHostAllowed(req.headers.host, config.allowedHosts)) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('400 Bad Host');
      status = 400;
    } else {
      status = serveStatic(req, res, url, config);
    }
    if (config.log) console.log(`${nowIso()} ${req.method} ${url.pathname} ${status} ${Date.now() - startedAt}ms`);
  });
  server.keepAliveTimeout = 5000;

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => { server.off('error', reject); resolve(); });
  }).catch((e) => {
    db.close();
    if (e?.code === 'EADDRINUSE') {
      const err = new Error(`ポート ${config.port} は使用中です。config.json の port を変更してください`);
      err.code = 'EADDRINUSE';
      throw err;
    }
    throw e;
  });

  const port = server.address().port;
  const displayHost = (config.host === '0.0.0.0' || config.host === '::' || config.host === 'localhost') ? 'localhost' : config.host;
  const baseUrl = `http://${displayHost}:${port}`;
  console.log(`READY http://localhost:${port}`);
  if (config.log) console.log(`API モジュール: ${loaded.join(', ') || '(なし)'} / dataDir: ${config.dataDir} / demoMode: ${config.demoMode}`);
  if (config.openBrowser) openBrowser(`http://localhost:${port}`);

  let closed = false;
  /** サーバ停止 → WAL チェックポイント → DB クローズ（複数回呼んでも安全） */
  async function close() {
    if (closed) return;
    closed = true;
    await new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (e) { console.warn('wal_checkpoint に失敗:', e.message); }
    try { db.close(); } catch { /* 既に閉じている */ }
  }

  return { server, db, port, baseUrl, config, router, init, close };
}

/**
 * --reset-demo: DB を削除して再シードし終了する。
 * @returns {Promise<void>}
 */
async function resetDemo() {
  const config = loadConfig();
  fs.mkdirSync(config.dataDir, { recursive: true });
  removeDbFiles(config.dbPath);
  if (fs.existsSync(config.dbPath)) {
    throw new Error(`${config.dbPath} を削除できません（サーバが起動中の可能性があります。先に停止してください）`);
  }
  const db = openDb(config.dbPath);
  let init;
  try {
    init = await initDatabase(db, { demoMode: config.demoMode, seedSamples: config.seedSamples });
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
  if (init?.seeded !== true) throw new Error('既存の DB が残っているため再シードできませんでした（サーバを停止してから再実行してください）');
  console.log(`デモデータを初期化しました: ${config.dbPath}`);
}

/**
 * 直接実行時のエントリ。
 */
async function main() {
  if (process.argv.includes('--reset-demo')) {
    try {
      await resetDemo();
      process.exit(0);
    } catch (e) {
      console.error('初期化に失敗しました:', e.message);
      process.exit(1);
    }
  }
  let app;
  try {
    app = await startServer();
  } catch (e) {
    console.error(e.code === 'EADDRINUSE' ? e.message : `起動に失敗しました: ${e.stack ?? e.message}`);
    process.exit(1);
  }
  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} を受信しました。終了処理を行います…`);
    app.close().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
