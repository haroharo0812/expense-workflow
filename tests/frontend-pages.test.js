/**
 * tests/frontend-pages.test.js — 画面モジュール（public/js）の動作テスト（最小 DOM シム + in-process サーバ）
 *
 *   tests/frontend-dom.js のシムで document / window を用意し、public/js/app.js を読み込んで実際のルータ（dispatch）経由で
 *   ページを描画する。API は startTestServer()（port 0・一時 dataDir・デモマスタ + サンプル申請 12 件）へ Cookie ジャー付きで流す。
 *
 *   対象（レビュー指摘の修正）:
 *     FE-03  申請作成/編集の明細グリッドが 1 明細 = 2 段構成（上段 8 列 + 下段）で、行操作・合計・422 の紐付けが保たれる
 *     FE-01  無効化された負担部門を持つ明細は選択状態を保持し、保存はサーバの 422 で止まる（黙って所属部門へ差し替わらない）
 *     FE-07  無効化された経費区分は「名称（無効）」で表示され、初期表示から項目エラーが付く
 *     FE-02  保存の多重送信ガード（保存直後の提出 / Enter 連打で下書きが重複しない）
 *     FE-05  経理「仕訳待ち / 支払待ち」の承認日・仕訳日は YYYY/MM/DD
 *     ACC-4  仕訳詳細で税区分を変えても、仮払消費税行の税計算区分（対象外）が別記に変わらない
 *     FE-06  ルート遷移時に開いているモーダルを閉じる
 *     FE-04  ctx.isCurrent が渡り、古いディスパッチの setTitle / 編集画面の強制遷移が漏れない
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { makeClient, startTestServer } from './helpers.js';
import { installFakeDom, clickButton, findButton, setInput, tick, topModal, text, toasts, waitFor } from './frontend-dom.js';

const ROOT = 'file:///C:/Users/HideoA/Desktop/Calude/expense-workflow/public/js/';
const APP_NAME = '経費精算ワークフロー';

let srv;
let document;
let ui;
let api;
let store;
let app;
const realFetch = globalThis.fetch;
/** 画面側の Cookie ジャーと fetch フック */
const jar = { cookie: '' };
const hooks = { delay: null };

/* ---------------- ヘルパ ---------------- */

async function loginAs(login, pw = 'pass1234') {
  jar.cookie = '';
  const r = await fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' }, body: JSON.stringify({ login_id: login, password: pw }) });
  assert.equal(r.status, 200, 'login ' + login);
  store.clearAll();
  store.setUser(await api.get('/auth/me'));
  await store.loadMasters({ force: true });
}

/** hash を設定してルータ経由で描画し、ページ要素を返す */
async function go(hash) {
  globalThis.location.hash = hash;
  await app.router.refresh();
  return document.querySelector('#view').querySelector('.page');
}

const gridRows = (root) => root.querySelectorAll('tr').filter((tr) => tr.dataset.lineKey !== undefined);
const detailOf = (tr) => tr.nextSibling;
/** 上段 tr から名前で項目を探す（下段も見る） */
function fieldOf(row, name) {
  let f = row.querySelector(`[data-field="${name}"]`);
  if (!f && row.dataset && row.dataset.lineKey !== undefined && detailOf(row)) f = detailOf(row).querySelector(`[data-field="${name}"]`);
  return f;
}
const inputOf = (row, name) => fieldOf(row, name).querySelector('input, select, textarea');
const errOf = (row, name) => text(fieldOf(row, name).querySelector('.field-error'));
const optionLabel = (select, value) => { const o = select.options.find((x) => x.value === String(value)); return o ? o.textContent : null; };
const masterByCode = (list, code) => list.find((x) => x.code === code);

/* ---------------- 起動・終了 ---------------- */

