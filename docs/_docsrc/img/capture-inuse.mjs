// 機能説明書用の画面撮影。サーバを一時 DB・ポート 3917 で in-process 起動し、撮影後に停止する（data/ は使わない）。
//   node --disable-warning=ExperimentalWarning docs/_docsrc/img/capture.mjs
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { startServer } from '../../../server.js';
import { runScenario } from '../../../tools/screenshot.mjs';

const OUT = path.resolve(import.meta.dirname);
const dataDir = mkdtempSync(path.join(tmpdir(), 'ewf-fdoc-'));
const J = JSON.stringify;
const clickRowBtn = (rowText, label) => `(() => { const tr = [...document.querySelectorAll('tbody tr')].find(r => r.textContent.includes(${J(rowText)}));
  if (!tr) throw new Error('行なし'); const b = [...tr.querySelectorAll('.btn, a, button')].find(x => x.textContent.trim() === ${J(label)});
  if (!b) throw new Error('ボタンなし: ' + ${J(label)}); b.click(); return 'ok'; })()`;
const clickText = (sel, text) => `(() => { const b = [...document.querySelectorAll(${J(sel)})].find(x => x.textContent.trim() === ${J(text)});
  if (!b) throw new Error('ボタンなし: ' + ${J(text)}); b.click(); return 'ok'; })()`;
const closeModal = `(() => { const ms = [...document.querySelectorAll('.modal')]; const m = ms[ms.length - 1]; if (!m) return false;
  const b = [...m.querySelectorAll('.btn, button')].find(x => /キャンセル|閉じる|^×$/.test(x.textContent.trim())); if (b) { b.click(); return true; }
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return 'esc'; })()`;
const fillRouteTest = `(() => { const card = [...document.querySelectorAll('.card')].find(c => /テスト実行/.test(c.textContent));
  const sel = card.querySelector('select'); const opt = [...sel.options].find(o => /伊藤/.test(o.textContent));
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, opt.value); sel.dispatchEvent(new Event('change', { bubbles: true }));
  const num = [...card.querySelectorAll('input')].find(i => i.type === 'text' || i.type === 'number');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(num, '150000'); num.dispatchEvent(new Event('input', { bubbles: true })); num.dispatchEvent(new Event('change', { bubbles: true })); return 'ok'; })()`;
const failLogin = `(async () => { const f = document.querySelector('form'); const ins = f.querySelectorAll('input');
  const set = (e, v) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(e, v); e.dispatchEvent(new Event('input', { bubbles: true })); };
  for (let i = 0; i < 6; i++) { set(ins[0], 'ito'); set(ins[1], 'wrong-pass-' + i); f.requestSubmit(); await new Promise(r => setTimeout(r, 900)); } return 'ok'; })()`;
const resetPw = `(async () => {
  const h = { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' };
  const list = await (await fetch('/api/admin/users?q=tanaka', { headers: h, credentials: 'same-origin' })).json();
  const u = list.items.find(x => x.login_id === 'tanaka');
  const r = await fetch('/api/admin/users/' + u.id + '/reset-password', { method: 'POST', headers: h, credentials: 'same-origin', body: JSON.stringify({ new_password: 'Shoki2026pw' }) });
  return r.status; })()`;

const app = await startServer({ port: 3917, dataDir, openBrowser: false, demoMode: true, log: false });
const base = app.baseUrl;
const login = (id, password) => ({ login: { id, password: password || (id === 'admin' ? 'admin1234' : 'pass1234') } });
const modalShot = (name) => [{ waitFor: '.modal' }, { sleep: 500 }, { shot: name }, { eval: closeModal, print: false }, { sleep: 400 }];
const only = process.argv[2] ? new RegExp(process.argv[2]) : null;

const steps = [
  login('admin'), { waitFor: '.nav-link' },
  { goto: '#/admin/departments' }, { waitFor: 'tbody tr' }, { sleep: 300 },
  { eval: clickRowBtn('営業部', '削除'), print: false }, { waitFor: '.modal' }, { sleep: 400 },
  { eval: clickText('.modal .btn', '削除'), print: false }, { sleep: 1200 }, { waitFor: '.modal' }, { sleep: 400 }, { shot: '53b-admin-in-use-result.png' },
];
try {
  const files = await runScenario({ baseUrl: base, width: 1280, height: 900, settleMs: 700, debugPort: 9363, steps }, OUT);
  console.log(`${files.length} 枚を ${OUT} に保存しました`);
} finally {
  await app.close();
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
