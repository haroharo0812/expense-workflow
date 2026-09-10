/**
 * tests/e2e.test.js — SPEC 10.4 デモウォークスルー ①〜⑤ と 11.7 の e2e 項目
 *
 *   in-process 起動（startTestServer: デモマスタ + サンプル申請 12 件）し、fetch + Cookie ジャーで画面と同じ API を順に呼ぶ。
 *   ① yamada: 差戻し #3 の理由確認 → 日付修正 → コメント付き再提出（round=2、1 段目 sato）
 *   ② sato: 承認待ち 3 件 → #3（再提出）を承認 → 2 件、#3 は経理確認へ
 *   ③ takahashi: #3 承認 → 仕訳待ち → J_STD プレビュー（会議費が T08 / T10 の 2 行）→ 作成 → 摘要修正 → 確定 → 仕訳済
 *   ④ 支払待ち → J_PAY → 確定 → 支払済 → CSV 出力（BOM・20 列・承認/支払の 2 伝票）
 *   ⑤ admin: R_HIGH テスト実行（ito・150,000）→ 監査ログ（REPORT_SUBMIT / APPROVE / JOURNAL_CONFIRM / JOURNAL_EXPORT）
 *   11.7: 楽観ロック 409、権限 403、代理承認、確定取消、反対仕訳、CSV の列数・BOM・エスケープ
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { loginGuard } from '../src/auth.js';
import { today } from '../src/util.js';
import { makeClient, rawRequest, startTestServer } from './helpers.js';

/**
 * CSV 出力を生バイトで取得する（fetch の text() は BOM を除去するため、node:http で受けて BOM の有無を確認できるようにする）。
 * @param {ReturnType<typeof makeClient>} client ログイン済みクライアント（Cookie を流用）
 * @param {number} port
 * @param {object} body
 * @returns {Promise<{status:number, headers:object, text:string}>}
 */
function exportCsvRaw(client, port, body) {
  const payload = JSON.stringify(body);
  return rawRequest({
    port, method: 'POST', path: '/api/journals/exports',
    headers: { 'X-Requested-With': 'fetch', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), Cookie: client.cookieHeader() },
    body: payload,
  });
}

/**
 * CSV の 1 行を規則（"…" 囲み・"" エスケープ・数値列は裸）どおりに分解する。
 * @param {string} line
 * @returns {string[]}
 */
function parseCsvLine(line) {
  const out = [];
  let i = 0;
  while (i <= line.length) {
    if (line[i] === '"') {
      let s = ''; i++;
      for (; i < line.length; i++) {
        if (line[i] === '"') { if (line[i + 1] === '"') { s += '"'; i++; } else { i++; break; } } else s += line[i];
      }
      out.push(s);
      if (line[i] === ',') i++; else break;
    } else {
      const j = line.indexOf(',', i);
      if (j < 0) { out.push(line.slice(i)); break; }
      out.push(line.slice(i, j)); i = j + 1;
    }
  }
  return out;
}