before(async () => {
  document = installFakeDom();
  srv = await startTestServer();
  const baseUrl = srv.baseUrl;
  globalThis.fetch = async (url, init = {}) => {
    // 絶対 URL（makeClient など画面以外の呼び出し）はそのまま通す。画面（api.js）は '/api/...' の相対パスで呼ぶ
    if (String(url).startsWith('http')) return realFetch(url, init);
    const u = baseUrl + String(url);
    const headers = { ...(init.headers || {}) };
    if (jar.cookie) headers.Cookie = jar.cookie;
    if (hooks.delay) { const ms = hooks.delay(u, init); if (ms) await tick(ms); }
    const res = await realFetch(u, { ...init, headers, redirect: 'manual' });
    const sc = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const c of sc) { if (/max-age=0/i.test(c)) jar.cookie = ''; else jar.cookie = c.split(';')[0]; }
    return res;
  };
  ui = await import(`${ROOT}core/ui.js`);
  ({ api } = await import(`${ROOT}core/api.js`));
  store = await import(`${ROOT}core/store.js`);
  ({ app } = await import(`${ROOT}app.js`));      // 読み込みで boot() が走る（未ログイン → ログイン画面へ）
  await waitFor(() => document.querySelector('.app-header-inner'), 'boot');
});

after(async () => {
  globalThis.fetch = realFetch;
  if (srv) await srv.close();
});

/* ============================================================
   store.toOptions（無効値の保持）
   ============================================================ */
describe('store.toOptions: includeValue / includeLabel', () => {
  test('list に無い includeValue は「includeLabel（無効）」として末尾に補われ、list にある値は重複しない', async () => {
    const list = [{ id: 1, name: 'A' }, { id: 2, name: 'B', is_active: 0 }];
    assert.deepEqual(store.toOptions(list, { includeValue: 9, includeLabel: '品質保証部' }).map((o) => [o.value, o.label]), [[1, 'A'], [9, '品質保証部（無効）']]);
    assert.deepEqual(store.toOptions(list, { includeValue: 9 }).map((o) => o.label), ['A', '#9（無効）']);
    assert.deepEqual(store.toOptions(list, { includeValue: 2 }).map((o) => o.label), ['A', 'B（無効）']);
    assert.deepEqual(store.toOptions(list, { includeValue: 1, includeLabel: 'X' }).map((o) => o.label), ['A']);
    assert.deepEqual(store.toOptions(list, { includeValue: null, includeLabel: 'X' }).map((o) => o.label), ['A']);
  });
});

/* ============================================================
   FE-03: 明細グリッドの 2 段構成
   ============================================================ */
