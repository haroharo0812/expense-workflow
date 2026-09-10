// tools/screenshot.mjs
// 解説書用の画面キャプチャを、追加パッケージなしで自動取得するツール。
// Windows 標準の Microsoft Edge をヘッドレス起動し、DevTools Protocol（CDP）を
// Node.js 標準の WebSocket で操作して PNG を保存する。
//
// 使い方:
//   node --disable-warning=ExperimentalWarning tools/screenshot.mjs <シナリオJSON> [出力ディレクトリ]
//
// シナリオ JSON の形:
//   { "baseUrl": "http://localhost:8787", "width": 1280, "height": 900,
//     "steps": [
//       { "login": { "id": "yamada", "password": "pass1234" } },
//       { "goto": "#/reports" }, { "waitFor": "table" }, { "shot": "reports-list.png" },
//       { "click": "button.primary" }, { "eval": "document.title" }, { "sleep": 500 },
//       { "logout": true }
//     ] }
//
// - サーバ（node server.js）は別途起動しておくこと。
// - Edge の場所は既定パスを探す。環境変数 EDGE_PATH で上書き可。

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const EDGE_CANDIDATES = [
  process.env.EDGE_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean);

function findEdge() {
  const p = EDGE_CANDIDATES.find((c) => existsSync(c));
  if (!p) throw new Error('Microsoft Edge が見つかりません。環境変数 EDGE_PATH で msedge.exe の場所を指定してください。');
  return p;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** CDP セッション（1 ページ分） */
export class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', (e) => reject(new Error('CDP 接続に失敗: ' + (e.message || ''))));
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
      } else if (msg.method && this.listeners.has(msg.method)) {
        for (const fn of this.listeners.get(msg.method)) fn(msg.params);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }
  once(method) {
    return new Promise((resolve) => {
      const fn = (p) => { this.listeners.set(method, this.listeners.get(method).filter((f) => f !== fn)); resolve(p); };
      this.on(method, fn);
    });
  }
  /** ページ内で式を評価して値を返す（await 可） */
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('ページ内エラー: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  }
  /** セレクタが現れるまで待つ（最大 timeout ms） */
  async waitFor(selector, timeout = 10000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const found = await this.eval(`!!document.querySelector(${JSON.stringify(selector)})`);
      if (found) return true;
      await sleep(100);
    }
    throw new Error(`要素が見つかりません: ${selector}`);
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

export async function launchEdge(port, width, height) {
  const userDataDir = path.join(tmpdir(), `ewf-shot-${process.pid}`);
  const args = [
    '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${userDataDir}`,
    `--window-size=${width},${height}`, '--no-first-run', '--no-default-browser-check',
    '--disable-gpu', '--hide-scrollbars', '--lang=ja-JP', 'about:blank',
  ];
  const child = spawn(findEdge(), args, { stdio: 'ignore' });
  // DevTools エンドポイントが開くまで待つ
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await res.json();
      const page = list.find((t) => t.type === 'page');
      if (page) return { child, userDataDir, wsUrl: page.webSocketDebuggerUrl };
    } catch { /* まだ起動中 */ }
    await sleep(200);
  }
  killTree(child);
  throw new Error('Edge の DevTools エンドポイントに接続できません');
}