describe('e2e: 10.4 デモウォークスルー', () => {
  /** @type {Awaited<ReturnType<typeof startTestServer>>} */
  let app;
  const clients = {};
  const ids = { user: {}, tpl: {} };
  /** 手順間で引き継ぐ値 */
  const S = { report3: null, task3Round2: null, journalEntry: null, paymentEntry: null };

  before(async () => {
    app = await startTestServer();
    loginGuard.clear();
    for (const r of app.db.all('SELECT id, login_id FROM users')) ids.user[r.login_id] = Number(r.id);
    for (const r of app.db.all('SELECT id, code FROM journal_templates')) ids.tpl[r.code] = Number(r.id);
  });
  after(async () => { loginGuard.clear(); await app.close(); });

  async function as(login) {
    if (!clients[login]) {
      const c = makeClient(app.baseUrl);
      await c.login(login, login === 'admin' ? 'admin1234' : 'pass1234');
      clients[login] = c;
    }
    return clients[login];
  }
  const ok = (r, status = 200) => { assert.equal(r.status, status, `${status} を期待: ${r.status} ${r.text}`); return r.json; };
  const reportByTitle = (title) => app.db.get('SELECT id FROM expense_reports WHERE title = ?', title);
  const currentTask = (d) => d.tasks.find((t) => t.round === d.round && t.seq === d.current_step);
  /** 申請明細を PUT 用の許可フィールドに写す */
  const toLinePayload = (l) => ({
    expense_date: l.expense_date, category_id: l.category_id, payment_method_id: l.payment_method_id, tax_code: l.tax_code,
    department_id: l.department_id, amount: l.amount, tax_amount: l.tax_amount_is_manual ? l.tax_amount : null,
    has_qualified_invoice: l.has_qualified_invoice, payee: l.payee, description: l.description, invoice_no: l.invoice_no,
  });
  /** 仕訳行を PUT 用に写す */
  const toJournalLine = (l) => ({
    side: l.side, account_code: l.account_code, department_id: l.department_id, partner_user_id: l.partner_user_id, partner_name: l.partner_name,
    tax_code: l.tax_code, tax_amount: l.tax_amount, tax_calc_kind: l.tax_calc_kind, amount: l.amount, description: l.description, source_line_ids: l.source_line_ids,
  });

  test('① yamada: 要対応「差戻し 1」→ #3 の差戻し理由を確認 → 日付修正 → 再提出（round=2、1 段目 sato）', async () => {
    const c = await as('yamada');
    const dash = ok(await c.get('/api/dashboard'));
    assert.equal(dash.action_required.RETURNED, 1);
    const list = ok(await c.get('/api/reports?status=RETURNED'));
    assert.equal(list.total, 1);
    assert.equal(list.items[0].title, '打合せ会議費');
    S.report3 = list.items[0].id;
    let d = ok(await c.get(`/api/reports/${S.report3}`));
    assert.equal(d.status, 'RETURNED');
    assert.equal(d.latest_return.comment, '日付が領収書と不一致');
    assert.equal(d.latest_return.actor_name, '佐藤 一郎');
    assert.equal(d.latest_return.step_name, '部門長承認');
    assert.equal(d.can.edit, 1);
    assert.equal(d.can.submit, 1);

    // 楽観ロック: 古い version での更新は 409 STALE_VERSION（11.7）
    const stale = await c.put(`/api/reports/${S.report3}`, { title: d.title, purpose: d.purpose, version: d.version - 1, lines: d.lines.map(toLinePayload) });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.error.code, 'STALE_VERSION');

    // 日付を修正して保存 → 再提出
    const fixedDate = today();
    const lines = d.lines.map((l) => ({ ...toLinePayload(l), expense_date: fixedDate }));
    d = ok(await c.put(`/api/reports/${S.report3}`, { title: d.title, purpose: d.purpose, version: d.version, lines }));
    assert.ok(d.lines.every((l) => l.expense_date === fixedDate));
    assert.deepEqual(d.lines.map((l) => [l.tax_code, l.tax_amount]), [['T08', 240], ['T10', 490]], '税額は明細別 FLOOR のまま');
    const preview = ok(await c.post(`/api/reports/${S.report3}/preview-route`));
    assert.equal(preview.matched_route.code, 'R_STD');
    assert.deepEqual(preview.errors, []);
    d = ok(await c.post(`/api/reports/${S.report3}/submit`, { version: d.version, comment: '日付修正しました' }));
    assert.equal(d.status, 'PENDING');
    assert.equal(d.round, 2);
    assert.equal(d.current_step, 1);
    const t = currentTask(d);
    assert.equal(t.step_name, '部門長承認');
    assert.deepEqual(t.candidates.map((x) => x.name), ['佐藤 一郎']);
    assert.equal(t.is_current, 1);
    const resubmit = d.history.find((h) => h.action === 'RESUBMIT');
    assert.equal(resubmit.comment, '日付修正しました');
    assert.equal(resubmit.round, 2);
    S.task3Round2 = t.id;
    // 前 round のタスクは保持される
    assert.equal(d.tasks.filter((x) => x.round === 1).length, 2);
  });

  test('② sato: 承認待ち 3 件 → #3（再提出バッジ）を承認 → 承認待ち 2 件、#3 は経理確認へ。二重承認は 409', async () => {
    const c = await as('sato');
    let inbox = ok(await c.get('/api/approvals/inbox'));
    assert.equal(inbox.total, 3);
    const item = inbox.items.find((i) => i.report_id === S.report3);
    assert.ok(item, '#3 が承認待ちにある');
    assert.equal(item.is_resubmit, 1);
    assert.equal(item.round, 2);
    assert.equal(item.task_id, S.task3Round2);
    assert.deepEqual([item.seq, item.total_steps], [1, 2]);
    const d = ok(await c.post(`/api/approvals/${item.task_id}/approve`, { comment: '確認しました' }));
    assert.equal(d.status, 'PENDING');
    assert.equal(d.current_step, 2);
    assert.equal(d.current_step_name, '経理確認');
    assert.deepEqual(currentTask(d).candidates.map((x) => x.name).sort(), ['鈴木 恵', '高橋 誠']);
    inbox = ok(await c.get('/api/approvals/inbox'));
    assert.equal(inbox.total, 2);
    // 同一タスクへの二重操作は 409 STATE_CHANGED（11.7）
    const dup = await c.post(`/api/approvals/${item.task_id}/approve`, {});
    assert.equal(dup.status, 409);
    assert.equal(dup.json.error.code, 'STATE_CHANGED');
    // 処理済に載る
    const hist = ok(await c.get('/api/approvals/history?limit=10'));
    assert.ok(hist.items.some((h) => h.report_id === S.report3 && h.action === 'APPROVE' && h.round === 2));
  });

  test('③ takahashi: #3 を承認 → 仕訳待ち → J_STD プレビュー（会議費 T08 / T10 の 2 行）→ 作成 → 摘要修正 → 確定 → 仕訳済', async () => {
    const c = await as('takahashi');
    const inbox = ok(await c.get('/api/approvals/inbox'));
    const item = inbox.items.find((i) => i.report_id === S.report3);
    assert.ok(item, '#3 が経理確認として承認待ちにある');
    assert.equal(item.step_name, '経理確認');
    let d = ok(await c.post(`/api/approvals/${item.task_id}/approve`, {}));
    assert.equal(d.status, 'APPROVED');
    assert.ok(d.decided_at);
    assert.equal(d.current_step, null);
    assert.equal(d.requires_payment, 1);
    assert.equal(d.reimburse_amount, 8640);

    const pending = ok(await c.get('/api/journals/pending-reports?kind=journal'));
    const row = pending.items.find((i) => i.id === S.report3);
    assert.ok(row, '#3 が仕訳待ちにある');
    assert.equal(row.event, 'APPROVAL');
    assert.equal(row.draft_entry_id, null);

    const templates = ok(await c.get('/api/journals/templates?event=APPROVAL'));
    const jstd = templates.items.find((t) => t.code === 'J_STD');
    assert.equal(jstd.is_default, 1);

    const pv = ok(await c.post('/api/journals/preview', { report_id: S.report3, template_id: jstd.id }));
    const meeting = pv.lines.filter((l) => l.side === 'DR' && l.account_code === '6140');
    assert.deepEqual(meeting.map((l) => [l.tax_code, l.amount, l.tax_calc_kind]).sort(), [['T08', 3000, 'SEPARATE'], ['T10', 4910, 'SEPARATE']], '会議費が税区分ごとに 2 行に分かれる');
    const taxLines = pv.lines.filter((l) => l.account_code === '1310');
    assert.deepEqual(taxLines.map((l) => [l.tax_code, l.amount]).sort(), [['T08', 240], ['T10', 490]]);
    assert.deepEqual(pv.lines.filter((l) => l.side === 'CR').map((l) => [l.account_code, l.amount, l.partner_name]), [['2110', 8640, '山田 花子']]);
    assert.equal(pv.totals.difference, 0);

    let e = ok(await c.post('/api/journals/generate', { report_id: S.report3, template_id: jstd.id }), 201);
    assert.equal(e.status, 'DRAFT');
    assert.equal(e.entry_no, null);
    assert.equal(e.lines.length, 5);
    // 摘要を 1 行修正（先頭 = は CSV で ' が付く。11.7 エスケープ確認用）
    const edited = e.lines.map(toJournalLine);
    edited[0].description = '=会議費 弁当（軽減税率 8%）';
    e = ok(await c.put(`/api/journals/${e.id}`, { version: e.version, entry_date: e.entry_date, description: e.description, lines: edited }));
    assert.equal(e.lines[0].description, '=会議費 弁当（軽減税率 8%）');
    assert.equal(e.version, 2);
    const stale = await c.post(`/api/journals/${e.id}/confirm`, { version: 1 });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.error.code, 'STALE_VERSION');
    e = ok(await c.post(`/api/journals/${e.id}/confirm`, { version: e.version }));
    assert.equal(e.status, 'CONFIRMED');
    assert.match(e.entry_no, /^JE-\d{4}-\d{5}$/);
    assert.equal(e.report.status, 'JOURNALIZED');
    S.journalEntry = e;
    d = ok(await c.get(`/api/reports/${S.report3}`));
    assert.equal(d.status, 'JOURNALIZED');
    assert.ok(d.journalized_at);
    assert.equal(d.journals.length, 1);
    assert.equal(d.journals[0].entry_no, e.entry_no);
    assert.ok(d.history.some((h) => h.action === 'JOURNALIZE'));
  });

  test('④ 支払待ちから #3 を J_PAY で仕訳 → 確定 → 支払済 → 当月 CSV に承認・支払の 2 伝票（BOM・20 列・エスケープ）', async () => {
    const c = await as('takahashi');
    const pending = ok(await c.get('/api/journals/pending-reports?kind=payment'));
    const row = pending.items.find((i) => i.id === S.report3);
    assert.ok(row, '#3 が支払待ちにある');
    assert.equal(row.event, 'PAYMENT');
    const templates = ok(await c.get('/api/journals/templates?event=PAYMENT'));
    const jpay = templates.items.find((t) => t.code === 'J_PAY');
    assert.equal(jpay.entry_date_source, 'TODAY');
    let e = ok(await c.post('/api/journals/generate', { report_id: S.report3, template_id: jpay.id, entry_date: today() }), 201);
    assert.deepEqual(e.lines.map((l) => [l.side, l.account_code, l.amount]), [['DR', '2110', 8640], ['CR', '1120', 8640]]);
    e = ok(await c.post(`/api/journals/${e.id}/confirm`, { version: e.version }));
    assert.equal(e.status, 'CONFIRMED');
    assert.equal(e.report.status, 'PAID');
    S.paymentEntry = e;
    const d = ok(await c.get(`/api/reports/${S.report3}`));
    assert.equal(d.status, 'PAID');
    assert.ok(d.paid_at);

    // CSV 出力（当月）
    const from = today().slice(0, 8) + '01';
    const r = await exportCsvRaw(c, app.port, { from, to: today(), mark_exported: true });
    assert.equal(r.status, 200, r.text);
    assert.match(r.headers['content-type'], /^text\/csv; charset=utf-8/);
    assert.match(r.headers['content-disposition'], /filename\*=UTF-8''%E4%BB%95%E8%A8%B3_\d{8}\.csv/);
    assert.ok(Number(r.headers['x-export-count']) >= 2);
    assert.equal(r.text.charCodeAt(0), 0xFEFF, 'BOM 付き');
    const body = r.text.slice(1);
    assert.ok(body.includes('\r\n'), 'CRLF');
    const rows = body.split('\r\n').filter((l) => l !== '').map(parseCsvLine);
    assert.equal(rows[0].length, 20);
    assert.deepEqual(rows[0].slice(0, 4), ['仕訳番号', '伝票日付', '行No', '貸借']);
    assert.equal(rows[0][19], 'インボイス登録番号');
    for (const cols of rows) assert.equal(cols.length, 20, `全行 20 列: ${cols.join('|')}`);
    const reportNo = d.report_no;
    const mine = rows.slice(1).filter((cols) => cols[16] === reportNo);
    assert.deepEqual([...new Set(mine.map((cols) => cols[18]))].sort(), ['支払', '承認'].sort(), '承認・支払の 2 伝票');
    assert.deepEqual([...new Set(mine.map((cols) => cols[0]))].sort(), [S.journalEntry.entry_no, S.paymentEntry.entry_no].sort());
    const escaped = mine.find((cols) => cols[15].startsWith("'="));
    assert.ok(escaped, "先頭 = の摘要には ' が付く");
    const t08 = mine.find((cols) => cols[10] === 'T08');
    assert.deepEqual([t08[11], t08[12], t08[13], t08[14]], ['8', '0', '別記', '3000']);
    // 出力済に更新される
    const after = ok(await c.get(`/api/journals/${S.journalEntry.id}`));
    assert.equal(after.status, 'EXPORTED');
    assert.ok(after.exported_at);
  });

  test('⑤ admin: R_HIGH テスト実行（ito・150,000）→ 候補者 tanaka → shacho・senmu（ALL）→ takahashi・suzuki、監査ログに ①〜④ の記録', async () => {
    const c = await as('admin');
    const t = ok(await c.post('/api/admin/approval-routes/test', { applicant_id: ids.user.ito, amount: 150000 }));
    assert.equal(t.matched_route.code, 'R_HIGH');
    assert.equal(t.by_default, false);
    const names = t.steps.map((s) => [s.step_name, s.mode, s.candidates.map((x) => x.name).sort()]);
    assert.deepEqual(names, [
      ['部門長承認', 'ANY', ['田中 健']],
      ['役員承認', 'ALL', ['専務 次郎', '社長 太郎']],
      ['経理確認', 'ANY', ['鈴木 恵', '高橋 誠']],
    ]);
    assert.ok(t.steps.every((s) => s.status === 'PENDING'));
    for (const action of ['REPORT_SUBMIT', 'APPROVE', 'JOURNAL_CONFIRM', 'JOURNAL_EXPORT']) {
      const a = ok(await c.get(`/api/admin/audit-logs?action=${action}&limit=100`));
      assert.ok(a.total >= 1, `${action} が監査ログにある`);
      assert.ok(a.items.every((x) => x.action === action));
    }
    const sub = ok(await c.get(`/api/admin/audit-logs?action=REPORT_SUBMIT&target_type=expense_reports&target_id=${S.report3}`));
    assert.ok(sub.items.some((x) => x.detail && x.detail.round === 2 && x.detail.comment === '日付修正しました'));
    const exp = ok(await c.get('/api/admin/audit-logs?action=JOURNAL_EXPORT'));
    assert.ok(exp.items[0].detail.count >= 2);
  });
});