describe('申請作成/編集: 明細グリッドの 2 段構成（FE-03）', () => {
  let page;
  before(async () => {
    await loginAs('yamada');
    page = await go('#/reports/new');
  });

  test('上段は # / 日付 / 経費区分 / 支払方法 / 税区分 / 金額 / 税額 / 操作の 8 列、下段に負担部門・適格請求書・支払先・摘要・インボイス登録番号・行複製', () => {
    const grid = page.querySelector('.line-grid');
    assert.ok(grid, '.line-grid');
    const ths = grid.querySelector('thead').querySelectorAll('th').map((th) => th.textContent);
    assert.deepEqual(ths, ['#', '日付', '経費区分', '支払方法', '税区分', '金額（税込）', '税額', '']);
    const rows = gridRows(page);
    assert.equal(rows.length, 1);
    const main = rows[0];
    const detail = detailOf(main);
    assert.ok(main.classList.contains('line-main'));
    assert.ok(detail && detail.classList.contains('line-detail'), '下段 tr.line-detail が上段の直後にある');
    assert.equal(detail.dataset.lineDetail, main.dataset.lineKey);
    assert.equal(main.querySelectorAll('td').length, 8);
    for (const n of ['expense_date', 'category_id', 'payment_method_id', 'tax_code', 'amount', 'tax_amount']) assert.ok(main.querySelector(`[data-field="${n}"]`), `上段に ${n}`);
    assert.ok(findButton(main, '削除'), '上段に削除');
    for (const n of ['department_id', 'has_qualified_invoice', 'payee', 'description', 'invoice_no']) assert.ok(detail.querySelector(`[data-field="${n}"]`), `下段に ${n}`);
    assert.ok(findButton(detail, '行複製'), '下段に行複製');
    assert.equal(detail.querySelectorAll('td')[1].getAttribute('colSpan'), '7');
    const labels = detail.querySelectorAll('.field-label').map((l) => l.textContent);
    assert.deepEqual(labels, ['負担部門', '支払先', '摘要', 'インボイス登録番号']);
    assert.ok(text(detail).includes('適格請求書あり'));
    assert.equal(inputOf(main, 'department_id').value, String(store.getUser().department_id), '負担部門の既定は自部門');
  });

  test('行追加・行複製・削除で上段/下段が対で増減し、行番号と合計が更新される', async () => {
    const cats = store.getMasters().categories;
    let rows = gridRows(page);
    setInput(inputOf(rows[0], 'category_id'), String(masterByCode(cats, 'TRAVEL').id), { input: false });
    assert.equal(inputOf(rows[0], 'tax_code').value, 'T10', '区分選択で税区分が既定に');
    setInput(inputOf(rows[0], 'amount'), '10000');
    assert.equal(inputOf(rows[0], 'tax_amount').value, '909');
    await clickButton(page, '行追加');
    rows = gridRows(page);
    assert.equal(rows.length, 2);
    setInput(inputOf(rows[1], 'category_id'), String(masterByCode(cats, 'MEETING').id), { input: false });
    setInput(inputOf(rows[1], 'amount'), '5000');
    setInput(inputOf(rows[1], 'payee'), '会議室');
    assert.deepEqual(page.querySelectorAll('.totals-value').map(text), ['15,000', '1,363', '13,637']);
    await clickButton(detailOf(rows[1]), '行複製');
    rows = gridRows(page);
    assert.equal(rows.length, 3);
    assert.equal(inputOf(rows[2], 'amount').value, '5,000');
    assert.equal(inputOf(rows[2], 'payee').value, '会議室', '下段の値も複製される');
    assert.deepEqual(rows.map((r) => text(r.querySelector('td'))), ['1', '2', '3']);
    // tbody は 上段/下段 の交互
    const trs = page.querySelector('.line-grid').querySelector('tbody').querySelectorAll('tr');
    assert.deepEqual(trs.map((tr) => tr.className), ['line-main', 'line-detail', 'line-main', 'line-detail', 'line-main', 'line-detail']);
    await clickButton(rows[2], '削除');
    rows = gridRows(page);
    assert.equal(rows.length, 2);
    assert.equal(page.querySelector('.line-grid').querySelector('tbody').querySelectorAll('tr').length, 4);
    assert.deepEqual(page.querySelectorAll('.totals-value').map(text), ['15,000', '1,363', '13,637']);
    // 全削除で空状態（colSpan 8）
    await clickButton(rows[1], '削除');
    await clickButton(rows[0], '削除');
    const empty = page.querySelector('.table-empty');
    assert.ok(empty);
    assert.equal(empty.querySelector('td').getAttribute('colSpan'), '8');
  });

  test('クライアント検証（下段のインボイス番号）とサーバ 422（上段の税額）が該当項目へ紐付く', async () => {
    page = await go('#/reports/new');
    const cats = store.getMasters().categories;
    setInput(inputOf(page, 'title'), 'FE03 422 紐付け');
    const row = gridRows(page)[0];
    setInput(inputOf(row, 'category_id'), String(masterByCode(cats, 'TRAVEL').id), { input: false });
    setInput(inputOf(row, 'amount'), '10000');
    setInput(inputOf(row, 'invoice_no'), 'X123', { input: false });
    assert.equal(errOf(row, 'invoice_no'), 'T + 13 桁の数字で入力してください');
    setInput(inputOf(row, 'invoice_no'), 'T1234567890123', { input: false });
    assert.equal(errOf(row, 'invoice_no'), '');
    setInput(inputOf(row, 'tax_amount'), '20000', { input: false });   // 金額を超える税額 → サーバ 422 lines[0].tax_amount
    await clickButton(page, '保存');
    await waitFor(() => errOf(row, 'tax_amount') !== '', '422 → tax_amount');
    assert.ok(errOf(row, 'tax_amount').includes('金額以下'), errOf(row, 'tax_amount'));
    const list = await api.get('/reports', { scope: 'mine', status: 'DRAFT', limit: 50 });
    assert.equal(list.items.filter((i) => i.title === 'FE03 422 紐付け').length, 0, '422 なので作成されない');
  });
});

/* ============================================================
   FE-01 / FE-07: 無効化されたマスタの保持
   ============================================================ */