export async function runScenario(scenario, outDir) {
  const width = scenario.width || 1280;
  const height = scenario.height || 900;
  const port = scenario.debugPort || 9333;
  mkdirSync(outDir, { recursive: true });
  const { child, userDataDir, wsUrl } = await launchEdge(port, width, height);
  const cdp = new Cdp(wsUrl);
  const saved = [];
  try {
    await cdp.ready;
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    const base = scenario.baseUrl.replace(/\/$/, '');

    const navigate = async (url) => {
      const loaded = cdp.once('Page.loadEventFired');
      await cdp.send('Page.navigate', { url });
      await Promise.race([loaded, sleep(8000)]);
      await sleep(scenario.settleMs ?? 400);
    };

    for (const step of scenario.steps) {
      if (step.login) {
        // ログイン画面を経由せず API で直接ログインし、以後の画面遷移で Cookie を使う
        await navigate(`${base}/#/login`);
        const status = await cdp.eval(`fetch('/api/auth/login', { method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: JSON.stringify(${JSON.stringify({ login_id: step.login.id, password: step.login.password })}) }).then(r => r.status)`);
        if (status !== 200) throw new Error(`ログイン失敗: ${step.login.id} (HTTP ${status})`);
        // hash だけの遷移では SPA が再起動しない（ログイン画面のまま）ため、クエリを変えて完全に再読込する
        await navigate(`${base}/?session=${encodeURIComponent(step.login.id)}#/`);
      } else if (step.logout) {
        await cdp.eval(`fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin', headers: { 'X-Requested-With': 'fetch' } }).then(r => r.status)`);
        await navigate(`${base}/?logout=1#/login`);
      } else if (step.goto) {
        const target = step.goto.startsWith('http') ? step.goto : `${base}/${step.goto.replace(/^\//, '')}`;
        // 同一ページ内の hash 遷移は load イベントが来ないため、hash を書き換えて待つ
        const current = await cdp.eval('location.href');
        if (current.split('#')[0] === target.split('#')[0] && target.includes('#')) {
          await cdp.eval(`location.hash = ${JSON.stringify(target.slice(target.indexOf('#')))}`);
          await sleep(scenario.settleMs ?? 400);
        } else {
          await navigate(target);
        }
      } else if (step.waitFor) {
        await cdp.waitFor(step.waitFor, step.timeout || 10000);
      } else if (step.click) {
        await cdp.eval(`(() => { const e = document.querySelector(${JSON.stringify(step.click)}); if (!e) throw new Error('click 対象なし: ${step.click}'); e.click(); return true; })()`);
        await sleep(step.after ?? 400);
      } else if (step.type) {
        // { type: { selector, value } } 入力欄へ値を設定して input/change を発火
        await cdp.eval(`(() => { const e = document.querySelector(${JSON.stringify(step.type.selector)}); if (!e) throw new Error('type 対象なし');
          const setter = Object.getOwnPropertyDescriptor(e.__proto__, 'value')?.set; setter ? setter.call(e, ${JSON.stringify(step.type.value)}) : (e.value = ${JSON.stringify(step.type.value)});
          e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
      } else if (step.eval) {
        const v = await cdp.eval(step.eval);
        if (step.print !== false) console.log('eval:', JSON.stringify(v));
      } else if (step.sleep) {
        await sleep(step.sleep);
      } else if (step.shot) {
        if (step.fullPage) {
          const metrics = await cdp.send('Page.getLayoutMetrics');
          const h = Math.ceil(metrics.cssContentSize?.height || metrics.contentSize.height);
          await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: Math.min(h, 4000), deviceScaleFactor: 1, mobile: false });
          await sleep(200);
        }
        const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: !!step.fullPage });
        if (step.fullPage) await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
        const file = path.join(outDir, step.shot);
        writeFileSync(file, Buffer.from(data, 'base64'));
        saved.push(file);
        console.log('saved:', file);
      }
    }
  } finally {
    cdp.close();
    await shutdownEdge(port, child, userDataDir);
    try { rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  return saved;
}

/**
 * Edge を確実に終了させる。
 * Windows の msedge.exe はランチャーが即座に終了して実体が親から外れるため、
 * (1) CDP の Browser.close で正常終了を試み、(2) user-data-dir 名を手掛かりに残存プロセスを掃除する。
 */
export async function shutdownEdge(port, child, userDataDir) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`);
    const { webSocketDebuggerUrl } = await res.json();
    const ws = new WebSocket(webSocketDebuggerUrl);
    await new Promise((resolve) => { ws.addEventListener('open', resolve); ws.addEventListener('error', resolve); });
    ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
    await sleep(800);
    try { ws.close(); } catch { /* ignore */ }
  } catch { /* 既に終了している */ }
  killTree(child);
  if (process.platform === 'win32') {
    // user-data-dir を含むコマンドラインの msedge.exe をすべて終了（ランチャー終了後の孤児対策）
    const marker = path.basename(userDataDir);
    const ps = `Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*${marker}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
    spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'ignore', timeout: 20000 });
  }
  await sleep(300);
}

/** 起動直後のランチャープロセスが生きていればツリーごと終了させる */
function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' });
  } else {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }
}

// 直接実行時
if (process.argv[1] && import.meta.url === new URL(`file:///${process.argv[1].replace(/\\/g, '/')}`).href) {
  const [scenarioPath, outDir = 'docs/img'] = process.argv.slice(2);
  if (!scenarioPath) {
    console.error('使い方: node tools/screenshot.mjs <シナリオJSON> [出力ディレクトリ]');
    process.exit(1);
  }
  const scenario = JSON.parse(readFileSync(scenarioPath, 'utf8'));
  runScenario(scenario, outDir).then((files) => {
    console.log(`${files.length} 枚保存しました`);
  }).catch((e) => { console.error(e.message); process.exit(1); });
}
