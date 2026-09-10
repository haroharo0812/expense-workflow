/**
 * tests/reports-api.test.js — 申請・承認・ダッシュボード API の e2e テスト
 *   in-process 起動（startTestServer: demoMode のマスタのみ。サンプル申請は無い前提で自分で作る）。
 *   作成 → プレビュー → 提出 → sato 承認 → takahashi 承認 → APPROVED、差戻し → 再提出 round=2、取下げ → 取消、
 *   R_HIGH の ALL 1/2、suzuki の自己申請で SELF スキップ（+ skip_if_same_approver）、version 不一致 409、他人の申請 403、
 *   ADMIN 代理承認、委任、ルートテスト、一覧、複製、dashboard、admin/approval-tasks
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { loginGuard } from '../src/auth.js';
import { fiscalYear, today } from '../src/util.js';
import { makeClient, startTestServer } from './helpers.js';

describe('reports / approvals / dashboard API', () => {
  /** @type {Awaited<ReturnType<typeof startTestServer>>} */
  let app;
  const ids = { cat: {}, pm: {}, user: {}, dept: {} };
  const clients = {};

  before(async () => {
    app = await startTestServer({ seedSamples: false });
    loginGuard.clear();
    for (const r of app.db.all('SELECT id, code FROM expense_categories')) ids.cat[r.code] = r.id;
    for (const r of app.db.all('SELECT id, code FROM payment_methods')) ids.pm[r.code] = r.id;
    for (const r of app.db.all('SELECT id, login_id FROM users')) ids.user[r.login_id] = r.id;
    for (const r of app.db.all('SELECT id, code FROM departments')) ids.dept[r.code] = r.id;
  });
  after(async () => { loginGuard.clear(); await app.close(); });

  /** ログイン済みクライアント（ユーザーごとにキャッシュ） */
  async function as(login) {
    if (!clients[login]) {
      const c = makeClient(app.baseUrl);
      await c.login(login, login === 'admin' ? 'admin1234' : 'pass1234');
      clients[login] = c;
    }
    return clients[login];
  }
  const line = (o = {}) => ({ expense_date: '2026-09-01', category_id: ids.cat.TRAVEL, payment_method_id: ids.pm.CASH, tax_code: 'T10', amount: 10000, payee: 'JR東日本', description: '往復', ...o });
  /** 下書き作成 → 提出 まで行い詳細を返す */
  async function createAndSubmit(login, body) {
    const c = await as(login);
    const created = await c.post('/api/reports', body);
    assert.equal(created.status, 201, created.text);
    const sub = await c.post(`/api/reports/${created.json.id}/submit`, { version: created.json.version });
    assert.equal(sub.status, 200, sub.text);
    return sub.json;
  }
  const currentTask = (d) => d.tasks.find((t) => t.round === d.round && t.seq === d.current_step);

  test('作成: 検証エラーは 422 で lines[i].field 形式の details', async () => {
    const c = await as('yamada');
    let r = await c.post('/api/reports', { purpose: 'x', lines: [] });
    assert.equal(r.status, 422);
    assert.equal(r.json.error.code, 'VALIDATION');
    assert.equal(r.json.error.details[0].field, 'title');
    r = await c.post('/api/reports', { title: '', lines: [line({ amount: 0, expense_date: '2026-13-01', category_id: 999, invoice_no: 'X1' }), line({ tax_amount: 20000 })] });
    assert.equal(r.status, 422);
    const fields = r.json.error.details.map((d) => d.field);
    for (const f of ['title', 'lines[0].amount', 'lines[0].expense_date', 'lines[0].category_id', 'lines[0].invoice_no', 'lines[1].tax_amount']) assert.ok(fields.includes(f), f);
    // 税区分の有効期間外
    r = await c.post('/api/reports', { title: 't', lines: [line({ tax_code: 'T10N80', expense_date: '2026-10-01', has_qualified_invoice: 0 })] });
    assert.equal(r.status, 422);
    assert.equal(r.json.error.code, 'TAX_CODE_OUT_OF_PERIOD');
    assert.equal(r.json.error.details[0].field, 'lines[0].tax_code');
    assert.equal(app.db.get('SELECT COUNT(*) AS n FROM expense_reports').n, 0, '失敗時は何も作らない');
  });

  test('作成成功: 税額の自動計算（FLOOR）・合計・派生値・負担部門既定・can', async () => {
    const c = await as('yamada');
    const r = await c.post('/api/reports', { title: '展示会出張', purpose: '東京ビッグサイト', total_amount: 1, status: 'PAID',
      lines: [line(), line({ category_id: ids.cat.MEETING, amount: 5000, payee: '会議室', description: '打合せ' })] });
    assert.equal(r.status, 201, r.text);
    const d = r.json;
    assert.equal(d.status, 'DRAFT');
    assert.equal(d.report_no, null);
    assert.equal(d.total_amount, 15000);
    assert.equal(d.total_tax, 1363);
    assert.equal(d.version, 1);
    assert.equal(d.round, 0);
    assert.equal(d.applicant_name, '山田 花子');
    assert.equal(d.department_id, ids.dept.SALES);
    assert.equal(d.requires_payment, 1);
    assert.equal(d.reimburse_amount, 15000);
    assert.deepEqual(d.can, { edit: 1, delete: 1, submit: 1, withdraw: 0, cancel: 0, copy: 1 });
    assert.equal(d.lines.length, 2);
    assert.equal(d.lines[0].seq, 1);
    assert.equal(d.lines[0].tax_amount, 909);
    assert.equal(d.lines[0].net_amount, 9091);
    assert.equal(d.lines[0].tax_amount_is_manual, 0);
    assert.equal(d.lines[0].department_id, ids.dept.SALES);
    assert.equal(d.lines[0].category_name, '旅費交通費');
    assert.equal(d.lines[0].settlement_type, 'REIMBURSE');
    assert.equal(d.lines[1].tax_amount, 454);
    assert.deepEqual(d.tasks, []);
    assert.deepEqual(d.history, []);
    assert.equal(d.route_snapshot, null);
    assert.ok(app.db.get("SELECT id FROM audit_logs WHERE action = 'REPORT_CREATE' AND target_id = ?", String(d.id)));
    // 手入力税額
    const m = await c.post('/api/reports', { title: '手入力', lines: [line({ tax_amount: 911 })] });
    assert.equal(m.json.lines[0].tax_amount, 911);
    assert.equal(m.json.lines[0].tax_amount_is_manual, 1);
    assert.equal(m.json.lines[0].auto_tax_amount, 909);
    assert.equal((await c.del(`/api/reports/${m.json.id}`)).status, 200);
  });

  test('プレビュー → 提出 → sato 承認 → takahashi 承認 → APPROVED（標準ルート）', async () => {
    const y = await as('yamada');
    const created = (await y.post('/api/reports', { title: '展示会出張', lines: [line(), line({ category_id: ids.cat.MEETING, amount: 5000 })] })).json;
    const id = created.id;

    const pv = await y.post(`/api/reports/${id}/preview-route`);
    assert.equal(pv.status, 200, pv.text);
    assert.equal(pv.json.matched_route.code, 'R_STD');
    assert.equal(pv.json.by_default, false, 'R_STD は条件なしで通常一致（default フォールバックではない）');
    assert.equal(pv.json.matched_route.is_default, 1);
    assert.deepEqual(pv.json.errors, []);
    assert.deepEqual(pv.json.steps.map((s) => [s.step_name, s.status, s.candidates.map((c) => c.name)]),
      [['部門長承認', 'PENDING', ['佐藤 一郎']], ['経理確認', 'PENDING', ['高橋 誠', '鈴木 恵']]]);

    // version 無し / 不一致
    assert.equal((await y.post(`/api/reports/${id}/submit`, {})).status, 422);
    const stale = await y.post(`/api/reports/${id}/submit`, { version: 99 });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.error.code, 'STALE_VERSION');

    const sub = await y.post(`/api/reports/${id}/submit`, { version: created.version });
    assert.equal(sub.status, 200, sub.text);
    const d = sub.json;
    assert.equal(d.status, 'PENDING');
    assert.equal(d.round, 1);
    assert.equal(d.current_step, 1);
    assert.equal(d.current_step_name, '部門長承認');
    assert.equal(d.version, 2);
    assert.equal(d.route_code, 'R_STD');
    assert.equal(d.route_snapshot.code, 'R_STD');
    assert.equal(d.route_snapshot.steps.length, 2);
    assert.equal(d.report_no, `EXP-${fiscalYear(today(), 4)}-00001`);
    assert.ok(d.submitted_at);
    assert.equal(d.decided_at, null);
    assert.deepEqual(d.can, { edit: 0, delete: 0, submit: 0, withdraw: 1, cancel: 0, copy: 1 });
    assert.equal(d.tasks.length, 2);
    assert.equal(d.tasks[0].is_current, 1);
    assert.deepEqual(d.tasks[0].candidates.map((c) => [c.user_id, c.name, c.is_active, c.is_delegate, c.acted_at, c.action]), [[ids.user.sato, '佐藤 一郎', 1, 0, null, null]]);
    assert.deepEqual(d.history.map((h) => h.action), ['SUBMIT']);
    assert.equal(d.history[0].actor_name, '山田 花子');
    assert.ok(app.db.get("SELECT id FROM audit_logs WHERE action = 'REPORT_SUBMIT' AND target_id = ?", String(id)));

    // 申請者のダッシュボード
    const dash = await y.get('/api/dashboard');
    assert.equal(dash.status, 200);
    assert.deepEqual(Object.keys(dash.json).sort(), ['accounting', 'action_required', 'approvals', 'my_reports']);
    assert.deepEqual(Object.keys(dash.json.my_reports.by_status).sort(), ['APPROVED', 'CANCELLED', 'DRAFT', 'JOURNALIZED', 'PAID', 'PENDING', 'REJECTED', 'RETURNED', 'WITHDRAWN']);
    assert.equal(dash.json.my_reports.by_status.PENDING, 1);
    assert.equal(dash.json.action_required.DRAFT, 1);
    assert.equal(dash.json.my_reports.recent[0].id, id);
    assert.equal(dash.json.my_reports.recent[0].current_step_name, '部門長承認');
    assert.equal(dash.json.my_reports.recent.find((r) => r.status === 'DRAFT').current_step_name, null);
    assert.equal(dash.json.approvals.pending, 0);
    assert.equal(dash.json.accounting, null);

    // 他人（ito）は閲覧不可・編集不可、承認中の本人編集は 409
    const i = await as('ito');
    assert.equal((await i.get(`/api/reports/${id}`)).status, 403);
    assert.equal((await i.put(`/api/reports/${id}`, { title: 'x', version: 2, lines: [line()] })).status, 403);
    assert.ok(app.db.get("SELECT id FROM audit_logs WHERE action = 'ACCESS_DENIED' AND target_type = 'expense_reports' AND target_id = ?", String(id)));
    const edit = await y.put(`/api/reports/${id}`, { title: 'x', version: 2, lines: [line()] });
    assert.equal(edit.status, 409);
    assert.equal(edit.json.error.code, 'STATE_CHANGED');
    assert.equal((await y.del(`/api/reports/${id}`)).status, 409);

    // sato の inbox
    const s = await as('sato');
    let inbox = await s.get('/api/approvals/inbox');
    assert.equal(inbox.status, 200);
    assert.equal(inbox.json.total, 1);
    const item = inbox.json.items[0];
    assert.equal(item.report_id, id);
    assert.equal(item.report_no, d.report_no);
    assert.equal(item.applicant_name, '山田 花子');
    assert.equal(item.department_name, '営業部');
    assert.equal(item.total_amount, 15000);
    assert.equal(item.step_name, '部門長承認');
    assert.equal(item.seq, 1);
    assert.equal(item.total_steps, 2);
    assert.equal(item.mode, 'ANY');
    assert.equal(item.acted_count, 0);
    assert.equal(item.candidate_count, 1);
    assert.equal(item.days_elapsed, 0);
    assert.equal(item.round, 1);
    assert.equal(item.is_resubmit, 0);
    assert.equal((await s.get('/api/dashboard')).json.approvals.pending, 1);
    // 候補者は閲覧できる
    assert.equal((await s.get(`/api/reports/${id}`)).status, 200);
    // 非候補者（ito）の承認は 403
    assert.equal((await i.post(`/api/approvals/${item.task_id}/approve`, {})).status, 403);

    const ap = await s.post(`/api/approvals/${item.task_id}/approve`, { comment: 'OK' });
    assert.equal(ap.status, 200, ap.text);
    assert.equal(ap.json.status, 'PENDING');
    assert.equal(ap.json.current_step, 2);
    assert.equal(ap.json.current_step_name, '経理確認');
    assert.equal(ap.json.version, 3);
    assert.equal(ap.json.tasks[0].status, 'APPROVED');
    assert.equal(ap.json.tasks[0].acted_by, ids.user.sato);
    assert.equal(ap.json.tasks[0].acted_by_name, '佐藤 一郎');
    assert.equal(ap.json.tasks[0].comment, 'OK');
    assert.equal(ap.json.tasks[0].on_behalf, 0);
    assert.equal(ap.json.tasks[0].candidates[0].acted_at !== null, true);
    assert.equal(ap.json.tasks[0].candidates[0].action, 'APPROVE');
    assert.equal(ap.json.tasks[1].is_current, 1);
    assert.equal((await s.get('/api/approvals/inbox')).json.total, 0);
    // 二重操作は 409
    const dup = await s.post(`/api/approvals/${item.task_id}/approve`, {});
    assert.equal(dup.status, 409);
    assert.equal(dup.json.error.code, 'STATE_CHANGED');
    assert.match(dup.json.error.message, /承認中/);
    // 処理済一覧
    const hist = await s.get('/api/approvals/history');
    assert.equal(hist.json.total, 1);
    assert.equal(hist.json.items[0].action, 'APPROVE');
    assert.equal(hist.json.items[0].report_id, id);
    assert.equal(hist.json.items[0].step_name, '部門長承認');

    // takahashi（経理）
    const t = await as('takahashi');
    inbox = await t.get('/api/approvals/inbox');
    assert.equal(inbox.json.total, 1);
    assert.equal(inbox.json.items[0].candidate_count, 2);
    assert.equal(inbox.json.items[0].seq, 2);
    const tdash = await t.get('/api/dashboard');
    assert.equal(tdash.json.approvals.pending, 1);
    assert.deepEqual(tdash.json.accounting, { awaiting_journal: 0, awaiting_payment: 0, draft_journals: 0 });
    const fin = await t.post(`/api/approvals/${inbox.json.items[0].task_id}/approve`, {});
    assert.equal(fin.status, 200, fin.text);
    assert.equal(fin.json.status, 'APPROVED');
    assert.equal(fin.json.current_step, null);
    assert.ok(fin.json.decided_at);
    assert.equal(fin.json.version, 4);
    assert.deepEqual(fin.json.tasks.map((x) => x.status), ['APPROVED', 'APPROVED']);
    assert.deepEqual(fin.json.history.map((h) => h.action), ['SUBMIT', 'APPROVE', 'APPROVE']);
    assert.deepEqual(fin.json.can, { edit: 0, delete: 0, submit: 0, withdraw: 0, cancel: 0, copy: 0 }, '承認者視点では複製も不可');
    assert.deepEqual((await y.get(`/api/reports/${id}`)).json.can, { edit: 0, delete: 0, submit: 0, withdraw: 0, cancel: 0, copy: 1 }, '申請者は複製のみ可');
    assert.equal((await (await as('suzuki')).get('/api/approvals/inbox')).json.total, 0);
    assert.equal((await t.get('/api/dashboard')).json.accounting.awaiting_journal, 1);
    assert.equal(app.db.get("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'APPROVE' AND target_id = ?", String(id)).n, 2);
  });

  test('差戻し（コメント必須）→ 編集 → 再提出 round=2', async () => {
    const y = await as('yamada');
    const d = await createAndSubmit('yamada', { title: '打合せ会議費', lines: [line({ category_id: ids.cat.MEETING, tax_code: 'T08', amount: 3240 }), line({ category_id: ids.cat.MEETING, amount: 5400 })] });
    assert.equal(d.total_amount, 8640);
    const s = await as('sato');
    const taskId = currentTask(d).id;
    const noComment = await s.post(`/api/approvals/${taskId}/return`, {});
    assert.equal(noComment.status, 422);
    assert.equal(noComment.json.error.details[0].field, 'comment');
    const ret = await s.post(`/api/approvals/${taskId}/return`, { comment: '日付が領収書と不一致' });
    assert.equal(ret.status, 200, ret.text);
    assert.equal(ret.json.status, 'RETURNED');
    assert.equal(ret.json.tasks[0].status, 'RETURNED');
    assert.equal(ret.json.tasks[1].status, 'CANCELLED');
    assert.equal(ret.json.latest_return.comment, '日付が領収書と不一致');
    assert.equal(ret.json.latest_return.actor_name, '佐藤 一郎');
    assert.equal(ret.json.latest_return.step_name, '部門長承認');
    assert.deepEqual(ret.json.can, { edit: 0, delete: 0, submit: 0, withdraw: 0, cancel: 0, copy: 0 }, 'sato 視点');

    const mine = await y.get(`/api/reports/${d.id}`);
    assert.deepEqual(mine.json.can, { edit: 1, delete: 0, submit: 1, withdraw: 0, cancel: 1, copy: 1 });
    assert.equal((await y.get('/api/dashboard')).json.action_required.RETURNED, 1);
    const upd = await y.put(`/api/reports/${d.id}`, { title: '打合せ会議費（修正）', version: mine.json.version, lines: [line({ category_id: ids.cat.MEETING, tax_code: 'T08', amount: 3240, expense_date: '2026-09-02' }), line({ category_id: ids.cat.MEETING, amount: 5400, expense_date: '2026-09-02' })] });
    assert.equal(upd.status, 200, upd.text);
    assert.equal(upd.json.title, '打合せ会議費（修正）');
    assert.equal(upd.json.lines[0].expense_date, '2026-09-02');
    assert.equal(upd.json.report_no, d.report_no, '番号は保持');
    const re = await y.post(`/api/reports/${d.id}/submit`, { version: upd.json.version, comment: '日付修正しました' });
    assert.equal(re.status, 200, re.text);
    assert.equal(re.json.status, 'PENDING');
    assert.equal(re.json.round, 2);
    assert.equal(re.json.current_step, 1);
    assert.equal(re.json.tasks.length, 4, '前 round のタスクは残す');
    assert.deepEqual(re.json.tasks.map((t) => [t.round, t.seq, t.status]), [[1, 1, 'RETURNED'], [1, 2, 'CANCELLED'], [2, 1, 'PENDING'], [2, 2, 'PENDING']]);
    const resub = re.json.history.find((h) => h.action === 'RESUBMIT');
    assert.equal(resub.comment, '日付修正しました');
    assert.equal(resub.round, 2);
    assert.equal(resub.detail.previous_route_snapshot.code, 'R_STD');
    const inbox = await s.get('/api/approvals/inbox');
    const it = inbox.json.items.find((x) => x.report_id === d.id);
    assert.equal(it.round, 2);
    assert.equal(it.is_resubmit, 1);
    // 却下は終了状態
    const rej = await s.post(`/api/approvals/${it.task_id}/reject`, { comment: '私費対象のため却下' });
    assert.equal(rej.json.status, 'REJECTED');
    assert.ok(rej.json.decided_at);
    assert.equal((await y.get(`/api/reports/${d.id}`)).json.can.copy, 1);
    // 複製（REJECTED → purpose に再申請元）
    const cp = await y.post(`/api/reports/${d.id}/copy`);
    assert.equal(cp.status, 201, cp.text);
    assert.equal(cp.json.status, 'DRAFT');
    assert.equal(cp.json.report_no, null);
    assert.equal(cp.json.round, 0);
    assert.equal(cp.json.version, 1);
    assert.equal(cp.json.lines.length, 2);
    assert.equal(cp.json.lines[0].expense_date, '2026-09-02');
    assert.equal(cp.json.purpose, `（再申請元: ${d.report_no}）`);
    assert.deepEqual(cp.json.warnings, []);
    assert.equal(cp.json.history[0].action, 'COPY_FROM');
    assert.equal(cp.json.history[0].detail.source_report_no, d.report_no);
    assert.equal((await s.post(`/api/reports/${d.id}/copy`)).status, 403, '複製は本人のみ');
    assert.equal((await y.del(`/api/reports/${cp.json.id}`)).status, 200);
  });

  test('取下げ → 取消。承認中の取消は 409', async () => {
    const y = await as('yamada');
    const d = await createAndSubmit('yamada', { title: '取下げテスト', lines: [line({ amount: 1200 })] });
    const bad = await y.post(`/api/reports/${d.id}/cancel`, { version: d.version });
    assert.equal(bad.status, 409);
    assert.equal(bad.json.error.code, 'STATE_CHANGED');
    const wd = await y.post(`/api/reports/${d.id}/withdraw`, { version: d.version, comment: '入力ミス' });
    assert.equal(wd.status, 200, wd.text);
    assert.equal(wd.json.status, 'WITHDRAWN');
    assert.deepEqual(wd.json.tasks.map((t) => t.status), ['CANCELLED', 'CANCELLED']);
    assert.equal(wd.json.history.at(-1).action, 'WITHDRAW');
    assert.equal(wd.json.history.at(-1).comment, '入力ミス');
    assert.equal((await (await as('sato')).get('/api/approvals/inbox')).json.items.some((x) => x.report_id === d.id), false);
    assert.equal((await y.get('/api/dashboard')).json.action_required.WITHDRAWN, 1);
    assert.equal((await y.post(`/api/reports/${d.id}/withdraw`, { version: wd.json.version })).status, 409);
    const cn = await y.post(`/api/reports/${d.id}/cancel`, { version: wd.json.version });
    assert.equal(cn.status, 200, cn.text);
    assert.equal(cn.json.status, 'CANCELLED');
    assert.equal(cn.json.report_no, d.report_no, '番号は保持（欠番にしない）');
    assert.equal(cn.json.history.at(-1).action, 'CANCEL');
    assert.deepEqual(cn.json.can, { edit: 0, delete: 0, submit: 0, withdraw: 0, cancel: 0, copy: 1 });
    assert.equal((await y.put(`/api/reports/${d.id}`, { title: 'x', version: cn.json.version, lines: [] })).status, 409);
  });

  test('高額 R_HIGH: 役員承認 ALL の 1/2 → 2/2 → 経理 → APPROVED（法人カードは支払不要）', async () => {
    const i = await as('ito');
    const created = (await i.post('/api/reports', { title: '検証機材購入', lines: [line({ category_id: ids.cat.SUPPLY, payment_method_id: ids.pm.CARD, amount: 120000, payee: 'PC専門店' })] })).json;
    assert.equal(created.requires_payment, 0);
    assert.equal(created.reimburse_amount, 0);
    const pv = (await i.post(`/api/reports/${created.id}/preview-route`)).json;
    assert.equal(pv.matched_route.code, 'R_HIGH');
    assert.equal(pv.by_default, false);
    assert.deepEqual(pv.steps.map((s) => s.candidates.map((c) => c.name)), [['田中 健'], ['社長 太郎', '専務 次郎'], ['高橋 誠', '鈴木 恵']]);
    const d = (await i.post(`/api/reports/${created.id}/submit`, { version: created.version })).json;
    assert.equal(d.route_code, 'R_HIGH');
    assert.equal(d.tasks[1].mode, 'ALL');

    const tanaka = await as('tanaka');
    const t1 = (await tanaka.post(`/api/approvals/${currentTask(d).id}/approve`, {})).json;
    assert.equal(t1.current_step, 2);
    const shacho = await as('shacho');
    const senmu = await as('senmu');
    const taskAll = currentTask(t1).id;
    const half = await shacho.post(`/api/approvals/${taskAll}/approve`, { comment: '承認' });
    assert.equal(half.status, 200, half.text);
    assert.equal(half.json.status, 'PENDING');
    assert.equal(half.json.current_step, 2, 'ALL は 1/2 では進まない');
    assert.equal(half.json.tasks[1].status, 'PENDING');
    assert.equal(half.json.tasks[1].acted_by, null);
    const cands = half.json.tasks[1].candidates;
    assert.equal(cands.find((c) => c.user_id === ids.user.shacho).action, 'APPROVE');
    assert.equal(cands.find((c) => c.user_id === ids.user.senmu).acted_at, null);
    assert.equal(half.json.version, d.version + 2, 'ALL の途中承認でも version は進む');
    assert.equal((await shacho.get('/api/approvals/inbox')).json.items.some((x) => x.task_id === taskAll), false, '行動済みは inbox から消える');
    const sInbox = (await senmu.get('/api/approvals/inbox')).json.items.find((x) => x.task_id === taskAll);
    assert.equal(sInbox.acted_count, 1);
    assert.equal(sInbox.candidate_count, 2);
    assert.equal(sInbox.mode, 'ALL');
    assert.equal((await shacho.post(`/api/approvals/${taskAll}/approve`, {})).status, 409, '同じ人の二重承認は 409');
    const full = (await senmu.post(`/api/approvals/${taskAll}/approve`, {})).json;
    assert.equal(full.current_step, 3);
    assert.equal(full.tasks[1].status, 'APPROVED');
    assert.equal(full.tasks[1].acted_by, ids.user.senmu, '最後の承認者');
    const fin = (await (await as('takahashi')).post(`/api/approvals/${currentTask(full).id}/approve`, {})).json;
    assert.equal(fin.status, 'APPROVED');
    assert.equal(fin.requires_payment, 0);
  });

  test('ALL: 無効化された未行動者は完了を妨げない', async () => {
    const i = await as('ito');
    const d = await createAndSubmit('ito', { title: '高額2', lines: [line({ payment_method_id: ids.pm.CARD, amount: 100000 })] });
    const t1 = (await (await as('tanaka')).post(`/api/approvals/${currentTask(d).id}/approve`, {})).json;
    app.db.run('UPDATE users SET is_active = 0 WHERE id = ?', ids.user.senmu);
    try {
      const r = (await (await as('shacho')).post(`/api/approvals/${currentTask(t1).id}/approve`, {})).json;
      assert.equal(r.current_step, 3, '専務が無効なら社長だけで完了');
      assert.equal(r.tasks[1].status, 'APPROVED');
      assert.equal(r.tasks[1].candidates.find((c) => c.user_id === ids.user.senmu).is_active, 0);
    } finally {
      app.db.run('UPDATE users SET is_active = 1 WHERE id = ?', ids.user.senmu);
      delete clients.senmu;
    }
    assert.ok(i);
  });

  test('suzuki の自己申請: 経理確認から本人を SELF 除外 → takahashi 承認後は skip_if_same_approver で自動承認', async () => {
    const su = await as('suzuki');
    const created = (await su.post('/api/reports', { title: '事務用品', lines: [line({ category_id: ids.cat.SUPPLY, amount: 4400 })] })).json;
    const pv = (await su.post(`/api/reports/${created.id}/preview-route`)).json;
    assert.deepEqual(pv.steps.map((s) => [s.status, s.candidates.map((c) => c.name)]), [['PENDING', ['高橋 誠']], ['PENDING', ['高橋 誠']]]);
    const d = (await su.post(`/api/reports/${created.id}/submit`, { version: created.version })).json;
    assert.deepEqual(d.tasks[1].candidates.map((c) => c.user_id), [ids.user.takahashi]);
    const r = (await (await as('takahashi')).post(`/api/approvals/${currentTask(d).id}/approve`, {})).json;
    assert.equal(r.status, 'APPROVED');
    assert.equal(r.tasks[1].status, 'SKIPPED');
    assert.equal(r.tasks[1].skip_reason, 'SAME_APPROVER');
    const skip = r.history.find((h) => h.action === 'SKIP');
    assert.equal(skip.seq, 2);
    assert.equal(skip.detail.skip_reason, 'SAME_APPROVER');
  });

  test('部門長本人の申請は ESCALATE で上位部門長へ。全ステップスキップなら AUTO_APPROVE', async () => {
    const d = await createAndSubmit('sato', { title: '営業部懇親会', lines: [line({ category_id: ids.cat.ENT, amount: 66000 })] });
    assert.equal(d.route_code, 'R_ENT');
    assert.deepEqual(d.tasks[0].candidates.map((c) => c.name), ['社長 太郎']);
    // 社長の申請: 部門長承認は上位なしで NO_CANDIDATE スキップ、経理確認へ
    const top = await createAndSubmit('shacho', { title: '役員会議費', lines: [line({ category_id: ids.cat.MEETING, amount: 12000 })] });
    assert.equal(top.tasks[0].status, 'SKIPPED');
    assert.equal(top.tasks[0].skip_reason, 'NO_CANDIDATE');
    assert.equal(top.current_step, 2);
    assert.equal(top.history.find((h) => h.action === 'SKIP').detail.skip_reason, 'NO_CANDIDATE');
    // 全ステップがスキップされる申請 → 即 APPROVED
    app.db.run(`UPDATE approval_routes SET steps_json = ? WHERE code = 'R_STD'`, JSON.stringify([
      { seq: 1, name: '部門長承認', approver_type: 'DEPT_MANAGER', approver_ref: null, mode: 'ANY', min_amount: 1000000, self_action: 'ESCALATE', on_empty: 'SKIP', skip_if_same_approver: 0 },
      { seq: 2, name: '経理確認', approver_type: 'ROLE', approver_ref: 'ACCOUNTING', mode: 'ANY', min_amount: 1000000, self_action: 'SKIP', on_empty: 'ERROR', skip_if_same_approver: 1 },
    ]));
    try {
      const auto = await createAndSubmit('yamada', { title: '少額', lines: [line({ amount: 500 })] });
      assert.equal(auto.status, 'APPROVED');
      assert.equal(auto.current_step, null);
      assert.ok(auto.decided_at);
      assert.deepEqual(auto.history.map((h) => h.action), ['SUBMIT', 'SKIP', 'SKIP', 'AUTO_APPROVE']);
      assert.deepEqual(auto.tasks.map((t) => t.skip_reason), ['AMOUNT_BELOW', 'AMOUNT_BELOW']);
    } finally {
      app.db.run(`UPDATE approval_routes SET steps_json = ? WHERE code = 'R_STD'`, JSON.stringify([
        { seq: 1, name: '部門長承認', approver_type: 'DEPT_MANAGER', approver_ref: null, mode: 'ANY', min_amount: null, self_action: 'ESCALATE', on_empty: 'SKIP', skip_if_same_approver: 0 },
        { seq: 2, name: '経理確認', approver_type: 'ROLE', approver_ref: 'ACCOUNTING', mode: 'ANY', min_amount: null, self_action: 'SKIP', on_empty: 'ERROR', skip_if_same_approver: 1 },
      ]));
    }
  });

  test('提出時のエラー: NO_DEPARTMENT / 明細なし / 無効化マスタ / NO_ROUTE / NO_APPROVER', async () => {
    const y = await as('yamada');
    const empty = (await y.post('/api/reports', { title: '空', lines: [] })).json;
    const r0 = await y.post(`/api/reports/${empty.id}/submit`, { version: 1 });
    assert.equal(r0.status, 422);
    assert.equal(r0.json.error.details[0].field, 'lines');
    const d = (await y.post('/api/reports', { title: '部門なし', lines: [line()] })).json;
    app.db.run('UPDATE users SET department_id = NULL WHERE id = ?', ids.user.yamada);
    try {
      const r = await y.post(`/api/reports/${d.id}/submit`, { version: d.version });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.code, 'NO_DEPARTMENT');
      const pv = (await y.post(`/api/reports/${d.id}/preview-route`)).json;
      assert.equal(pv.errors[0].code, 'NO_DEPARTMENT');
    } finally {
      app.db.run('UPDATE users SET department_id = ? WHERE id = ?', ids.dept.SALES, ids.user.yamada);
    }
    // 保存後に区分が無効化された
    app.db.run(`UPDATE expense_categories SET is_active = 0 WHERE id = ?`, ids.cat.TRAVEL);
    try {
      const r = await y.post(`/api/reports/${d.id}/submit`, { version: d.version });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.details[0].field, 'lines[0].category_id');
      const cp = (await y.post(`/api/reports/${d.id}/copy`)).json;
      assert.equal(cp.warnings.length, 1);
      assert.equal(cp.warnings[0].path, 'lines[0].category_id');
      await y.del(`/api/reports/${cp.id}`);
    } finally {
      app.db.run(`UPDATE expense_categories SET is_active = 1 WHERE id = ?`, ids.cat.TRAVEL);
    }
    // NO_ROUTE（全ルート無効）
    app.db.run('UPDATE approval_routes SET is_active = 0');
    try {
      const r = await y.post(`/api/reports/${d.id}/submit`, { version: d.version });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.code, 'NO_ROUTE');
    } finally {
      app.db.run('UPDATE approval_routes SET is_active = 1');
    }
    // NO_APPROVER（経理ロール保持者なし・on_empty=ERROR）
    app.db.run(`DELETE FROM user_roles WHERE role_code = 'ACCOUNTING'`);
    try {
      const r = await y.post(`/api/reports/${d.id}/submit`, { version: d.version });
      assert.equal(r.status, 422);
      assert.equal(r.json.error.code, 'NO_APPROVER');
      assert.match(r.json.error.message, /経理確認/);
      assert.equal(app.db.get('SELECT status FROM expense_reports WHERE id = ?', d.id).status, 'DRAFT', 'ロールバック');
      assert.equal(app.db.get('SELECT COUNT(*) AS n FROM approval_tasks WHERE report_id = ?', d.id).n, 0);
    } finally {
      app.db.run(`INSERT INTO user_roles(user_id, role_code) VALUES (?, 'ACCOUNTING'), (?, 'ACCOUNTING')`, ids.user.takahashi, ids.user.suzuki);
    }
    assert.equal((await y.del(`/api/reports/${d.id}`)).status, 200);
    assert.equal((await y.del(`/api/reports/${empty.id}`)).status, 200);
  });

  test('ADMIN 代理承認: on_behalf_of_user_id + comment 必須、申請者本人・自分の申請は 403、履歴 on_behalf=1', async () => {
    const a = await as('admin');
    const d = await createAndSubmit('yamada', { title: '代理テスト', lines: [line({ amount: 3000 })] });
    const taskId = currentTask(d).id;
    // 進行中タスク一覧
    const list = await a.get('/api/admin/approval-tasks?status=PENDING');
    assert.equal(list.status, 200);
    const row = list.json.items.find((x) => x.task_id === taskId);
    assert.ok(row);
    assert.equal(row.report_no, d.report_no);
    assert.equal(row.step_name, '部門長承認');
    assert.equal(row.applicant_name, '山田 花子');
    assert.equal(row.is_current, 1);
    assert.deepEqual(row.candidates.map((c) => [c.user_id, c.name, c.is_active, c.is_delegate]), [[ids.user.sato, '佐藤 一郎', 1, 0]]);
    assert.deepEqual(row.warnings, []);
    assert.equal(row.remaining_active_candidates, 1);
    assert.equal((await (await as('yamada')).get('/api/admin/approval-tasks')).status, 403);

    let r = await a.post(`/api/approvals/${taskId}/approve`, { comment: 'x' });
    assert.equal(r.status, 422);
    assert.equal(r.json.error.details[0].field, 'on_behalf_of_user_id');
    r = await a.post(`/api/approvals/${taskId}/approve`, { on_behalf_of_user_id: ids.user.sato });
    assert.equal(r.status, 422);
    assert.equal(r.json.error.details[0].field, 'comment');
    r = await a.post(`/api/approvals/${taskId}/approve`, { on_behalf_of_user_id: ids.user.yamada, comment: 'x' });
    assert.equal(r.status, 403);
    assert.equal(r.json.error.code, 'SELF_APPROVAL_FORBIDDEN');
    r = await a.post(`/api/approvals/${taskId}/approve`, { on_behalf_of_user_id: ids.user.tanaka, comment: 'x' });
    assert.equal(r.status, 422, '候補外の被代理者');
    r = await a.post(`/api/approvals/${taskId}/approve`, { on_behalf_of_user_id: ids.user.sato, comment: '佐藤部長 出張中のため代理' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.current_step, 2);
    const t0 = r.json.tasks[0];
    assert.equal(t0.status, 'APPROVED');
    assert.equal(t0.acted_by, ids.user.admin, 'acted_by は実操作者');
    assert.equal(t0.acted_by_name, '管理者');
    assert.equal(t0.on_behalf, 1);
    assert.equal(t0.on_behalf_of_user_id, ids.user.sato);
    assert.equal(t0.on_behalf_of_name, '佐藤 一郎');
    assert.equal(t0.candidates[0].acted_by, ids.user.admin);
    assert.equal(t0.candidates[0].acted_by_name, '管理者');
    const h = r.json.history.find((x) => x.action === 'APPROVE');
    assert.equal(h.actor_id, ids.user.admin);
    assert.equal(h.on_behalf, 1);
    assert.equal(h.on_behalf_of_name, '佐藤 一郎');
    const au = app.db.get("SELECT detail_json FROM audit_logs WHERE action = 'APPROVE' AND target_id = ? ORDER BY id DESC", String(d.id));
    assert.equal(JSON.parse(au.detail_json).on_behalf_of_user_id, ids.user.sato);
    // 代理の履歴は admin の処理済一覧に載る
    assert.ok((await a.get('/api/approvals/history')).json.items.some((x) => x.report_id === d.id && x.on_behalf === 1));
    // ADMIN 自身の申請への代理は 403
    const own = await createAndSubmit('admin', { title: '管理者の申請', lines: [line({ amount: 1000 })] });
    const ownTask = currentTask(own);
    assert.deepEqual(ownTask.candidates.map((c) => c.user_id), [ids.user.takahashi]);
    r = await a.post(`/api/approvals/${ownTask.id}/approve`, { on_behalf_of_user_id: ids.user.takahashi, comment: 'x' });
    assert.equal(r.status, 403);
    assert.equal(r.json.error.code, 'SELF_APPROVAL_FORBIDDEN');
    // 経理確認で admin（候補外）が代理差戻し
    const step2 = currentTask((await (await as('yamada')).get(`/api/reports/${d.id}`)).json);
    const ret = await a.post(`/api/approvals/${step2.id}/return`, { on_behalf_of_user_id: ids.user.takahashi, comment: '領収書添付漏れ' });
    assert.equal(ret.status, 200, ret.text);
    assert.equal(ret.json.status, 'RETURNED');
    assert.equal(ret.json.latest_return.on_behalf, 1);
    assert.equal(ret.json.latest_return.on_behalf_of_name, '高橋 誠');
  });

  test('委任: 期間内の代理人が候補に加わり、代理人の承認は委任元の行にも記録される', async () => {
    const t = today();
    app.db.run('UPDATE users SET delegate_user_id = ?, delegate_from = ?, delegate_to = ? WHERE id = ?', ids.user.tanaka, t, t, ids.user.sato);
    try {
      const d = await createAndSubmit('yamada', { title: '委任テスト', lines: [line({ amount: 2000 })] });
      const task = currentTask(d);
      assert.deepEqual(task.candidates.map((c) => [c.user_id, c.is_delegate]), [[ids.user.sato, 0], [ids.user.tanaka, 1]]);
      const tanaka = await as('tanaka');
      const inbox = (await tanaka.get('/api/approvals/inbox')).json.items.find((x) => x.task_id === task.id);
      assert.ok(inbox);
      assert.equal(inbox.is_delegate, 1);
      assert.equal(inbox.candidate_count, 1, '委任先は候補者数に数えない');
      const r = await tanaka.post(`/api/approvals/${task.id}/approve`, { comment: '代理で承認' });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.current_step, 2);
      const t0 = r.json.tasks[0];
      assert.equal(t0.acted_by, ids.user.tanaka);
      const satoRow = t0.candidates.find((c) => c.user_id === ids.user.sato);
      assert.equal(satoRow.acted_by, ids.user.tanaka, '委任元の行にも acted_by=委任先');
      assert.ok(satoRow.acted_at);
      assert.equal(t0.on_behalf, 1);
      assert.equal(t0.on_behalf_of_name, '佐藤 一郎');
      assert.equal((await (await as('sato')).get('/api/approvals/inbox')).json.items.some((x) => x.task_id === task.id), false);
    } finally {
      app.db.run('UPDATE users SET delegate_user_id = NULL, delegate_from = NULL, delegate_to = NULL WHERE id = ?', ids.user.sato);
    }
  });

  /** 委任設定のヘルパ（users を直接更新。テスト後は clearDelegate で戻す） */
  const setDelegate = (uid, did, from, to) => app.db.run('UPDATE users SET delegate_user_id = ?, delegate_from = ?, delegate_to = ? WHERE id = ?', did, from, to, uid);
  const clearDelegate = (uid) => app.db.run('UPDATE users SET delegate_user_id = NULL, delegate_from = NULL, delegate_to = NULL WHERE id = ?', uid);
  /** ito の高額申請（R_HIGH）を提出し tanaka が 1 段目を承認 → 2 段目（役員承認 ALL）が現在ステップの詳細を返す */
  async function submitHighToAllStep() {
    const d = await createAndSubmit('ito', { title: '高額・委任スナップショット', lines: [line({ payment_method_id: ids.pm.CARD, amount: 120000 })] });
    const r = await (await as('tanaka')).post(`/api/approvals/${currentTask(d).id}/approve`, {});
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.current_step, 2);
    return r.json;
  }

  test('委任スナップショット: 期限切れ・提出後設定の委任では ALL を 1 人で完了できない。期間内で委任先が本来候補を兼ねると委任元行が埋まり on_behalf=1（SEC-01 / APR-01）', async () => {
    const t = today();
    const shacho = await as('shacho');
    const senmu = await as('senmu');
    try {
      // (a) 期限切れの委任（専務→社長 2025-08）: 候補に委任先行もスナップショットも無い → 社長だけでは完了しない
      setDelegate(ids.user.senmu, ids.user.shacho, '2025-08-01', '2025-08-31');
      let d = await submitHighToAllStep();
      let task = currentTask(d);
      assert.deepEqual(task.candidates.map((c) => [c.user_id, c.is_delegate, c.delegate_user_id]), [[ids.user.shacho, 0, null], [ids.user.senmu, 0, null]]);
      let r = await shacho.post(`/api/approvals/${task.id}/approve`, {});
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.current_step, 2, '期限切れの委任では専務の行は埋まらない');
      assert.equal(r.json.tasks[1].status, 'PENDING');
      assert.equal(r.json.tasks[1].candidates.find((c) => c.user_id === ids.user.senmu).acted_at, null);
      assert.deepEqual(r.json.history.filter((h) => h.action === 'APPROVE' && h.seq === 2).map((h) => [h.actor_id, h.on_behalf, h.on_behalf_of_user_id]), [[ids.user.shacho, 0, null]]);
      assert.ok((await senmu.get('/api/approvals/inbox')).json.items.some((x) => x.task_id === task.id), '専務の inbox に残る');
      clearDelegate(ids.user.senmu);

      // (b) 提出後に設定した委任（将来期間・当日）は再解決しない（6.3 スナップショット固定）
      for (const [from, to] of [['2030-01-01', '2030-01-31'], [t, t]]) {
        d = await submitHighToAllStep();
        task = currentTask(d);
        setDelegate(ids.user.senmu, ids.user.shacho, from, to);
        r = await shacho.post(`/api/approvals/${task.id}/approve`, {});
        assert.equal(r.status, 200, r.text);
        assert.equal(r.json.current_step, 2, `提出後の委任設定（${from}〜${to}）では専務の行は埋まらない`);
        assert.equal(r.json.tasks[1].candidates.find((c) => c.user_id === ids.user.senmu).acted_at, null);
        clearDelegate(ids.user.senmu);
      }

      // (c) 対照: 委任なし
      d = await submitHighToAllStep();
      task = currentTask(d);
      r = await shacho.post(`/api/approvals/${task.id}/approve`, {});
      assert.equal(r.json.current_step, 2);
      assert.equal(r.json.tasks[1].candidates.find((c) => c.user_id === ids.user.senmu).acted_at, null);

      // (d) 期間内の委任で委任先（社長）が本来候補を兼ねる: 専務行に delegate_user_id=社長 のスナップショット。
      //     提出後に委任を解除しても、社長の承認で専務行が埋まり ALL 完了。履歴は on_behalf=1 / on_behalf_of=専務
      setDelegate(ids.user.senmu, ids.user.shacho, t, t);
      d = await submitHighToAllStep();
      task = currentTask(d);
      assert.deepEqual(task.candidates.map((c) => [c.user_id, c.is_delegate, c.delegate_user_id]), [[ids.user.shacho, 0, null], [ids.user.senmu, 0, ids.user.shacho]]);
      clearDelegate(ids.user.senmu);
      r = await shacho.post(`/api/approvals/${task.id}/approve`, {});
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.current_step, 3, '委任先が本来候補を兼ねる場合は 1 回の承認で ALL 完了');
      assert.equal(r.json.tasks[1].status, 'APPROVED');
      const senmuRow = r.json.tasks[1].candidates.find((c) => c.user_id === ids.user.senmu);
      assert.equal(senmuRow.acted_by, ids.user.shacho);
      assert.equal(senmuRow.action, 'APPROVE');
      const h = r.json.history.find((x) => x.action === 'APPROVE' && x.seq === 2);
      assert.deepEqual([h.actor_id, h.on_behalf, h.on_behalf_of_user_id, h.on_behalf_of_name], [ids.user.shacho, 1, ids.user.senmu, '専務 次郎']);
      assert.deepEqual(h.detail.credited_principal_ids, [ids.user.senmu]);
      assert.equal(h.detail.acted_as_principal, 1);
      const au = app.db.get("SELECT detail_json FROM audit_logs WHERE action = 'APPROVE' AND target_id = ? ORDER BY id DESC", String(d.id));
      assert.deepEqual(JSON.parse(au.detail_json).credited_principal_ids, [ids.user.senmu]);
      assert.equal(JSON.parse(au.detail_json).on_behalf, 1);
    } finally {
      clearDelegate(ids.user.senmu);
    }
  });

  test('委任先（別人）: 提出後の委任解除・変更でも提出時の委任先の承認で委任元行が埋まる。複数委任元は 1 回で埋まり履歴 detail に全員。委任元本人が処理済みなら委任先の席は消える（APR-02 / APR-04 / APR-05）', async () => {
    const t = today();
    const yamada = await as('yamada');
    const senmu = await as('senmu');
    try {
      // 社長→山田、専務→山田（いずれも当日有効）
      setDelegate(ids.user.shacho, ids.user.yamada, t, t);
      setDelegate(ids.user.senmu, ids.user.yamada, t, t);
      let d = await submitHighToAllStep();
      let task = currentTask(d);
      assert.deepEqual(task.candidates.map((c) => [c.user_id, c.is_delegate, c.delegate_user_id]),
        [[ids.user.shacho, 0, ids.user.yamada], [ids.user.senmu, 0, ids.user.yamada], [ids.user.yamada, 1, null]]);
      // 提出後に社長の委任を解除し、専務の委任先を別人（田中）に変えても、提出時のスナップショットで動く
      clearDelegate(ids.user.shacho);
      setDelegate(ids.user.senmu, ids.user.tanaka, t, t);
      const inbox = (await yamada.get('/api/approvals/inbox')).json.items.find((x) => x.task_id === task.id);
      assert.ok(inbox, '委任先の inbox に表示される');
      assert.equal(inbox.is_delegate, 1);
      assert.equal(inbox.candidate_count, 2);
      let r = await yamada.post(`/api/approvals/${task.id}/approve`, { comment: '両名の代理' });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.current_step, 3, '2 人の委任元の行が 1 回で埋まり ALL 完了');
      assert.equal(r.json.tasks[1].status, 'APPROVED');
      for (const uid of [ids.user.shacho, ids.user.senmu]) {
        const row = r.json.tasks[1].candidates.find((c) => c.user_id === uid);
        assert.equal(row.acted_by, ids.user.yamada, `委任元 ${uid} の行に acted_by=委任先`);
        assert.equal(row.action, 'APPROVE');
      }
      const hs = r.json.history.filter((x) => x.action === 'APPROVE' && x.seq === 2);
      assert.equal(hs.length, 1);
      assert.deepEqual([hs[0].actor_id, hs[0].on_behalf, hs[0].on_behalf_of_user_id, hs[0].on_behalf_of_name], [ids.user.yamada, 1, ids.user.shacho, '社長 太郎']);
      assert.deepEqual(hs[0].detail.credited_principal_ids, [ids.user.shacho, ids.user.senmu], '2 人目以降の委任元も detail で追跡できる');
      assert.equal(hs[0].detail.acted_as_principal, 0);
      assert.equal(r.json.tasks[1].on_behalf, 1);
      clearDelegate(ids.user.shacho);
      clearDelegate(ids.user.senmu);

      // 委任元本人（専務）が先に承認 → 委任先（山田）の席は消える: inbox に出ない・承認は 409・ダッシュボード件数も一致
      setDelegate(ids.user.senmu, ids.user.yamada, t, t);
      d = await submitHighToAllStep();
      task = currentTask(d);
      assert.ok((await yamada.get('/api/approvals/inbox')).json.items.some((x) => x.task_id === task.id));
      r = await senmu.post(`/api/approvals/${task.id}/approve`, {});
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.current_step, 2, 'ALL 1/2');
      assert.equal((await yamada.get('/api/approvals/inbox')).json.items.some((x) => x.task_id === task.id), false, '委任元が処理済みなら委任先の inbox から消える');
      const dash = (await yamada.get('/api/dashboard')).json;
      assert.equal(dash.approvals.pending, (await yamada.get('/api/approvals/inbox')).json.total);
      r = await yamada.post(`/api/approvals/${task.id}/approve`, { comment: 'x' });
      assert.equal(r.status, 409);
      assert.equal(r.json.error.code, 'STATE_CHANGED');
      assert.match(r.json.error.message, /委任元が既に処理済み/);
      const dd = (await (await as('ito')).get(`/api/reports/${d.id}`)).json;
      assert.equal(dd.history.filter((x) => x.action === 'APPROVE' && x.seq === 2).length, 1, '無効な承認は履歴に残らない');
      // 社長が承認すれば完了（委任とは無関係）
      r = await (await as('shacho')).post(`/api/approvals/${task.id}/approve`, {});
      assert.equal(r.json.current_step, 3);
    } finally {
      clearDelegate(ids.user.shacho);
      clearDelegate(ids.user.senmu);
    }
  });

  test('ADMIN が候補者を兼ねる ALL: 本人承認後も on_behalf_of_user_id 指定で残りの候補者（無効化済み）を代理承認できる（APR-03）', async () => {
    const a = await as('admin');
    app.db.run("INSERT INTO user_roles(user_id, role_code) VALUES (?, 'EXECUTIVE')", ids.user.admin);
    try {
      let d = await submitHighToAllStep();
      const task = currentTask(d);
      assert.deepEqual(task.candidates.map((c) => c.user_id), [ids.user.admin, ids.user.shacho, ids.user.senmu]);
      // 本人として承認（被代理者の指定なし）→ on_behalf=0
      let r = await a.post(`/api/approvals/${task.id}/approve`, { comment: '本人として' });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.current_step, 2);
      let h = r.json.history.filter((x) => x.action === 'APPROVE' && x.seq === 2);
      assert.deepEqual(h.map((x) => [x.actor_id, x.on_behalf]), [[ids.user.admin, 0]]);
      r = await (await as('shacho')).post(`/api/approvals/${task.id}/approve`, {});
      assert.equal(r.json.current_step, 2, '2/3');
      // 本人の二重承認は 409（代理の案内付き）
      r = await a.post(`/api/approvals/${task.id}/approve`, {});
      assert.equal(r.status, 409);
      assert.match(r.json.error.message, /既にこのタスクを処理済み.*on_behalf_of_user_id/);
      // 専務を無効化 → 残りの有効候補 0（6.6 は代理承認を案内する）
      const dis = await a.put(`/api/admin/users/${ids.user.senmu}`, { is_active: 0 });
      assert.equal(dis.status, 200, dis.text);
      assert.ok(dis.json.affected_tasks.some((x) => x.task_id === task.id && x.remaining_active_candidates === 0));
      const adminTask = (await a.get('/api/admin/approval-tasks?status=PENDING')).json.items.find((x) => x.task_id === task.id);
      assert.ok(adminTask.warnings.some((w) => w.code === 'NO_ACTIVE_CANDIDATE'));
      // 行動済みの ADMIN が専務を被代理者に指定して代理承認 → 完了
      r = await a.post(`/api/approvals/${task.id}/approve`, { on_behalf_of_user_id: ids.user.senmu, comment: '専務 退職のため代理' });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.current_step, 3);
      assert.equal(r.json.tasks[1].status, 'APPROVED');
      assert.equal(r.json.tasks[1].candidates.find((c) => c.user_id === ids.user.senmu).acted_by, ids.user.admin);
      h = r.json.history.filter((x) => x.action === 'APPROVE' && x.seq === 2);
      assert.deepEqual(h.map((x) => [x.actor_id, x.on_behalf, x.on_behalf_of_user_id]), [[ids.user.admin, 0, null], [ids.user.shacho, 0, null], [ids.user.admin, 1, ids.user.senmu]]);
      // 被代理者に自分自身を指定した場合は本人として処理（on_behalf=0）
      d = await submitHighToAllStep();
      const task2 = currentTask(d);
      r = await a.post(`/api/approvals/${task2.id}/approve`, { on_behalf_of_user_id: ids.user.admin, comment: 'x' });
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(r.json.history.filter((x) => x.action === 'APPROVE' && x.seq === 2).map((x) => [x.actor_id, x.on_behalf]), [[ids.user.admin, 0]]);
    } finally {
      app.db.run('UPDATE users SET is_active = 1 WHERE id = ?', ids.user.senmu);
      app.db.run("DELETE FROM user_roles WHERE user_id = ? AND role_code = 'EXECUTIVE'", ids.user.admin);
      delete clients.senmu;                                          // 無効化でセッションが削除されているため作り直す
    }
  });

  test('submit / withdraw / cancel の comment は 1000 文字以内の文字列（超過・非文字列は 422。SEC-02）', async () => {
    const y = await as('yamada');
    const created = (await y.post('/api/reports', { title: 'コメント長', lines: [line({ amount: 1500 })] })).json;
    let r = await y.post(`/api/reports/${created.id}/submit`, { version: created.version, comment: 'あ'.repeat(1001) });
    assert.equal(r.status, 422);
    assert.equal(r.json.error.details[0].field, 'comment');
    r = await y.post(`/api/reports/${created.id}/submit`, { version: created.version, comment: { a: 1 } });
    assert.equal(r.status, 422);
    assert.equal(app.db.get('SELECT status FROM expense_reports WHERE id = ?', created.id).status, 'DRAFT', '422 なら提出されない');
    r = await y.post(`/api/reports/${created.id}/submit`, { version: created.version, comment: 'あ'.repeat(1000) });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.history.find((h) => h.action === 'SUBMIT').comment.length, 1000);
    r = await y.post(`/api/reports/${created.id}/withdraw`, { version: r.json.version, comment: 'x'.repeat(1001) });
    assert.equal(r.status, 422);
    r = await y.post(`/api/reports/${created.id}/withdraw`, { version: (await y.get(`/api/reports/${created.id}`)).json.version, comment: '' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.history.find((h) => h.action === 'WITHDRAW').comment, null);
    r = await y.post(`/api/reports/${created.id}/cancel`, { version: r.json.version, comment: ['x'] });
    assert.equal(r.status, 422);
    r = await y.post(`/api/reports/${created.id}/cancel`, { version: r.json?.version ?? (await y.get(`/api/reports/${created.id}`)).json.version, comment: '  取消  ' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.history.find((h) => h.action === 'CANCEL').comment, '取消');
  });

  test('ACCOUNTING は他人の未提出下書きを閲覧できない（GET 403 / scope=all に含まれない）。ADMIN と本人は可（SEC-06）', async () => {
    const y = await as('yamada');
    const draft = (await y.post('/api/reports', { title: '私的メモ', purpose: '私的メモ', lines: [line({ payee: '個人情報っぽい支払先' })] })).json;
    const t = await as('takahashi');
    let r = await t.get(`/api/reports/${draft.id}`);
    assert.equal(r.status, 403);
    assert.equal(r.json.error.code, 'FORBIDDEN');
    r = await t.get('/api/reports?scope=all&status=DRAFT');
    assert.equal(r.status, 200);
    assert.equal(r.json.items.some((x) => x.id === draft.id), false);
    r = await t.get('/api/reports?scope=all');
    assert.equal(r.json.items.some((x) => x.status === 'DRAFT' && x.applicant_id !== ids.user.takahashi), false);
    // 経理自身の下書きは scope=all でも見える
    const own = (await t.post('/api/reports', { title: '経理自身の下書き', lines: [line({ amount: 700 })] })).json;
    r = await t.get('/api/reports?scope=all&status=DRAFT');
    assert.ok(r.json.items.some((x) => x.id === own.id));
    assert.ok(r.json.items.every((x) => x.applicant_id === ids.user.takahashi));
    // ADMIN は下書きも閲覧できる
    const a = await as('admin');
    assert.equal((await a.get(`/api/reports/${draft.id}`)).status, 200);
    assert.ok((await a.get('/api/reports?scope=all&status=DRAFT')).json.items.some((x) => x.id === draft.id));
    // 提出すれば経理から見える
    assert.equal((await y.post(`/api/reports/${draft.id}/submit`, { version: draft.version })).status, 200);
    assert.equal((await t.get(`/api/reports/${draft.id}`)).status, 200);
    assert.equal((await t.del(`/api/reports/${own.id}`)).status, 200);
  });

  test('ルートテスト（ADMIN）: 保存済み / 未保存定義 / shadowed_by / 警告', async () => {
    const a = await as('admin');
    assert.equal((await (await as('yamada')).post('/api/admin/approval-routes/test', { applicant_id: ids.user.ito, amount: 1 })).status, 403);
    let r = await a.post('/api/admin/approval-routes/test', { applicant_id: ids.user.ito, amount: 150000 });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.matched_route.code, 'R_HIGH');
    assert.equal(r.json.matched, true);
    assert.equal(r.json.by_default, false);
    assert.deepEqual(r.json.shadowed_by, []);
    assert.deepEqual(r.json.steps.map((s) => [s.step_name, s.mode, s.candidates.map((c) => c.name)]),
      [['部門長承認', 'ANY', ['田中 健']], ['役員承認', 'ALL', ['社長 太郎', '専務 次郎']], ['経理確認', 'ANY', ['高橋 誠', '鈴木 恵']]]);
    assert.deepEqual(r.json.errors, []);
    assert.equal(r.json.subject.applicant_name, '伊藤 美咲');
    // 未保存定義（priority 30 → R_HIGH / R_DEV に隠れる）
    const route = { code: 'R_NEW', name: '新ルート', priority: 30, condition_json: { min_amount: 0 },
      steps_json: [{ seq: 1, name: '監査確認', approver_type: 'ROLE', approver_ref: 'EXECUTIVE', mode: 'ANY' }] };
    r = await a.post('/api/admin/approval-routes/test', { applicant_id: ids.user.ito, amount: 150000, route });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.matched_route.code, 'R_NEW');
    assert.deepEqual(r.json.shadowed_by.map((x) => x.code), ['R_HIGH', 'R_DEV', 'R_STD']);
    assert.ok(r.json.warnings.some((w) => w.code === 'SHADOWED'));
    assert.deepEqual(r.json.steps[0].candidates.map((c) => c.name), ['社長 太郎', '専務 次郎']);
    // priority 5 なら誰にも隠れない。候補 0 人 + on_empty=ERROR は警告
    r = await a.post('/api/admin/approval-routes/test', { applicant_id: ids.user.yamada, amount: 100, route: { ...route, priority: 5, steps_json: [{ seq: 1, name: '監査確認', approver_type: 'ROLE', approver_ref: 'ADMIN', self_action: 'SKIP' }, { seq: 2, name: '本人', approver_type: 'USER', approver_ref: ids.user.yamada, on_empty: 'ERROR' }] } });
    assert.deepEqual(r.json.shadowed_by, []);
    assert.equal(r.json.steps[0].candidates[0].name, '管理者');
    assert.equal(r.json.steps[1].status, 'SKIPPED');
    assert.equal(r.json.steps[1].skip_reason, 'SELF');
    r = await a.post('/api/admin/approval-routes/test', { applicant_id: ids.user.yamada, amount: 100, route: { ...route, steps_json: [{ seq: 1, name: '監査確認', approver_type: 'ROLE', approver_ref: 'EXECUTIVE', min_amount: 1000000 }] } });
    assert.ok(r.json.warnings.some((w) => w.code === 'ALL_SKIPPED'));
    // 定義エラーは 422（route. 接頭辞）
    r = await a.post('/api/admin/approval-routes/test', { applicant_id: ids.user.yamada, amount: 100, route: { ...route, steps_json: [{ seq: 1, name: '', approver_type: 'USER', approver_ref: 999 }] } });
    assert.equal(r.status, 422);
    assert.ok(r.json.error.details.some((d) => d.field === 'route.steps_json[0].name'));
    assert.ok(r.json.error.details.some((d) => d.field === 'route.steps_json[0].approver_ref'));
    // 条件不一致の未保存定義は matched_route=null + 警告、ステップは評価される
    r = await a.post('/api/admin/approval-routes/test', { applicant_id: ids.user.yamada, amount: 100, route: { ...route, condition_json: { min_amount: 999999 } } });
    assert.equal(r.json.matched_route, null);
    assert.ok(r.json.warnings.some((w) => w.code === 'CONDITION_NOT_MATCHED'));
    assert.equal(r.json.steps.length, 1);
    // 入力エラー
    assert.equal((await a.post('/api/admin/approval-routes/test', { amount: 1 })).status, 422);
    assert.equal((await a.post('/api/admin/approval-routes/test', { applicant_id: 9999, amount: 1 })).status, 422);
  });

  test('一覧: scope / status / q / ページング。scope=all は経理・管理者のみ', async () => {
    const y = await as('yamada');
    let r = await y.get('/api/reports?scope=mine&limit=2');
    assert.equal(r.status, 200);
    assert.equal(r.json.items.length, 2);
    assert.ok(r.json.total > 2);
    assert.deepEqual(Object.keys(r.json.items[0]).sort(), ['applicant_id', 'applicant_name', 'created_at', 'current_step', 'current_step_name', 'decided_at', 'department_id', 'department_name', 'id', 'line_count', 'report_no', 'requires_payment', 'round', 'status', 'submitted_at', 'title', 'total_amount', 'total_tax', 'updated_at', 'version']);
    assert.ok(r.json.items.every((x) => x.applicant_id === ids.user.yamada));
    r = await y.get('/api/reports?status=CANCELLED');
    assert.ok(r.json.items.length >= 1);
    assert.ok(r.json.items.every((x) => x.status === 'CANCELLED'));
    r = await y.get('/api/reports?status=BOGUS');
    assert.equal(r.status, 422);
    r = await y.get('/api/reports?q=' + encodeURIComponent('展示会'));
    assert.ok(r.json.items.length >= 1);
    assert.ok(r.json.items.every((x) => x.title.includes('展示会')));
    r = await y.get('/api/reports?q=%25');
    assert.equal(r.json.total, 0, 'LIKE のワイルドカードはエスケープ');
    assert.equal((await y.get('/api/reports?scope=all')).status, 403);
    const t = await as('takahashi');
    r = await t.get('/api/reports?scope=all&status=APPROVED,PENDING');
    assert.equal(r.status, 200);
    assert.ok(r.json.items.some((x) => x.applicant_id !== ids.user.takahashi));
    assert.ok(r.json.items.every((x) => x.status === 'APPROVED' || x.status === 'PENDING'));
    r = await t.get('/api/reports?scope=all&applicant_id=' + ids.user.ito);
    assert.ok(r.json.items.every((x) => x.applicant_id === ids.user.ito));
    // 経理は他人の詳細を閲覧できる
    assert.equal((await t.get(`/api/reports/${r.json.items[0].id}`)).status, 200);
    assert.equal((await y.get('/api/reports/999999')).status, 404);
    assert.equal((await y.get('/api/reports/abc')).status, 404);
  });
});