describe('申請編集: 無効化されたマスタを持つ明細（FE-01 / FE-07）', () => {
  let admin;
  let yam;
  let qaId;
  let draftA;
  let draftB;
  let catX;
  let catTravel;

  before(async () => {
    admin = makeClient(srv.baseUrl); await admin.login('admin', 'admin1234');
    yam = makeClient(srv.baseUrl); await yam.login('yamada');
    const masters = (await yam.get('/api/masters')).json;
    catTravel = masterByCode(masters.categories, 'TRAVEL');
    catX = masterByCode(masters.categories, 'MISC');
    const pmCash = masterByCode(masters.payment_methods, 'CASH');
    const today = ui.todayInputDate();
    const qa = await admin.post('/api/admin/departments', { code: 'QAX', name: '品質保証部', parent_id: null, manager_user_id: null, sort_order: 99, is_active: 1 });
    assert.equal(qa.status, 201, qa.text);
    qaId = qa.json.id;
    draftA = (await yam.post('/api/reports', {
      title: 'FE01 負担部門=QAX', purpose: null,
      lines: [{ expense_date: today, category_id: catTravel.id, payment_method_id: pmCash.id, tax_code: 'T10', department_id: qaId, amount: 10000, has_qualified_invoice: 1, payee: 'JR', description: '往復' }],
    })).json;
    assert.equal(draftA.lines[0].department_id, qaId);
    draftB = (await yam.post('/api/reports', {
      title: 'FE07 経費区分=無効化予定', purpose: null,
      lines: [
        { expense_date: today, category_id: catTravel.id, payment_method_id: pmCash.id, tax_code: 'T10', amount: 3000, has_qualified_invoice: 1 },
        { expense_date: today, category_id: catX.id, payment_method_id: pmCash.id, tax_code: 'T10', amount: 5000, has_qualified_invoice: 1, payee: 'XYZ' },
      ],
    })).json;
    const d1 = await admin.put(`/api/admin/departments/${qaId}`, { is_active: 0 });
    assert.equal(d1.status, 200, d1.text);
    const c1 = await admin.put(`/api/admin/categories/${catX.id}`, { is_active: 0 });
    assert.equal(c1.status, 200, c1.text);
    // 無効化後にログインした利用者と同じ状態（マスタキャッシュに無効行が無い）
    await loginAs('yamada');
    assert.equal(store.department(qaId), null);
    assert.equal(store.category(catX.id), null);
  });

  test('FE-01: 無効化された負担部門は「名称（無効）」で選択状態を保持し、保存はサーバ 422 で止まる（所属部門へ差し替わらない）', async () => {
    const page = await go(`#/reports/${draftA.id}/edit`);
    assert.ok(page.querySelectorAll('.banner-title').some((b) => b.textContent === '無効化されたマスタを含みます'), 'バナー');
    const row = gridRows(page)[0];
    const dept = inputOf(row, 'department_id');
    assert.equal(dept.value, String(qaId), 'select が空にならない');
    assert.equal(optionLabel(dept, qaId), '品質保証部（無効）');
    assert.equal(errOf(row, 'department_id'), '無効化されています。変更してください', '初期表示から項目エラー');
    await clickButton(page, '保存');
    await waitFor(() => errOf(row, 'department_id').includes('品質保証部'), 'サーバ 422 → department_id');
    assert.equal(errOf(row, 'department_id'), '部門「品質保証部」は無効化されています');
    assert.ok(!toasts().includes('保存しました'));
    const after1 = (await yam.get(`/api/reports/${draftA.id}`)).json;
    assert.equal(after1.version, draftA.version, '保存されていない');
    assert.equal(after1.lines[0].department_id, qaId, '負担部門は変わらない');
    // 有効な部門へ変更すると保存できる
    setInput(dept, String(store.getUser().department_id), { input: false });
    assert.equal(errOf(row, 'department_id'), '');
    await clickButton(page, '保存');
    await waitFor(() => toasts().includes('保存しました'), '保存');
    const after2 = (await yam.get(`/api/reports/${draftA.id}`)).json;
    assert.equal(after2.lines[0].department_id, store.getUser().department_id);
  });

  test('FE-07: 無効化された経費区分は「名称（無効）」で表示され初期エラー付き。税額は維持され、変更すれば保存できる', async () => {
    const page = await go(`#/reports/${draftB.id}/edit`);
    assert.ok(page.querySelectorAll('.banner-title').some((b) => b.textContent === '無効化されたマスタを含みます'));
    const rows = gridRows(page);
    assert.equal(errOf(rows[0], 'category_id'), '', '1 行目は有効');
    const cat = inputOf(rows[1], 'category_id');
    assert.equal(cat.value, String(catX.id));
    assert.equal(optionLabel(cat, catX.id), `${catX.name}（無効）`);
    assert.equal(errOf(rows[1], 'category_id'), '無効化されています。変更してください');
    assert.equal(inputOf(rows[1], 'tax_amount').value, '454', '税区分 T10 は有効なので税額はそのまま');
    await clickButton(page, '保存');
    await waitFor(() => errOf(rows[1], 'category_id').includes(catX.name), 'サーバ 422 → category_id');
    assert.equal(errOf(rows[1], 'category_id'), `経費区分「${catX.name}」は無効化されています`);
    assert.equal(errOf(rows[0], 'category_id'), '');
    setInput(cat, String(catTravel.id), { input: false });
    assert.equal(errOf(rows[1], 'category_id'), '', '変更でエラーが消える');
    await clickButton(page, '保存');
    await waitFor(() => toasts().includes('保存しました'), '保存');
    const after1 = (await yam.get(`/api/reports/${draftB.id}`)).json;
    assert.equal(after1.lines[1].category_id, catTravel.id);
    assert.equal(after1.version, draftB.version + 1);
  });
});

