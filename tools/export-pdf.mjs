// tools/export-pdf.mjs
// docs 配下の HTML（設計書・解説書）を PDF に変換する。追加ソフト不要。
//   1. 対象 HTML のあるフォルダをローカル HTTP（127.0.0.1 の空きポート）で配信
//   2. Windows 標準の Microsoft Edge をヘッドレス起動し、DevTools Protocol の Page.printToPDF で印刷
//   3. 同じフォルダに同名の .pdf を保存
//
// 使い方:
//   node --disable-warning=ExperimentalWarning tools/export-pdf.mjs docs/設計書.html docs/解説書.html
//   環境変数 EDGE_PATH で msedge.exe の場所を上書き可。

import http from 'node:http';
import { existsSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { Cdp, launchEdge, shutdownEdge } from './screenshot.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** フォルダを配信する最小の静的サーバ（ローカル限定・一時利用） */
function serveDir(rootDir) {
  const root = path.resolve(rootDir);
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent((req.url || '/').split('?')[0]);
    const file = path.resolve(root, '.' + rel);
    if (!file.startsWith(root + path.sep) || !existsSync(file) || statSync(file).isDirectory()) { res.statusCode = 404; res.end('not found'); return; }
    res.setHeader('Content-Type', MIME[path.extname(file).toLowerCase()] || 'application/octet-stream');
    res.end(readFileSync(file));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

async function exportOne(htmlPath, debugPort) {
  const html = path.resolve(htmlPath);
  const pdf = html.replace(/\.html?$/i, '') + '.pdf';
  const dir = path.dirname(html);
  const { server, port } = await serveDir(dir);
  let edge = null;
  try {
    edge = await launchEdge(debugPort, 1280, 900);
    const cdp = new Cdp(edge.wsUrl);
    await cdp.ready;
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    const loaded = cdp.once('Page.loadEventFired');
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/${encodeURIComponent(path.basename(html))}` });
    await Promise.race([loaded, sleep(15000)]);
    // 画像の読み込み完了とフォント描画の安定を待つ
    await cdp.eval(`Promise.all([...document.images].map(i => i.complete ? null : new Promise(r => { i.onload = i.onerror = r; }))).then(() => document.fonts ? document.fonts.ready : null).then(() => 'ready')`);
    await sleep(500);
    const { data } = await cdp.send('Page.printToPDF', {
      printBackground: true, preferCSSPageSize: true, displayHeaderFooter: false,
      transferMode: 'ReturnAsBase64',
    });
    writeFileSync(pdf, Buffer.from(data, 'base64'));
    cdp.close();
    const size = statSync(pdf).size;
    console.log(`作成: ${pdf}（${(size / 1024).toFixed(0)} KB）`);
    return true;
  } finally {
    if (edge) await shutdownEdge(debugPort, edge.child, edge.userDataDir);
    server.close();
  }
}

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error('使い方: node tools/export-pdf.mjs <HTMLファイル>...');
  process.exit(1);
}
let failed = 0;
let debugPort = 9361;
for (const f of files) {
  if (!existsSync(f)) { console.error(`見つかりません: ${f}`); failed++; continue; }
  try {
    await exportOne(f, debugPort++);
  } catch (e) {
    console.error(`失敗: ${f}: ${e.message}`);
    failed++;
  }
}
process.exit(failed ? 1 : 0);
