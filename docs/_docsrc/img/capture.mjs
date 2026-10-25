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
  { goto: `${base}/?doc=1#/login` }, { waitFor: 'form' }, { shot: '01-login.png' },
  // 申請者 yamada
  login('yamada'), { waitFor: '.nav-link' }, { sleep: 500 }, { shot: '02-dashboard-yamada.png' },
  { goto: '#/reports' }, { waitFor: 'tbody tr' }, { shot: '03-reports-list.png' },
  { goto: '#/reports/3' }, { waitFor: '.stepper' }, { sleep: 300 }, { shot: '04-report-detail-returned.png', fullPage: true },
  { goto: '#/reports/3/edit' }, { waitFor: 'form' }, { sleep: 500 }, { shot: '05-report-edit.png', fullPage: true },
  { goto: '#/reports/new' }, { waitFor: 'form' }, { sleep: 300 }, { shot: '06-report-new.png' },
  { goto: '#/reports/1/edit' }, { waitFor: 'form' }, { sleep: 400 },
  { eval: clickText('.btn', '提出'), print: false }, { sleep: 600 }, ...modalShot('40-submit-route-preview.png'),
  { goto: '#/reports/1' }, { waitFor: '.card' }, { sleep: 400 }, { shot: '41-report-detail-draft.png', fullPage: true },
  { logout: true },
  // ito
  login('ito'), { waitFor: '.nav-link' },
  { goto: '#/reports/4' }, { waitFor: '.stepper' }, { sleep: 300 }, { shot: '07-report-detail-all-mode.png', fullPage: true },
  { goto: '#/reports/10' }, { waitFor: '.stepper' }, { sleep: 300 }, { shot: '42-report-detail-paid.png', fullPage: true },
  { logout: true },
  // 承認者 sato
  login('sato'), { waitFor: '.nav-link' }, { sleep: 500 }, { shot: '43-dashboard-sato.png' },
  { goto: '#/approvals' }, { waitFor: 'tbody tr' }, { sleep: 300 }, { shot: '08-approvals-inbox.png' },
  { eval: clickRowBtn('展示会出張', '承認'), print: false }, ...modalShot('09-approve-modal.png'),
  { eval: clickRowBtn('展示会出張', '差戻し'), print: false }, ...modalShot('44-return-modal.png'),
  { goto: '#/approvals?tab=history' }, { waitFor: 'table' }, { sleep: 500 }, { shot: '45-approvals-history.png' },
  { goto: '#/approvals' }, { waitFor: 'tbody tr' }, { sleep: 300 },
  { eval: clickRowBtn('展示会出張', '開く'), print: false }, { waitFor: '.stepper' }, { sleep: 400 }, { shot: '10-approver-detail.png', fullPage: true },
  { logout: true },
  // 経理 takahashi
  login('takahashi'), { waitFor: '.nav-link' }, { sleep: 500 }, { shot: '11-dashboard-accounting.png' },
  { goto: '#/reports?scope=all' }, { waitFor: 'tbody tr' }, { sleep: 400 }, { shot: '46-reports-list-all.png' },
  { goto: '#/accounting' }, { waitFor: 'tbody tr' }, { sleep: 300 }, { shot: '12-accounting-pending.png' },
  { eval: clickRowBtn('営業部懇親会', '仕訳作成'), print: false }, { waitFor: '.modal' }, { sleep: 300 },
  { eval: clickText('.modal .btn', 'プレビュー'), print: false }, { waitFor: '.modal tbody tr' }, { sleep: 500 }, { shot: '13-journal-create-preview.png', fullPage: true },
  { eval: closeModal, print: false }, { sleep: 300 },
  { goto: '#/accounting?tab=payment' }, { waitFor: 'tbody tr' }, { sleep: 300 }, { shot: '47-accounting-payment.png' },
  { goto: '#/accounting/journals/3' }, { waitFor: 'tbody tr' }, { sleep: 500 }, { shot: '14-journal-draft-edit.png', fullPage: true },
  { goto: '#/accounting/journals/1' }, { waitFor: 'tbody tr' }, { sleep: 400 }, { shot: '15-journal-confirmed.png', fullPage: true },
  { eval: clickText('.btn', '確定取消'), print: false }, ...modalShot('48-journal-cancel-dialog.png'),
  { goto: '#/accounting?tab=journals' }, { waitFor: 'tbody tr' }, { sleep: 300 }, { shot: '16-journal-list.png' },
  { goto: '#/accounting?tab=export' }, { waitFor: 'form' }, { sleep: 300 },
  { eval: clickText('.btn', '対象件数を確認'), print: false }, { sleep: 900 }, { shot: '17-csv-export.png' },
  { logout: true },
  // 管理者 admin
  login('admin'), { waitFor: '.nav-link' }, { sleep: 400 }, { shot: '49-dashboard-admin.png' },
  { eval: `(() => { const b = [...document.querySelectorAll('button.nav-link')].find(x => x.textContent.includes('管理')); b.click(); return 'ok'; })()`, print: false }, { sleep: 400 }, { shot: '50-admin-menu.png' },
  { goto: '#/admin/users' }, { waitFor: 'tbody tr' }, { sleep: 300 }, { shot: '18-admin-users.png' },
  { eval: clickRowBtn('yamada', '編集'), print: false }, { waitFor: '.modal' }, { sleep: 500 }, { shot: '51-admin-user-edit.png', fullPage: true }, { eval: closeModal, print: false }, { sleep: 400 },
  { goto: '#/admin/departments' }, { waitFor: 'tbody tr' }, { sleep: 300 }, { shot: '26-admin-departments.png' },
  { eval: clickText('.btn', '新規作成'), print: false }, ...modalShot('52-admin-department-new.png'),
  { eval: clickRowBtn('営業部', '削除'), print: false }, { sleep: 800 }, ...modalShot('53-admin-in-use.png'),
  { goto: '#/admin/accounts' }, { waitFor: 'tbody tr' }, { sleep: 300 }, { shot: '54-admin-accounts.png' },
  { goto: '#/admin/tax-codes' }, { waitFor: 'tbody tr' }, { sleep: 300 }, { shot: '27-admin-tax-codes.png' },
  { goto: '#/admin/categories' }, { waitFor: 'tbody tr' }, { sleep: 300 }, { shot: '55-admin-categories.png' },
  { goto: '#/admin/payment-methods' }, { waitFor: 'tbody tr' }, { sleep: 300 }, { shot: '56-admin-payment-methods.png' },
  { goto: '#/admin/roles' }, { waitFor: 'tbody tr' }, { sleep: 300 }, { shot: '57-admin-roles.png' },
  { goto: '#/admin/routes' }, { waitFor: 'tbody tr' }, { sleep: 300 }, { shot: '19-admin-routes-list.png' },
  { goto: '#/admin/routes/1' }, { waitFor: '.json-area' }, { sleep: 500 },
  { eval: fillRouteTest, print: false }, { eval: clickText('.btn', 'テスト実行'), print: false }, { waitFor: '[data-test-result] .table-compact' }, { sleep: 500 },
  { shot: '20-admin-route-edit-test.png', fullPage: true },
  { goto: '#/admin/templates' }, { waitFor: 'tbody tr' }, { sleep: 300 }, { shot: '21-admin-templates-list.png' },
  { goto: '#/admin/templates/1' }, { waitFor: '.json-area' }, { sleep: 800 },
  { eval: clickText('.btn', 'プレビュー'), print: false }, { waitFor: '[data-preview-detail] .totals' }, { sleep: 600 },
  { shot: '22-admin-template-edit-preview.png', fullPage: true },
  { eval: `(() => { const b = [...document.querySelectorAll('.btn')].find(x => /^フィルタ/.test(x.textContent.trim())); b.click(); return 'ok'; })()`, print: false }, ...modalShot('58-admin-template-filter.png'),
  { goto: '#/admin/approval-tasks' }, { waitFor: 'tbody tr' }, { sleep: 300 }, { shot: '23-admin-approval-tasks.png' },
  { eval: clickText('.btn', '代理承認'), print: false }, ...modalShot('59-admin-proxy-approve.png'),
  { goto: '#/admin/audit' }, { waitFor: 'tbody tr' }, { sleep: 300 }, { shot: '24-admin-audit.png' },
  { goto: '#/admin/settings' }, { waitFor: 'form' }, { sleep: 300 }, { shot: '25-admin-settings.png' },
  { eval: clickText('.btn', 'バックアップ'), print: false }, { sleep: 1500 }, { shot: '60-admin-backup.png', fullPage: true },
  { goto: '#/account' }, { waitFor: 'form' }, { sleep: 300 }, { shot: '28-account.png' },
  { eval: resetPw }, { sleep: 300 },
  { logout: true },
  login('tanaka', 'Shoki2026pw'), { sleep: 1500 }, { shot: '61-must-change-password.png' },
  { logout: true },
  { goto: `${base}/#/login` }, { waitFor: 'form' }, { eval: failLogin }, { sleep: 800 }, { shot: '62-login-locked.png' },
];

try {
  const files = await runScenario({ baseUrl: base, width: 1280, height: 900, settleMs: 700, debugPort: 9363, steps }, OUT);
  console.log(`${files.length} 枚を ${OUT} に保存しました`);
} finally {
  await app.close();
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