/* ============================================================
   FE-02: 保存の多重送信ガード
   ============================================================ */
describe('申請作成: 保存の多重送信ガード（FE-02）', () => {
  async function fillNew(title, amount) {
    const page = await go('#/reports/new');
    setInput(inputOf(page, 'title'), title);
    const row = gridRows(page)[0];
    setInput(inputOf(row, 'category_id'), String(masterByCode(store.getMasters().categories, 'TRAVEL').id), { input: false });
    setInput(inputOf(row, 'amount'), String(amount));
    return page;
  }
  const draftsByTitle = async (title) => (await api.get('/reports', { scope: 'mine', status: 'DRAFT', limit: 50 })).items.filter((i) => i.title === title).map((i) => i.id);

  before(async () => { await loginAs('yamada'); });

  test('「保存」直後の「提出」は同じ保存に合流し、下書きは 1 件だけ作成される（両ボタンは保存中に無効化）', async () => {
    const page = await fillNew('FE02 保存→提出', 1200);
    const saveBtn = findButton(page, '保存');
    const submitBtn = findButton(page, '提出');
    saveBtn.click();
    assert.ok(saveBtn.disabled && submitBtn.disabled, '保存中は保存・提出とも無効');
    submitBtn.click();   // 無効化されているので何もしない（is-busy / disabled ガード）
    await waitFor(() => /^#\/reports\/\d+\/edit$/.test(globalThis.location.hash), 'navigate');
    await tick(300);
    const ids = await draftsByTitle('FE02 保存→提出');
    assert.equal(ids.length, 1, JSON.stringify(ids));
    assert.equal(globalThis.location.hash, `#/reports/${ids[0]}/edit`);
    assert.ok(!saveBtn.disabled && !submitBtn.disabled, '保存完了後は再度押せる');
  });

  test('「提出」直後の「保存」/ 件名欄 Enter は無視され、提出フロー（下書き 1 件 + 承認ルート確認）だけが進む', async () => {
    const page = await fillNew('FE02 提出→保存', 1300);
    const saveBtn = findButton(page, '保存');
    const submitBtn = findButton(page, '提出');
    const savedToastsBefore = toasts().filter((t) => t === '保存しました').length;   // 前テストのトーストが残っていることがある
    submitBtn.click();
    assert.ok(saveBtn.disabled && submitBtn.disabled, '提出の保存中は保存・提出とも無効');
    saveBtn.click();
    page.querySelector('form').dispatchEvent({ type: 'submit' });   // 件名欄の Enter 相当（保存中は何もしない）
    await waitFor(() => topModal(), 'preview modal');
    await tick(200);
    const ids = await draftsByTitle('FE02 提出→保存');
    assert.equal(ids.length, 1, JSON.stringify(ids));
    assert.ok(text(topModal()).includes('承認ルートの確認'));
    assert.equal(toasts().filter((t) => t === '保存しました').length, savedToastsBefore, '提出経由の保存は silent（保存ボタン / Enter の保存は走らない）');
    await clickButton(topModal(), 'キャンセル');
    await waitFor(() => globalThis.location.hash === `#/reports/${ids[0]}/edit`, 'navigate to edit');
    await tick(300);
    assert.equal(topModal(), null);
    assert.ok(toasts().includes('下書きとして保存しました'));
    assert.equal((await draftsByTitle('FE02 提出→保存')).length, 1);
  });

  test('件名欄の Enter 連打（submit 2 回）でも下書きは 1 件', async () => {
    const page = await fillNew('FE02 Enter x2', 1400);
    const form = page.querySelector('form');
    form.dispatchEvent({ type: 'submit' });
    form.dispatchEvent({ type: 'submit' });
    await waitFor(() => /^#\/reports\/\d+\/edit$/.test(globalThis.location.hash), 'navigate');
    await tick(300);
    const ids = await draftsByTitle('FE02 Enter x2');
    assert.equal(ids.length, 1, JSON.stringify(ids));
    assert.equal(toasts().filter((t) => t === '保存しました').length >= 1, true);
  });
});

/* ============================================================
   FE-05: 経理 仕訳待ち / 支払待ち の日付列
   ============================================================ */
describe('経理: 仕訳待ち / 支払待ちの日付列（FE-05）', () => {
  before(async () => { await loginAs('takahashi'); });

  const dateCells = (page, label) => {
    const tbl = page.querySelector('.tab-panel').querySelector('table');
    const idx = tbl.querySelector('thead').querySelectorAll('th').findIndex((th) => th.textContent === label);
    assert.ok(idx >= 0, `${label} 列`);
    return tbl.querySelector('tbody').querySelectorAll('tr').filter((tr) => !tr.classList.contains('table-empty')).map((tr) => text(tr.querySelectorAll('td')[idx]));
  };

  test('承認日（仕訳待ち）・仕訳日（支払待ち）は YYYY/MM/DD で時刻を含まない', async () => {
    let page = await go('#/accounting');
    const decided = dateCells(page, '承認日');
    assert.ok(decided.length >= 1, '仕訳待ちの行がある');
    for (const c of decided) assert.match(c, /^\d{4}\/\d{2}\/\d{2}$/);
    page = await go('#/accounting?tab=payment');
    const journalized = dateCells(page, '仕訳日');
    assert.ok(journalized.length >= 1, '支払待ちの行がある');
    for (const c of journalized) assert.match(c, /^\d{4}\/\d{2}\/\d{2}$/);
  });
});

/* ============================================================
   ACC-4: 仕訳詳細の税区分変更
   ============================================================ */
describe('仕訳詳細: 税区分変更時の税計算区分（ACC-4）', () => {
  before(async () => { await loginAs('takahashi'); });

  test('税区分あり・対象外の行（仮払消費税）の税区分を変えても対象外のまま。税区分なし → ありの行だけ別記になる', async () => {
    const drafts = await api.get('/journals', { status: 'DRAFT', limit: 50 });
    assert.ok(drafts.items.length >= 1, 'サンプルに下書き仕訳がある（#9）');
    const entry = await api.get(`/journals/${drafts.items[0].id}`);
    const i = entry.lines.findIndex((l) => l.tax_code && l.tax_calc_kind === 'NA');
    const j = entry.lines.findIndex((l) => !l.tax_code);
    assert.ok(i >= 0, 'tax_code あり・NA の行（1310 仮払消費税）');
    assert.ok(j >= 0, 'tax_code なしの行');
    const page = await go(`#/accounting/journals/${entry.id}`);
    const taxI = page.querySelector(`select[name=tax_code_${i}]`);
    const kindI = page.querySelector(`select[name=tax_calc_kind_${i}]`);
    assert.equal(kindI.value, 'NA');
    setInput(taxI, 'T08', { input: false });
    assert.equal(kindI.value, 'NA', '別記へ自動昇格しない');
    setInput(taxI, 'T10', { input: false });
    assert.equal(kindI.value, 'NA');
    const taxJ = page.querySelector(`select[name=tax_code_${j}]`);
    const kindJ = page.querySelector(`select[name=tax_calc_kind_${j}]`);
    assert.equal(kindJ.value, 'NA');
    setInput(taxJ, 'T10', { input: false });
    assert.equal(kindJ.value, 'SEPARATE', '空 → 設定のときは別記');
    setInput(taxJ, '', { input: false });
    assert.equal(kindJ.value, 'NA', '空に戻すと対象外');
  });
});

/* ============================================================
   FE-06 / FE-04: ルータ遷移時のモーダル・古い画面の副作用
   ============================================================ */
describe('ルータ: 遷移時のモーダルと古いディスパッチの副作用（FE-06 / FE-04）', () => {
  before(async () => { await loginAs('takahashi'); });

  test('closeAllModals(): confirm は false で解決し、モーダルと body.modal-open が消える', async () => {
    const p = ui.confirm('閉じますか？');
    await tick(5);
    assert.ok(topModal());
    assert.ok(document.body.classList.contains('modal-open'));
    assert.equal(ui.closeAllModals(), 1);
    assert.equal(await p, false);
    assert.equal(topModal(), null);
    assert.ok(!document.body.classList.contains('modal-open'));
  });

  test('仕訳作成モーダルを開いたまま別画面へ遷移するとモーダルが閉じる', async () => {
    const page = await go('#/accounting');
    const btn = findButton(page, '仕訳作成');
    assert.ok(btn, '仕訳作成ボタン');
    btn.click();
    await waitFor(() => topModal(), 'modal');
    assert.ok(text(topModal()).includes('仕訳作成'));
    await go('#/');
    assert.equal(topModal(), null, '遷移で閉じる');
    assert.ok(!document.body.classList.contains('modal-open'));
  });

  test('ctx.isCurrent が渡され、古いディスパッチからの setTitle は無視される', async () => {
    let slowCtx = null;
    app.router.register([
      { path: '#/__t/slow', title: 'SLOW', auth: 'user', render: async (c, ctx) => { slowCtx = ctx; await tick(150); ctx.app.setTitle('遅い画面'); } },
      { path: '#/__t/fast', title: 'FAST', auth: 'user', render: async () => {} },
    ]);
    globalThis.location.hash = '#/__t/slow';
    const p1 = app.router.refresh();
    await tick(20);
    assert.equal(document.title, `SLOW - ${APP_NAME}`);
    await go('#/__t/fast');
    assert.equal(document.title, `FAST - ${APP_NAME}`);
    await p1;
    await tick(30);
    assert.equal(typeof slowCtx.isCurrent, 'function');
    assert.equal(slowCtx.isCurrent(), false);
    assert.equal(document.title, `FAST - ${APP_NAME}`, '古い画面の setTitle で上書きされない');
    assert.equal(slowCtx.app.user.login_id, 'takahashi', 'app の他のプロパティはそのまま使える');
  });

  test('編集画面の取得完了前に別画面へ移っても、強制遷移とトーストが出ない', async () => {
    await loginAs('yamada');
    const pending = (await api.get('/reports', { scope: 'mine', status: 'PENDING', limit: 1 })).items[0];
    assert.ok(pending, 'yamada の承認中の申請（編集不可）');
    hooks.delay = (u) => (new RegExp(`/api/reports/${pending.id}$`).test(u) ? 250 : 0);
    try {
      globalThis.location.hash = `#/reports/${pending.id}/edit`;
      const p1 = app.router.refresh();
      await tick(30);
      await go('#/reports');
      await p1;
      await tick(60);
    } finally {
      hooks.delay = null;
    }
    assert.equal(globalThis.location.hash, '#/reports', '古い編集画面が詳細へ飛ばさない');
    assert.ok(!toasts().some((t) => t.includes('編集できません')), '古い画面のトーストが出ない');
    // 現在の画面で開けば従来どおり詳細へ戻す
    await go(`#/reports/${pending.id}/edit`);
    assert.equal(globalThis.location.hash, `#/reports/${pending.id}`);
    assert.ok(toasts().some((t) => t.includes('編集できません')));
  });
});
