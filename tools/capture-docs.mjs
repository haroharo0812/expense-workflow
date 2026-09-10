// tools/capture-docs.mjs
// 解説書（docs/解説書.html）用の画面キャプチャを自動取得する。
//   1. デモデータ入りのサーバを一時ディレクトリで in-process 起動（本番の data/ は使わない）
//   2. ヘッドレス Edge（tools/screenshot.mjs）で各ロールの画面を撮影し docs/img/ に保存
//   3. サーバを停止
//
// 使い方:  node --disable-warning=ExperimentalWarning tools/capture-docs.mjs [出力ディレクトリ]
// 追加パッケージ不要（Node 標準 + Windows 標準の Edge）。所要 1〜2 分。

import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { startServer } from '../server.js';
import { runScenario } from './screenshot.mjs';

const OUT = path.resolve(process.argv[2] || path.join(import.meta.dirname, '..', 'docs', 'img'));
const dataDir = mkdtempSync(path.join(tmpdir(), 'ewf-docs-'));

/** 行テキストを含む tbody 行の、指定ラベルのボタンを押す */
const clickRowBtn = (rowText, label) => `(() => {
  const tr = [...document.querySelectorAll('tbody tr')].find(r => r.textContent.includes(${JSON.stringify(rowText)}));
  if (!tr) throw new Error('行なし: ' + ${JSON.stringify(rowText)});
  const b = [...tr.querySelectorAll('.btn, a')].find(x => x.textContent.trim() === ${JSON.stringify(label)});
  if (!b) throw new Error('ボタンなし: ' + ${JSON.stringify(label)});
  b.click(); return 'clicked';
})()`;
/** 指定セレクタの中で、テキストが一致するボタンを押す */
const clickText = (sel, text) => `(() => {
  const b = [...document.querySelectorAll(${JSON.stringify(sel)})].find(x => x.textContent.trim() === ${JSON.stringify(text)});
  if (!b) throw new Error('ボタンなし: ' + ${JSON.stringify(text)});
  b.click(); return 'clicked';
})()`;
/** ルートテスト欄に申請者・金額を入れる（「テスト実行」を含むカード内の最初の select / 数値入力） */
const fillRouteTest = `(() => {
  const card = [...document.querySelectorAll('.card')].find(c => /テスト実行/.test(c.textContent));
  if (!card) throw new Error('テスト実行カードなし');
  const sel = card.querySelector('select');
  const opt = [...sel.options].find(o => /伊藤/.test(o.textContent));
  const sset = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
  sset.call(sel, opt.value); sel.dispatchEvent(new Event('change', { bubbles: true }));
  const num = [...card.querySelectorAll('input')].find(i => i.type === 'text' || i.type === 'number');
  const iset = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  iset.call(num, '150000'); num.dispatchEvent(new Event('input', { bubbles: true })); num.dispatchEvent(new Event('change', { bubbles: true }));
  return 'filled';
})()`;

const app = await startServer({ port: 0, dataDir, openBrowser: false, demoMode: true, log: false });
const base = app.baseUrl;
const login = (id) => ({ login: { id, password: id === 'admin' ? 'admin1234' : 'pass1234' } });