describe('e2e: 11.7 の追加項目（403 / 代理承認 / 確定取消 / 反対仕訳）', () => {
  let app;
  const clients = {};
  const ids = { user: {}, tpl: {} };
  before(async () => {
    app = await startTestServer();
    loginGuard.clear();
    for (const r of app.db.all('SELECT id, login_id FROM users')) ids.user[r.login_id] = Number(r.id);
    for (const r of app.db.all('SELECT id, code FROM journal_templates')) ids.tpl[r.code] = Number(r.id);
  });
  after(async () => { loginGuard.clear(); await app.close(); });
  async function as(login) {
    if (!clients[login]) {
      const c = makeClient(app.baseUrl);
      await c.login(login, login === 'admin' ? 'admin1234' : 'pass1234');
      clients[login] = c;
    }
    return clients[login];
  }
  const ok = (r, status = 200) => { assert.equal(r.status, status, `${status} を期待: ${r.status} ${r.text}`); return r.json; };
  const reportByTitle = (title) => Number(app.db.get('SELECT id FROM expense_reports WHERE title = ?', title).id);
  const currentTask = (d) => d.tasks.find((t) => t.round === d.round && t.seq === d.current_step);

  test('権限 403: 一般ユーザーの経理 API / 他人の申請詳細 / scope=all、監査 ACCESS_DENIED', async () => {
    const y = await as('yamada');
    const r1 = await y.get('/api/journals/pending-reports');
    assert.equal(r1.status, 403);
    assert.equal(r1.json.error.code, 'FORBIDDEN');
    const r2 = await y.get('/api/reports?scope=all');
    assert.equal(r2.status, 403);
    const i = await as('ito');
    const r3 = await i.get(`/api/reports/${reportByTitle('展示会出張')}`);
    assert.equal(r3.status, 403, '他人（候補者でもない）の申請は閲覧不可');
    const r4 = await i.get('/api/admin/users');
    assert.equal(r4.status, 403);
    const n = Number(app.db.get(`SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'ACCESS_DENIED'`).n);
    assert.ok(n >= 4, `ACCESS_DENIED が監査に残る（${n} 件）`);
    // 未ログインは 401
    const anon = makeClient(app.baseUrl);
    assert.equal((await anon.get('/api/dashboard')).status, 401);
  });

  test('代理承認: ADMIN が #12（shacho 待ち）を shacho の代理で承認 → on_behalf=1、acted_by=admin。申請者本人への代理は 403', async () => {
    const a = await as('admin');
    const id12 = reportByTitle('役員会議費');
    let d = ok(await a.get(`/api/reports/${id12}`));
    const task = currentTask(d);
    assert.deepEqual(task.candidates.map((c) => c.user_id), [ids.user.shacho]);
    // 候補外 ADMIN は被代理者とコメントが必須（422）
    const r1 = await a.post(`/api/approvals/${task.id}/approve`, {});
    assert.equal(r1.status, 422);
    assert.equal(r1.json.error.details[0].field, 'on_behalf_of_user_id');
    const r2 = await a.post(`/api/approvals/${task.id}/approve`, { on_behalf_of_user_id: ids.user.shacho });
    assert.equal(r2.status, 422);
    assert.equal(r2.json.error.details[0].field, 'comment');
    // 申請者本人（senmu）を被代理者に指定 → 403 SELF_APPROVAL_FORBIDDEN
    const r3 = await a.post(`/api/approvals/${task.id}/approve`, { on_behalf_of_user_id: ids.user.senmu, comment: 'x' });
    assert.equal(r3.status, 403);
    assert.equal(r3.json.error.code, 'SELF_APPROVAL_FORBIDDEN');
    // 進行中タスク一覧（代理承認の入口）に載っている
    const tasks = ok(await a.get('/api/admin/approval-tasks?status=PENDING'));
    const row = tasks.items.find((t) => t.task_id === task.id);
    assert.ok(row && row.is_current === 1);
    d = ok(await a.post(`/api/approvals/${task.id}/approve`, { on_behalf_of_user_id: ids.user.shacho, comment: '社長不在のため代理承認' }));
    const done = d.tasks.find((t) => t.id === task.id);
    assert.equal(done.status, 'APPROVED');
    assert.equal(done.acted_by, ids.user.admin);
    assert.equal(done.acted_by_name, '管理者');
    assert.equal(done.on_behalf, 1);
    assert.equal(done.on_behalf_of_name, '社長 太郎');
    const h = d.history.find((x) => x.action === 'APPROVE' && x.round === d.round && x.seq === task.seq);
    assert.deepEqual([h.actor_name, h.on_behalf, h.on_behalf_of_name, h.comment], ['管理者', 1, '社長 太郎', '社長不在のため代理承認']);
    assert.equal(d.current_step_name, '経理確認');
    // shacho の承認待ちから消える
    const s = await as('shacho');
    assert.equal(ok(await s.get('/api/approvals/inbox')).total, 0);
  });

  test('確定取消: #6 を J_STD で確定（仕訳済）→ 取消理由付きで確定取消 → 申請は承認済に戻る（番号は保持）', async () => {
    const c = await as('takahashi');
    const id6 = reportByTitle('営業部懇親会');
    let e = ok(await c.post('/api/journals/generate', { report_id: id6, template_id: ids.tpl.J_STD }), 201);
    assert.deepEqual(e.lines.map((l) => [l.side, l.account_code, l.amount]), [['DR', '6130', 60000], ['DR', '1310', 6000], ['CR', '2110', 66000]]);
    const dup = await c.post('/api/journals/generate', { report_id: id6, template_id: ids.tpl.J_STD });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.error.code, 'JOURNAL_DRAFT_EXISTS');
    e = ok(await c.post(`/api/journals/${e.id}/confirm`, { version: e.version }));
    assert.equal(e.status, 'CONFIRMED');
    assert.equal(e.report.status, 'JOURNALIZED');
    const noReason = await c.post(`/api/journals/${e.id}/cancel`, { version: e.version });
    assert.equal(noReason.status, 422);
    const cancelled = ok(await c.post(`/api/journals/${e.id}/cancel`, { version: e.version, reason: '科目誤り' }));
    assert.equal(cancelled.status, 'CANCELLED');
    assert.equal(cancelled.entry_no, e.entry_no, 'entry_no は保持');
    assert.equal(cancelled.cancel_reason, '科目誤り');
    assert.equal(cancelled.report.status, 'APPROVED');
    const d = ok(await c.get(`/api/reports/${id6}`));
    assert.equal(d.status, 'APPROVED');
    assert.equal(d.journalized_at, null);
    assert.ok(d.history.some((h) => h.action === 'CANCEL_JOURNAL'));
    // 取消後は再生成できる（ux_je_active に抵触しない）
    const again = ok(await c.post('/api/journals/generate', { report_id: id6, template_id: ids.tpl.J_INC }), 201);
    assert.equal(again.status, 'DRAFT');
    ok(await c.del(`/api/journals/${again.id}`), 204);
  });

  test('反対仕訳: #5 の確定済（未出力）は 409 → CSV 出力後に反対仕訳 → 元は REVERSED、申請は仕訳済 → 承認済に巻き戻る', async () => {
    const c = await as('takahashi');
    const id5 = reportByTitle('開発合宿交通費');
    const list = ok(await c.get(`/api/journals?report_id=${id5}`));
    const conf = list.items.find((x) => x.event === 'APPROVAL');
    assert.equal(conf.status, 'CONFIRMED');
    const notYet = await c.post(`/api/journals/${conf.id}/reverse`, { version: conf.version, entry_date: today(), reason: 'x' });
    assert.equal(notYet.status, 409, '未出力の確定仕訳は反対仕訳ではなく確定取消');
    // 出力して EXPORTED にする（期間は伝票日付を含める）
    const r = await c.post('/api/journals/exports', { from: conf.entry_date, to: conf.entry_date, mark_exported: true });
    assert.equal(r.status, 200);
    const exported = ok(await c.get(`/api/journals/${conf.id}`));
    assert.equal(exported.status, 'EXPORTED');
    const cancelNo = await c.post(`/api/journals/${conf.id}/cancel`, { version: exported.version, reason: 'x' });
    assert.equal(cancelNo.status, 409, '出力済は確定取消できない');
    const rev = ok(await c.post(`/api/journals/${conf.id}/reverse`, { version: exported.version, entry_date: today(), reason: '計上誤り' }), 201);
    assert.equal(rev.status, 'CONFIRMED');
    assert.equal(rev.kind, '反対仕訳');
    assert.equal(rev.reversal_of.id, conf.id);
    assert.deepEqual(rev.original, { id: conf.id, entry_no: conf.entry_no, status: 'REVERSED' });
    assert.deepEqual(rev.lines.map((l) => [l.side, l.account_code, l.amount]), [['CR', '6110', 38183], ['CR', '1310', 3817], ['DR', '2110', 42000]]);
    assert.match(rev.description, /^反対仕訳: JE-\d{4}-\d{5} 計上誤り$/);
    const orig = ok(await c.get(`/api/journals/${conf.id}`));
    assert.equal(orig.status, 'REVERSED');
    assert.equal(orig.reversed_by.id, rev.id);
    const d = ok(await c.get(`/api/reports/${id5}`));
    assert.equal(d.status, 'APPROVED');
    assert.ok(d.history.some((h) => h.action === 'REVERSE_JOURNAL'));
    // 反対仕訳は CSV に「反対仕訳」として出る
    const csv = await exportCsvRaw(c, app.port, { from: today(), to: today(), status: ['CONFIRMED', 'EXPORTED'], mark_exported: false });
    assert.equal(csv.status, 200);
    assert.equal(csv.text.charCodeAt(0), 0xFEFF);
    const rows = csv.text.slice(1).split('\r\n').filter(Boolean).map(parseCsvLine);
    assert.ok(rows.slice(1).some((cols) => cols[0] === rev.entry_no && cols[18] === '反対仕訳'));
  });

  test('PAYMENT_EXISTS: 支払仕訳が残る申請の承認仕訳は取消できない', async () => {
    const c = await as('takahashi');
    const id9 = reportByTitle('決算説明会会場費');
    const draft = ok(await c.get(`/api/journals?report_id=${id9}&status=DRAFT`)).items[0];
    let e = ok(await c.post(`/api/journals/${draft.id}/confirm`, { version: draft.version }));
    assert.equal(e.report.status, 'JOURNALIZED');
    const pay = ok(await c.post('/api/journals/generate', { report_id: id9, template_id: ids.tpl.J_PAY }), 201);
    const payConf = ok(await c.post(`/api/journals/${pay.id}/confirm`, { version: pay.version }));
    assert.equal(payConf.report.status, 'PAID');
    e = ok(await c.get(`/api/journals/${e.id}`));
    const blocked = await c.post(`/api/journals/${e.id}/cancel`, { version: e.version, reason: 'x' });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.error.code, 'PAYMENT_EXISTS');
    const payCancelled = ok(await c.post(`/api/journals/${pay.id}/cancel`, { version: payConf.version, reason: '振込前に取消' }));
    assert.equal(payCancelled.report.status, 'JOURNALIZED');
    const d = ok(await c.get(`/api/reports/${id9}`));
    assert.equal(d.status, 'JOURNALIZED');
    assert.equal(d.paid_at, null);
  });
});