const scenario = {
  baseUrl: base, width: 1280, height: 900, settleMs: 700, debugPort: 9351,
  steps: [
    // --- ログイン画面 ---
    { goto: `${base}/?doc=1#/login` }, { waitFor: 'form' }, { shot: '01-login.png' },

    // --- 申請者（yamada） ---
    login('yamada'), { waitFor: '.nav-link' }, { sleep: 500 }, { shot: '02-dashboard-yamada.png' },
    { goto: '#/reports' }, { waitFor: 'tbody tr' }, { shot: '03-reports-list.png' },
    { goto: '#/reports/3' }, { waitFor: '.stepper' }, { sleep: 300 }, { shot: '04-report-detail-returned.png', fullPage: true },
    { goto: '#/reports/3/edit' }, { waitFor: 'form' }, { sleep: 500 }, { shot: '05-report-edit.png', fullPage: true },
    { goto: '#/reports/new' }, { waitFor: 'form' }, { sleep: 300 }, { shot: '06-report-new.png' },
    { logout: true },

    // --- 申請者（ito）: ALL モード 1/2 のステッパー ---
    login('ito'), { waitFor: '.nav-link' },
    { goto: '#/reports/4' }, { waitFor: '.stepper' }, { sleep: 300 }, { shot: '07-report-detail-all-mode.png', fullPage: true },
    { logout: true },

    // --- 承認者（sato） ---
    login('sato'), { waitFor: '.nav-link' },
    { goto: '#/approvals' }, { waitFor: 'tbody tr' }, { sleep: 300 }, { shot: '08-approvals-inbox.png' },
    { eval: clickRowBtn('展示会出張', '承認'), print: false }, { waitFor: '.modal' }, { sleep: 400 }, { shot: '09-approve-modal.png' },
    { eval: clickText('.modal .btn', 'キャンセル'), print: false }, { sleep: 300 },
    { eval: clickRowBtn('展示会出張', '開く'), print: false }, { waitFor: '.stepper' }, { sleep: 400 }, { shot: '10-approver-detail.png', fullPage: true },
    { logout: true },

    // --- 経理（takahashi） ---
    login('takahashi'), { waitFor: '.nav-link' }, { sleep: 500 }, { shot: '11-dashboard-accounting.png' },
    { goto: '#/accounting' }, { waitFor: 'tbody tr' }, { sleep: 300 }, { shot: '12-accounting-pending.png' },
    { eval: clickRowBtn('営業部懇親会', '仕訳作成'), print: false }, { waitFor: '.modal' }, { sleep: 300 },
    { eval: clickText('.modal .btn', 'プレビュー'), print: false }, { waitFor: '.modal tbody tr' }, { sleep: 500 }, { shot: '13-journal-create-preview.png', fullPage: true },
    { eval: clickText('.modal .btn', 'キャンセル'), print: false }, { sleep: 300 },
    { goto: '#/accounting/journals/3' }, { waitFor: 'tbody tr' }, { sleep: 500 }, { shot: '14-journal-draft-edit.png', fullPage: true },
    { goto: '#/accounting/journals/1' }, { waitFor: 'tbody tr' }, { sleep: 400 }, { shot: '15-journal-confirmed.png', fullPage: true },
    { goto: '#/accounting?tab=journals' }, { waitFor: 'tbody tr' }, { sleep: 300 }, { shot: '16-journal-list.png' },
    { goto: '#/accounting?tab=export' }, { waitFor: 'form' }, { sleep: 300 }, { shot: '17-csv-export.png' },
    { logout: true },

    // --- 管理者（admin） ---
    login('admin'), { waitFor: '.nav-link' },
    { goto: '#/admin/users' }, { waitFor: 'tbody tr' }, { sleep: 300 }, { shot: '18-admin-users.png' },
    { goto: '#/admin/routes' }, { waitFor: 'tbody tr' }, { sleep: 300 }, { shot: '19-admin-routes-list.png' },
    { goto: '#/admin/routes/1' }, { waitFor: '.json-area' }, { sleep: 500 },
    { eval: fillRouteTest, print: false }, { eval: clickText('.btn', 'テスト実行'), print: false }, { waitFor: '[data-test-result] .table-compact' }, { sleep: 500 },
    { shot: '20-admin-route-edit-test.png', fullPage: true },
    { goto: '#/admin/templates' }, { waitFor: 'tbody tr' }, { sleep: 300 }, { shot: '21-admin-templates-list.png' },
    { goto: '#/admin/templates/1' }, { waitFor: '.json-area' }, { sleep: 800 },
    { eval: clickText('.btn', 'プレビュー'), print: false }, { waitFor: '[data-preview-detail] .totals' }, { sleep: 600 },
    { shot: '22-admin-template-edit-preview.png', fullPage: true },
    { goto: '#/admin/approval-tasks' }, { waitFor: 'tbody tr' }, { sleep: 300 }, { shot: '23-admin-approval-tasks.png' },
    { goto: '#/admin/audit' }, { waitFor: 'tbody tr' }, { sleep: 300 }, { shot: '24-admin-audit.png' },
    { goto: '#/admin/settings' }, { waitFor: 'form' }, { sleep: 300 }, { shot: '25-admin-settings.png' },
    { goto: '#/admin/departments' }, { waitFor: 'tbody tr' }, { sleep: 300 }, { shot: '26-admin-departments.png' },
    { goto: '#/admin/tax-codes' }, { waitFor: 'tbody tr' }, { sleep: 300 }, { shot: '27-admin-tax-codes.png' },
    { goto: '#/account' }, { waitFor: 'form' }, { sleep: 300 }, { shot: '28-account.png' },
    { logout: true },
  ],
};

try {
  const files = await runScenario(scenario, OUT);
  console.log(`${files.length} 枚を ${OUT} に保存しました`);
} finally {
  await app.close();
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
