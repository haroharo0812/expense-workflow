/**
 * tests/journals-api.test.js — 仕訳 API（src/api/journals.js + src/services/journals.js）の e2e テスト
 *
 * サーバを in-process 起動（seedSamples:false。マスタのみ）し、申請フィクスチャは SQL で直接投入する
 * （B1 の services には依存しない）。
 *   フロー: pending-reports → preview → generate → update → confirm → JOURNALIZED → J_PAY generate/confirm → PAID
 *          → cancel（PAYMENT_EXISTS / 巻き戻し）→ ADV のみで AUTO_PAID → exports（20 列・BOM・引用符・mark_exported）
 *          → reverse（反対仕訳）→ DRAFT 破棄 → 一覧フィルタ → 権限 403
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { makeClient, startTestServer } from './helpers.js';

/* ------------------------------------------------------------------ */
/* フィクスチャ                                                        */
/* ------------------------------------------------------------------ */

/**
 * 申請と明細を SQL で投入する。
 * @param {object} db
 * @param {{applicant: string, title: string, status?: string, reportNo: string, decidedAt?: string, lines: object[]}} spec
 *   lines[]: { cat: 'TRAVEL', pm: 'CASH', tax: 'T10', amount, tax_amount, date?, payee?, description?, invoice_no?, dept? }
 * @returns {number} report id
 */
function fixtureReport(db, spec) {
  const u = db.get('SELECT id, department_id FROM users WHERE login_id = ?', spec.applicant);
  const total = spec.lines.reduce((s, l) => s + l.amount, 0);
  const tax = spec.lines.reduce((s, l) => s + l.tax_amount, 0);
  const now = '2026-09-01T09:00:00+09:00';
  const r = db.run(
    `INSERT INTO expense_reports(report_no, applicant_id, department_id, title, purpose, total_amount, total_tax, status, route_id, route_snapshot_json,
                                 current_step, round, submitted_at, decided_at, journalized_at, paid_at, created_at, updated_at, version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 1, ?, ?, NULL, NULL, ?, ?, 3)`,
    spec.reportNo, u.id, u.department_id, spec.title, spec.purpose ?? '', total, tax, spec.status ?? 'APPROVED',
    now, spec.decidedAt ?? '2026-09-03T11:00:00+09:00', now, now);
  const id = Number(r.lastInsertRowid);
  spec.lines.forEach((l, i) => {
    const cat = db.get('SELECT id FROM expense_categories WHERE code = ?', l.cat);
    const pm = db.get('SELECT id FROM payment_methods WHERE code = ?', l.pm);
    const dept = l.dept ? db.get('SELECT id FROM departments WHERE code = ?', l.dept) : null;
    db.run(
      `INSERT INTO expense_lines(report_id, seq, expense_date, category_id, payment_method_id, tax_code, department_id, amount, tax_amount,
                                 tax_amount_is_manual, has_qualified_invoice, payee, description, invoice_no)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?)`,
      id, i + 1, l.date ?? '2026-08-20', cat.id, pm.id, l.tax ?? 'T10', dept ? dept.id : u.department_id, l.amount, l.tax_amount,
      l.payee ?? null, l.description ?? null, l.invoice_no ?? null);
  });
  return id;
}

/**
 * CSV を行×列に分解する（"…" と "" のエスケープ、CRLF 対応）。
 * @param {string} text
 * @returns {string[][]}
 */
function parseCsv(text) {
  const rows = []; let row = []; let cell = ''; let inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else inQ = false; } else cell += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\r' && text[i + 1] === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; i++; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

/* ------------------------------------------------------------------ */
/* テスト                                                              */
/* ------------------------------------------------------------------ */

describe('journals API', () => {
  let app; let db; let acc; let tpl; let reportA; let reportB;
  const S = {};                                                   // テスト間で引き継ぐ状態

  before(async () => {
    app = await startTestServer({ seedSamples: false });
    db = app.db;
    tpl = Object.fromEntries(db.all('SELECT id, code FROM journal_templates').map((t) => [t.code, Number(t.id)]));
    reportA = fixtureReport(db, {
      applicant: 'yamada', title: '展示会出張', reportNo: 'EXP-2026-00002', status: 'APPROVED',
      lines: [
        { cat: 'TRAVEL', pm: 'CASH', tax: 'T10', amount: 10000, tax_amount: 909, payee: 'JR東日本', description: '新幹線', invoice_no: 'T1234567890123' },
        { cat: 'MEETING', pm: 'CASH', tax: 'T10', amount: 5000, tax_amount: 454, payee: '喫茶店', description: '打合せ' },
      ],
    });
    reportB = fixtureReport(db, {
      applicant: 'ito', title: '出張仮払精算', reportNo: 'EXP-2026-00010', status: 'APPROVED',
      lines: [{ cat: 'TRAVEL', pm: 'ADV', tax: 'T10', amount: 30000, tax_amount: 2727, payee: '航空会社' }],
    });
    acc = makeClient(app.baseUrl);
    await acc.login('takahashi');
  });
  after(async () => { await app.close(); });

  test('権限: ACCOUNTING 以外は 403（監査 ACCESS_DENIED）、未ログインは 401', async () => {
    const y = makeClient(app.baseUrl);
    await y.login('yamada');
    const r = await y.get('/api/journals');
    assert.equal(r.status, 403);
    assert.equal(r.json.error.code, 'FORBIDDEN');
    assert.ok(db.get("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'ACCESS_DENIED'").n >= 1);
    const anon = makeClient(app.baseUrl);
    assert.equal((await anon.get('/api/journals/pending-reports')).status, 401);
    // preview は ADMIN も可
    const adm = makeClient(app.baseUrl);
    await adm.login('admin', 'admin1234');
    const p = await adm.post('/api/journals/preview', { report_id: reportA, template_id: tpl.J_STD });
    assert.equal(p.status, 200, p.text);
    assert.equal((await adm.get('/api/journals')).status, 403);
  });

  test('pending-reports: 仕訳待ちに A・B（requires_payment / reimburse_amount / draft_entry_id）', async () => {
    const r = await acc.get('/api/journals/pending-reports');
    assert.equal(r.status, 200, r.text);
    assert.equal(typeof r.json.total, 'number');
    const a = r.json.items.find((x) => x.id === reportA);
    const b = r.json.items.find((x) => x.id === reportB);
    assert.ok(a && b);
    assert.deepEqual([a.event, a.kind, a.requires_payment, a.reimburse_amount, a.draft_entry_id, a.applicant_name, a.department_name, a.status],
      ['APPROVAL', 'journal', 1, 15000, null, '山田 花子', '営業部', 'APPROVED']);
    assert.deepEqual([b.requires_payment, b.reimburse_amount], [0, 0]);
    const p = await acc.get('/api/journals/pending-reports?kind=payment');
    assert.equal(p.json.total, 0);
  });

  test('preview（J_STD）: 4 行・貸借 15,000・計上日 = 承認日', async () => {
    const r = await acc.post('/api/journals/preview', { report_id: reportA, template_id: tpl.J_STD });
    assert.equal(r.status, 200, r.text);
    const j = r.json;
    assert.equal(j.ok, true);
    assert.equal(j.lines.length, 4);
    assert.deepEqual(j.totals, { debit: 15000, credit: 15000, difference: 0 });
    assert.equal(j.entry.entry_date, '2026-09-03');
    assert.equal(j.entry.description, '経費精算 EXP-2026-00002 山田 花子');
    assert.deepEqual(j.lines.map((l) => [l.side, l.account_code, l.amount]), [['DR', '6110', 9091], ['DR', '6140', 4546], ['DR', '1310', 1363], ['CR', '2110', 15000]]);
    assert.equal(j.lines[3].partner_name, '山田 花子');
    assert.equal(j.report.requires_payment, 1);
    assert.equal(j.template.code, 'J_STD');
    assert.equal(db.get('SELECT COUNT(*) AS n FROM journal_entries').n, 0);   // 保存しない
  });

  test('preview: 未保存テンプレート（貸借不一致）→ 422 JOURNAL_UNBALANCED に行とヒント、定義不正 → 422 VALIDATION', async () => {
    const unbalanced = {
      event: 'APPROVAL', tax_mode: 'EXCLUSIVE', entry_date_source: 'APPROVED_AT', description_template: '{report_no}',
      lines_json: [
        { seq: 1, side: 'DR', account_source: 'CATEGORY', amount_source: 'NET', group_by: 'CATEGORY' },
        { seq: 2, side: 'CR', account_source: 'PAYMENT_METHOD', amount_source: 'GROSS', group_by: 'PAYMENT_METHOD' },
      ],
    };
    let r = await acc.post('/api/journals/preview', { report_id: reportA, template: unbalanced });
    assert.equal(r.status, 422, r.text);
    assert.equal(r.json.error.code, 'JOURNAL_UNBALANCED');
    assert.equal(r.json.error.details.difference, -1363);
    assert.equal(r.json.error.details.lines.length, 3);
    assert.ok(Array.isArray(r.json.error.details.hints) && r.json.error.details.hints.length >= 1);
    assert.ok(r.json.error.details.breakdown.length >= 2);

    r = await acc.post('/api/journals/preview', { report_id: reportA, template: { ...unbalanced, tax_mode: 'INCLUSIVE' } });
    assert.equal(r.status, 422);
    assert.equal(r.json.error.code, 'VALIDATION');
    assert.ok(r.json.error.details.some((d) => d.path === 'template.lines_json[0].amount_source'));

    // J_PAY を APPROVED の申請でプレビュー（任意の申請で可）。entry_date は TODAY のとき採用
    r = await acc.post('/api/journals/preview', { report_id: reportA, template_id: tpl.J_PAY, entry_date: '2026-09-10' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.entry.entry_date, '2026-09-10');
    r = await acc.post('/api/journals/preview', { report_id: reportA, template_id: tpl.J_STD, entry_date: 'bad' });
    assert.equal(r.status, 422);
    r = await acc.post('/api/journals/preview', { report_id: 999999, template_id: tpl.J_STD });
    assert.equal(r.status, 404);
  });

  test('generate（J_STD）→ 201 DRAFT。再実行は 409 JOURNAL_DRAFT_EXISTS。PAYMENT テンプレートは 422', async () => {
    let r = await acc.post('/api/journals/generate', { report_id: reportA, template_id: tpl.J_STD });
    assert.equal(r.status, 201, r.text);
    const j = r.json;
    S.entryA = j.id;
    assert.equal(j.status, 'DRAFT');
    assert.equal(j.entry_no, null);
    assert.equal(j.version, 1);
    assert.equal(j.event, 'APPROVAL');
    assert.equal(j.kind, '承認');
    assert.equal(j.lines.length, 4);
    assert.deepEqual(j.lines[0].source_line_ids.length, 1);
    assert.equal(j.template.code, 'J_STD');
    assert.equal(j.report.id, reportA);
    assert.equal(j.report.status, 'APPROVED');
    assert.deepEqual(j.totals, { debit: 15000, credit: 15000, difference: 0 });
    assert.equal(db.get("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'JOURNAL_GENERATE' AND target_id = ?", String(j.id)).n, 1);

    r = await acc.post('/api/journals/generate', { report_id: reportA, template_id: tpl.J_STD });
    assert.equal(r.status, 409);
    assert.equal(r.json.error.code, 'JOURNAL_DRAFT_EXISTS');
    assert.equal(r.json.error.details.entry_id, S.entryA);

    const p = await acc.get('/api/journals/pending-reports?kind=journal');
    assert.equal(p.json.items.find((x) => x.id === reportA).draft_entry_id, S.entryA);

    r = await acc.post('/api/journals/generate', { report_id: reportB, template_id: tpl.J_PAY });
    assert.equal(r.status, 422);
    assert.ok(r.json.error.details.some((d) => d.path === 'template_id'));
    r = await acc.post('/api/journals/generate', { report_id: reportB });
    assert.equal(r.status, 422);
  });

  test('update（DRAFT 全置換）: 摘要変更・version、STALE_VERSION、科目不正 422', async () => {
    const cur = (await acc.get(`/api/journals/${S.entryA}`)).json;
    const lines = cur.lines.map((l) => ({
      side: l.side, account_code: l.account_code, department_id: l.department_id, partner_user_id: l.partner_user_id, partner_name: l.partner_name,
      tax_code: l.tax_code, tax_amount: l.tax_amount, tax_calc_kind: l.tax_calc_kind, amount: l.amount, description: l.description, source_line_ids: l.source_line_ids,
    }));
    lines[0].description = '=危険な摘要 "引用"';                 // CSV の数式インジェクション対策と "" エスケープの検証用
    let r = await acc.put(`/api/journals/${S.entryA}`, { version: 1, entry_date: cur.entry_date, description: '経費精算 展示会（修正）', lines });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.version, 2);
    assert.equal(r.json.description, '経費精算 展示会（修正）');
    assert.equal(r.json.lines[0].description, '=危険な摘要 "引用"');
    assert.equal(r.json.lines[0].account_name, '旅費交通費');       // スナップショット名称はサーバが再解決
    assert.equal(r.json.lines.length, 4);

    r = await acc.put(`/api/journals/${S.entryA}`, { version: 1, lines });
    assert.equal(r.status, 409);
    assert.equal(r.json.error.code, 'STALE_VERSION');

    r = await acc.put(`/api/journals/${S.entryA}`, { version: 2, lines: [{ ...lines[0], account_code: '9999' }, ...lines.slice(1)] });
    assert.equal(r.status, 422);
    assert.ok(r.json.error.details.some((d) => d.path === 'lines[0].account_code'));
    r = await acc.put(`/api/journals/${S.entryA}`, { version: 2, lines: [{ ...lines[0], amount: 0 }] });
    assert.equal(r.status, 422);
    assert.ok(r.json.error.details.some((d) => d.path === 'lines[0].amount'));
  });

  test('confirm: STALE_VERSION → 409、不一致 DRAFT は 422 JOURNAL_UNBALANCED、成功で採番・JOURNALIZED・履歴 JOURNALIZE', async () => {
    let r = await acc.post(`/api/journals/${S.entryA}/confirm`, { version: 1 });
    assert.equal(r.status, 409);
    assert.equal(r.json.error.code, 'STALE_VERSION');

    // 一時的に不一致にして確定 → 422
    const cur = (await acc.get(`/api/journals/${S.entryA}`)).json;
    const lines = cur.lines.map((l) => ({ side: l.side, account_code: l.account_code, amount: l.amount, tax_code: l.tax_code, description: l.description, partner_user_id: l.partner_user_id, department_id: l.department_id }));
    r = await acc.put(`/api/journals/${S.entryA}`, { version: 2, lines: [...lines.slice(0, 3), { ...lines[3], amount: 15001 }] });
    assert.equal(r.status, 200, r.text);
    r = await acc.post(`/api/journals/${S.entryA}/confirm`, { version: 3 });
    assert.equal(r.status, 422);
    assert.equal(r.json.error.code, 'JOURNAL_UNBALANCED');
    r = await acc.put(`/api/journals/${S.entryA}`, { version: 3, lines });
    assert.equal(r.status, 200, r.text);

    r = await acc.post(`/api/journals/${S.entryA}/confirm`, { version: 4 });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.status, 'CONFIRMED');
    assert.equal(r.json.entry_no, 'JE-2026-00001');
    assert.equal(r.json.version, 5);
    assert.equal(r.json.confirmed_by_name, '高橋 誠');
    assert.ok(r.json.confirmed_at);
    assert.equal(r.json.report.status, 'JOURNALIZED');
    const rep = db.get('SELECT * FROM expense_reports WHERE id = ?', reportA);
    assert.equal(rep.status, 'JOURNALIZED');
    assert.ok(rep.journalized_at);
    assert.equal(rep.paid_at, null);
    assert.equal(rep.version, 4);                                   // 3 → 4
    const h = db.all("SELECT action, comment FROM approval_history WHERE report_id = ? ORDER BY id", reportA);
    assert.deepEqual(h.map((x) => x.action), ['JOURNALIZE']);
    assert.equal(db.get("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'JOURNAL_CONFIRM'").n, 1);

    r = await acc.post(`/api/journals/${S.entryA}/confirm`, { version: 5 });
    assert.equal(r.status, 409);
    assert.equal(r.json.error.code, 'STATE_CHANGED');
    r = await acc.put(`/api/journals/${S.entryA}`, { version: 5, lines });
    assert.equal(r.status, 409);
    r = await acc.del(`/api/journals/${S.entryA}`);
    assert.equal(r.status, 409);
  });

  test('支払待ち → J_PAY generate / confirm → PAID・履歴 PAY', async () => {
    let p = await acc.get('/api/journals/pending-reports?kind=payment');
    assert.equal(p.json.total, 1);
    assert.deepEqual([p.json.items[0].id, p.json.items[0].event, p.json.items[0].status], [reportA, 'PAYMENT', 'JOURNALIZED']);
    p = await acc.get('/api/journals/pending-reports?kind=journal');
    assert.equal(p.json.items.some((x) => x.id === reportA), false);

    let r = await acc.post('/api/journals/generate', { report_id: reportA, template_id: tpl.J_STD });
    assert.equal(r.status, 422);                                    // JOURNALIZED には PAYMENT テンプレートのみ
    r = await acc.post('/api/journals/generate', { report_id: reportA, template_id: tpl.J_PAY, entry_date: '2026-09-04' });
    assert.equal(r.status, 201, r.text);
    S.payA = r.json.id;
    assert.equal(r.json.event, 'PAYMENT');
    assert.equal(r.json.kind, '支払');
    assert.equal(r.json.entry_date, '2026-09-04');
    assert.deepEqual(r.json.lines.map((l) => [l.side, l.account_code, l.amount, l.partner_name]), [['DR', '2110', 15000, '山田 花子'], ['CR', '1120', 15000, null]]);

    r = await acc.post(`/api/journals/${S.payA}/confirm`, { version: 1 });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.entry_no, 'JE-2026-00002');
    assert.equal(r.json.report.status, 'PAID');
    const rep = db.get('SELECT status, paid_at, version FROM expense_reports WHERE id = ?', reportA);
    assert.equal(rep.status, 'PAID');
    assert.ok(rep.paid_at);
    assert.equal(rep.version, 5);
    const h = db.all('SELECT action FROM approval_history WHERE report_id = ? ORDER BY id', reportA).map((x) => x.action);
    assert.deepEqual(h, ['JOURNALIZE', 'PAY']);
    assert.equal((await acc.get('/api/journals/pending-reports')).json.items.some((x) => x.id === reportA), false);
  });

  test('cancel: APPROVAL 仕訳は支払仕訳が残っていると 409 PAYMENT_EXISTS。reason 必須。PAYMENT → JOURNALIZED、APPROVAL → APPROVED', async () => {
    let r = await acc.post(`/api/journals/${S.entryA}/cancel`, { version: 5, reason: '誤り' });
    assert.equal(r.status, 409);
    assert.equal(r.json.error.code, 'PAYMENT_EXISTS');
    assert.equal(r.json.error.details.entry_id, S.payA);

    r = await acc.post(`/api/journals/${S.payA}/cancel`, { version: 2 });
    assert.equal(r.status, 422);
    assert.ok(r.json.error.details.some((d) => d.path === 'reason'));
    r = await acc.post(`/api/journals/${S.payA}/cancel`, { version: 1, reason: 'x' });
    assert.equal(r.status, 409);
    assert.equal(r.json.error.code, 'STALE_VERSION');

    r = await acc.post(`/api/journals/${S.payA}/cancel`, { version: 2, reason: '振込日誤り' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.status, 'CANCELLED');
    assert.equal(r.json.entry_no, 'JE-2026-00002');                 // 番号は保持
    assert.equal(r.json.cancel_reason, '振込日誤り');
    assert.equal(r.json.cancelled_by_name, '高橋 誠');
    assert.equal(r.json.report.status, 'JOURNALIZED');
    let rep = db.get('SELECT status, paid_at, journalized_at FROM expense_reports WHERE id = ?', reportA);
    assert.equal(rep.status, 'JOURNALIZED');
    assert.equal(rep.paid_at, null);
    assert.ok(rep.journalized_at);

    r = await acc.post(`/api/journals/${S.entryA}/cancel`, { version: 5, reason: '科目誤り' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.status, 'CANCELLED');
    assert.equal(r.json.report.status, 'APPROVED');
    rep = db.get('SELECT status, paid_at, journalized_at, version FROM expense_reports WHERE id = ?', reportA);
    assert.deepEqual([rep.status, rep.paid_at, rep.journalized_at, rep.version], ['APPROVED', null, null, 7]);
    const h = db.all('SELECT action, comment FROM approval_history WHERE report_id = ? ORDER BY id', reportA);
    assert.deepEqual(h.map((x) => x.action), ['JOURNALIZE', 'PAY', 'CANCEL_JOURNAL', 'CANCEL_JOURNAL']);
    assert.equal(h[3].comment, '科目誤り');
    assert.equal(db.get("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'JOURNAL_CANCEL'").n, 2);

    // 取消済みは再取消不可
    r = await acc.post(`/api/journals/${S.entryA}/cancel`, { version: 6, reason: 'again' });
    assert.equal(r.status, 409);
    assert.equal(r.json.error.code, 'STATE_CHANGED');
  });

  test('再生成 → 確定（採番は続き番号）→ JOURNALIZED に戻る', async () => {
    let r = await acc.post('/api/journals/generate', { report_id: reportA, template_id: tpl.J_STD });
    assert.equal(r.status, 201, r.text);
    S.entryA2 = r.json.id;
    // CSV の数式インジェクション対策と "" エスケープを CSV 出力で検証するため、1 行目の摘要を細工して確定する
    const lines = r.json.lines.map((l) => ({ side: l.side, account_code: l.account_code, department_id: l.department_id, partner_user_id: l.partner_user_id, tax_code: l.tax_code, tax_amount: l.tax_amount, tax_calc_kind: l.tax_calc_kind, amount: l.amount, description: l.description, source_line_ids: l.source_line_ids }));
    lines[0].description = '=危険な摘要 "引用"';
    r = await acc.put(`/api/journals/${S.entryA2}`, { version: 1, lines });
    assert.equal(r.status, 200, r.text);
    r = await acc.post(`/api/journals/${S.entryA2}/confirm`, { version: 2 });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.entry_no, 'JE-2026-00003');
    assert.equal(r.json.report.status, 'JOURNALIZED');
  });

  test('ADV のみ（支払要否なし）: 承認仕訳の確定と同時に PAID・履歴 AUTO_PAID', async () => {
    let r = await acc.post('/api/journals/generate', { report_id: reportB, template_id: tpl.J_STD });
    assert.equal(r.status, 201, r.text);
    assert.deepEqual(r.json.lines.map((l) => [l.side, l.account_code, l.amount]), [['DR', '6110', 27273], ['DR', '1310', 2727], ['CR', '1320', 30000]]);
    assert.equal(r.json.report.requires_payment, 0);
    S.entryB = r.json.id;
    r = await acc.post(`/api/journals/${S.entryB}/confirm`, { version: 1 });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.report.status, 'PAID');
    const rep = db.get('SELECT status, journalized_at, paid_at FROM expense_reports WHERE id = ?', reportB);
    assert.equal(rep.status, 'PAID');
    assert.ok(rep.journalized_at);
    assert.equal(rep.journalized_at, rep.paid_at);
    const h = db.all('SELECT action, comment FROM approval_history WHERE report_id = ? ORDER BY id', reportB);
    assert.deepEqual(h.map((x) => [x.action, x.comment]), [['JOURNALIZE', null], ['AUTO_PAID', '支払不要（立替払いの明細なし）']]);
    // 支払待ちには出ない・支払仕訳は作れない
    assert.equal((await acc.get('/api/journals/pending-reports?kind=payment')).json.items.some((x) => x.id === reportB), false);
    r = await acc.post('/api/journals/generate', { report_id: reportB, template_id: tpl.J_PAY });
    assert.equal(r.status, 409);
    assert.equal(r.json.error.code, 'STATE_CHANGED');
    // 取消すると APPROVED に戻る（AUTO_PAID の PAID から）
    r = await acc.post(`/api/journals/${S.entryB}/cancel`, { version: 2, reason: 'テスト取消' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.report.status, 'APPROVED');
    assert.deepEqual({ ...db.get('SELECT status, journalized_at, paid_at FROM expense_reports WHERE id = ?', reportB) }, { status: 'APPROVED', journalized_at: null, paid_at: null });
    r = await acc.post('/api/journals/generate', { report_id: reportB, template_id: tpl.J_STD });
    assert.equal(r.status, 201, r.text);
    S.entryB2 = r.json.id;
    r = await acc.post(`/api/journals/${S.entryB2}/confirm`, { version: 1 });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.report.status, 'PAID');
  });

  test('exports: DRAFT 指定は 422、既定は CONFIRMED のみ・20 列・BOM・CRLF・引用符・mark_exported・監査', async () => {
    let r = await acc.post('/api/journals/exports', { from: '2026-01-01', to: '2099-12-31', status: ['DRAFT'] });
    assert.equal(r.status, 422);
    assert.ok(r.json.error.details.some((d) => d.path === 'status'));
    r = await acc.post('/api/journals/exports', { from: '2026-13-01', to: '2099-12-31' });
    assert.equal(r.status, 422);
    r = await acc.post('/api/journals/exports', { from: '2026-12-31', to: '2026-01-01' });
    assert.equal(r.status, 422);

    // mark_exported に文字列 'false' / '0' を渡しても出力済みにしない（ACC-2）
    for (const v of ['false', '0']) {
      r = await acc.post('/api/journals/exports', { from: '2026-01-01', to: '2099-12-31', mark_exported: v });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.headers.get('x-export-count'), '2');
      const still = db.all('SELECT status, exported_at FROM journal_entries WHERE id IN (?, ?)', S.entryA2, S.entryB2);
      assert.ok(still.every((e) => e.status === 'CONFIRMED' && e.exported_at === null), `mark_exported:'${v}' では CONFIRMED のまま`);
      const auF = db.get("SELECT detail_json FROM audit_logs WHERE action = 'JOURNAL_EXPORT' ORDER BY id DESC LIMIT 1");
      assert.equal(JSON.parse(auF.detail_json).mark_exported, false);
    }

    const res = await fetch(`${app.baseUrl}/api/journals/exports`, {
      method: 'POST',
      headers: { 'X-Requested-With': 'fetch', 'Content-Type': 'application/json', Cookie: acc.cookieHeader() },
      body: JSON.stringify({ from: '2026-01-01', to: '2099-12-31', mark_exported: true }),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/csv; charset=utf-8/);
    const cd = res.headers.get('content-disposition');
    assert.match(cd, /^attachment; filename="journal_\d{8}\.csv"; filename\*=UTF-8''%E4%BB%95%E8%A8%B3_\d{8}\.csv$/);
    assert.equal(res.headers.get('x-export-count'), '2');           // JE-00003（A 承認）と B の確定分
    const buf = Buffer.from(await res.arrayBuffer());
    assert.deepEqual([...buf.subarray(0, 3)], [0xEF, 0xBB, 0xBF]);   // BOM
    const text = buf.subarray(3).toString('utf8');
    assert.ok(text.endsWith('\r\n'));
    assert.equal(text.includes('\n') && !/[^\r]\n/.test(text), true); // 改行は CRLF のみ
    const rows = parseCsv(text);
    assert.deepEqual(rows[0], ['仕訳番号', '伝票日付', '行No', '貸借', '科目コード', '科目名', '補助科目コード', '部門コード', '部門名', '取引先',
      '税区分コード', '税率', '税額', '税計算区分', '金額', '摘要', '申請番号', '申請者', '伝票種別', 'インボイス登録番号']);
    const data = rows.slice(1);
    assert.equal(data.length, 4 + 3);                                // A 承認 4 行 + B 承認 3 行
    assert.ok(data.every((row) => row.length === 20), JSON.stringify(data.map((d) => d.length)));
    const a1 = data.find((row) => row[0] === 'JE-2026-00003' && row[2] === '1');
    assert.deepEqual(a1, ['JE-2026-00003', '2026-09-03', '1', '借方', '6110', '旅費交通費', '', 'SALES', '営業部', '', 'T10', '10', '0', '別記', '9091', '\'=危険な摘要 "引用"', 'EXP-2026-00002', '山田 花子', '承認', 'T1234567890123']);
    const a4 = data.find((row) => row[0] === 'JE-2026-00003' && row[2] === '4');
    assert.deepEqual(a4.slice(3, 15), ['貸方', '2110', '未払金', '', 'SALES', '営業部', '山田 花子', '', '', '0', '対象外', '15000']);
    assert.equal(a4[19], 'T1234567890123');                         // 集約行のインボイス番号（空は除外して一意）
    const b3 = data.find((row) => row[16] === 'EXP-2026-00010' && row[3] === '貸方');
    assert.deepEqual([b3[4], b3[14], b3[18]], ['1320', '30000', '承認']);
    // 生テキストでの引用規則: 文字列は "…"、数値列は引用符なし
    const raw = text.split('\r\n').find((l) => l.startsWith('"JE-2026-00003","2026-09-03",1,'));
    assert.ok(raw, text);
    assert.ok(raw.includes(',"T10",10,0,"別記",9091,"\'=危険な摘要 ""引用""","EXP-2026-00002",'), raw);   // 先頭 = に ' 付与、" は ""
    // mark_exported → EXPORTED・exported_at
    const st = db.all('SELECT id, status, exported_at FROM journal_entries WHERE id IN (?, ?)', S.entryA2, S.entryB2);
    assert.equal(st.length, 2);
    assert.ok(st.every((e) => e.status === 'EXPORTED' && e.exported_at));
    const au = db.get("SELECT detail_json FROM audit_logs WHERE action = 'JOURNAL_EXPORT' ORDER BY id DESC LIMIT 1");
    assert.deepEqual(JSON.parse(au.detail_json).count, 2);
    assert.equal(JSON.parse(au.detail_json).from, '2026-01-01');

    // 再出力: 既定（CONFIRMED）では 0 件・ヘッダのみ。status に EXPORTED を含めれば出る
    r = await acc.post('/api/journals/exports', { from: '2026-01-01', to: '2099-12-31' });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-export-count'), '0');
    assert.equal(parseCsv(r.text).length, 1);
    r = await acc.post('/api/journals/exports', { from: '2026-01-01', to: '2099-12-31', status: ['CONFIRMED', 'EXPORTED'], mark_exported: false });
    assert.equal(r.headers.get('x-export-count'), '2');
  });

  test('reverse: CONFIRMED は 409、EXPORTED は反対仕訳を CONFIRMED で作成・元は REVERSED・申請は巻き戻し', async () => {
    // B の 2 回目の承認仕訳（CONFIRMED → 直前の export で EXPORTED）
    const eb = db.get('SELECT id, status, version, entry_no FROM journal_entries WHERE id = ?', S.entryB2);
    assert.equal(eb.status, 'EXPORTED');
    // まだ出力していない CONFIRMED を作って 409 を確認
    let r = await acc.post('/api/journals/generate', { report_id: reportA, template_id: tpl.J_PAY });
    assert.equal(r.status, 201, r.text);
    S.payA2 = r.json.id;
    r = await acc.post(`/api/journals/${S.payA2}/confirm`, { version: 1 });
    assert.equal(r.status, 200, r.text);
    r = await acc.post(`/api/journals/${S.payA2}/reverse`, { version: 2, entry_date: '2026-09-06', reason: 'x' });
    assert.equal(r.status, 409);
    assert.equal(r.json.error.code, 'STATE_CHANGED');

    r = await acc.post(`/api/journals/${S.entryB2}/reverse`, { version: eb.version, entry_date: 'bad', reason: '' });
    assert.equal(r.status, 422);
    assert.deepEqual(r.json.error.details.map((d) => d.path).sort(), ['entry_date', 'reason']);

    r = await acc.post(`/api/journals/${S.entryB2}/reverse`, { version: eb.version, entry_date: '2026-09-06', reason: '計上誤り' });
    assert.equal(r.status, 201, r.text);
    const rv = r.json;
    assert.equal(rv.status, 'CONFIRMED');
    assert.equal(rv.kind, '反対仕訳');
    assert.equal(rv.reversal_of_id, S.entryB2);
    assert.equal(rv.reversal_of.entry_no, eb.entry_no);
    assert.equal(rv.template_id, null);
    assert.equal(rv.entry_date, '2026-09-06');
    assert.match(rv.entry_no, /^JE-\d{4}-\d{5}$/);
    assert.equal(rv.description, `反対仕訳: ${eb.entry_no} 計上誤り`);
    assert.deepEqual(rv.lines.map((l) => [l.side, l.account_code, l.amount]), [['CR', '6110', 27273], ['CR', '1310', 2727], ['DR', '1320', 30000]]);
    assert.deepEqual(rv.totals, { debit: 30000, credit: 30000, difference: 0 });
    assert.equal(rv.original.status, 'REVERSED');
    assert.equal(rv.report.status, 'APPROVED');
    const orig = db.get('SELECT status, reversed_by_id FROM journal_entries WHERE id = ?', S.entryB2);
    assert.deepEqual([orig.status, orig.reversed_by_id], ['REVERSED', rv.id]);
    assert.deepEqual({ ...db.get('SELECT status, journalized_at, paid_at FROM expense_reports WHERE id = ?', reportB) }, { status: 'APPROVED', journalized_at: null, paid_at: null });
    assert.equal(db.get("SELECT COUNT(*) AS n FROM approval_history WHERE report_id = ? AND action = 'REVERSE_JOURNAL'", reportB).n, 1);
    assert.equal(db.get("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'JOURNAL_REVERSE'").n, 1);

    // 反対仕訳は確定取消・再反転できない
    r = await acc.post(`/api/journals/${rv.id}/cancel`, { version: 1, reason: 'x' });
    assert.equal(r.status, 409);
    // 反対仕訳は CSV に通常行として出る（伝票種別 = 反対仕訳）
    r = await acc.post('/api/journals/exports', { from: '2026-09-06', to: '2026-09-06', mark_exported: false });
    const rows = parseCsv(r.text).slice(1);
    assert.equal(rows.length, 3);
    assert.ok(rows.every((row) => row[18] === '反対仕訳' && row[0] === rv.entry_no));
    // 巻き戻った申請に新しい承認仕訳を作れる（元は REVERSED なので ux_je_active に抵触しない）
    r = await acc.post('/api/journals/generate', { report_id: reportB, template_id: tpl.J_INC });
    assert.equal(r.status, 201, r.text);
    S.entryB3 = r.json.id;
    assert.equal(r.json.lines.length, 2);
    assert.equal(r.json.lines[0].tax_calc_kind, 'INCLUDED');
  });

  test('DELETE（DRAFT の破棄）→ 204 → 404。version 指定時は一致必須', async () => {
    let r = await acc.del(`/api/journals/${S.entryB3}`, { version: 9 });
    assert.equal(r.status, 409);
    r = await acc.del(`/api/journals/${S.entryB3}`);
    assert.equal(r.status, 204);
    r = await acc.get(`/api/journals/${S.entryB3}`);
    assert.equal(r.status, 404);
    assert.equal(db.get('SELECT COUNT(*) AS n FROM journal_lines WHERE entry_id = ?', S.entryB3).n, 0);
    assert.equal(db.get("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'JOURNAL_DELETE'").n, 1);
    r = await acc.get('/api/journals/abc');
    assert.equal(r.status, 404);
  });

  test('一覧: フィルタとページング、詳細の形', async () => {
    let r = await acc.get('/api/journals');
    assert.equal(r.status, 200);
    assert.equal(typeof r.json.total, 'number');
    assert.ok(r.json.total >= 6);
    const it = r.json.items[0];
    for (const k of ['id', 'entry_no', 'report_id', 'event', 'entry_date', 'status', 'status_label', 'kind', 'total_debit', 'total_credit', 'report_no', 'title', 'applicant_name', 'line_count', 'version']) {
      assert.ok(k in it, `items[].${k} が無い`);
    }
    r = await acc.get('/api/journals?status=CANCELLED');
    assert.equal(r.json.total, 3);
    r = await acc.get('/api/journals?status=CONFIRMED,EXPORTED&event=PAYMENT');
    assert.ok(r.json.items.every((e) => e.event === 'PAYMENT' && ['CONFIRMED', 'EXPORTED'].includes(e.status)));
    r = await acc.get('/api/journals?q=EXP-2026-00010');
    assert.ok(r.json.total >= 3 && r.json.items.every((e) => e.report_no === 'EXP-2026-00010'));
    r = await acc.get(`/api/journals?report_id=${reportA}&limit=2&offset=0`);
    assert.equal(r.json.items.length, 2);
    r = await acc.get('/api/journals?from=2026-09-06&to=2026-09-06');
    assert.ok(r.json.items.every((e) => e.entry_date === '2026-09-06'));
    r = await acc.get('/api/journals?status=BOGUS');
    assert.equal(r.status, 422);

    r = await acc.get(`/api/journals/${S.entryA}`);
    assert.equal(r.status, 200);
    const d = r.json;
    for (const k of ['id', 'entry_no', 'report_id', 'template_id', 'event', 'entry_date', 'description', 'status', 'status_label', 'kind', 'total_debit', 'total_credit',
      'reversal_of_id', 'reversed_by_id', 'created_by', 'created_by_name', 'created_at', 'confirmed_by', 'confirmed_by_name', 'confirmed_at', 'exported_at',
      'cancelled_by', 'cancelled_by_name', 'cancelled_at', 'cancel_reason', 'version', 'template', 'report', 'reversal_of', 'reversed_by', 'lines', 'totals']) {
      assert.ok(k in d, `detail.${k} が無い`);
    }
    assert.deepEqual(Object.keys(d.lines[0]).sort(), ['account_code', 'account_name', 'amount', 'department_code', 'department_id', 'department_name', 'description', 'entry_id', 'id',
      'partner_name', 'partner_user_id', 'seq', 'side', 'source_line_ids', 'tax_amount', 'tax_calc_kind', 'tax_code', 'tax_rate'].sort());
    assert.equal(d.report.requires_payment, 1);
    assert.equal(d.report.reimburse_amount, 15000);
  });

  test('PUT の tax_calc_kind 省略時、仮払消費税科目の行は NA（ACC-3）。仕訳行は 1000 行まで（PUT・生成の双方。SEC-03）', async () => {
    const reportC = fixtureReport(db, {
      applicant: 'yamada', title: '税計算区分の既定', reportNo: 'EXP-2026-00090', status: 'APPROVED',
      lines: [{ cat: 'TRAVEL', pm: 'CASH', tax: 'T10', amount: 11000, tax_amount: 1000 }],
    });
    let r = await acc.post('/api/journals/generate', { report_id: reportC, template_id: tpl.J_STD });
    assert.equal(r.status, 201, r.text);
    const entryId = r.json.id;
    assert.deepEqual(r.json.lines.map((l) => [l.account_code, l.tax_calc_kind]), [['6110', 'SEPARATE'], ['1310', 'NA'], ['2110', 'NA']]);
    // tax_calc_kind を省略して PUT → 1310（仮払消費税）行は NA、費用行は SEPARATE、税区分なしは NA
    const strip = (l) => ({ side: l.side, account_code: l.account_code, department_id: l.department_id, partner_user_id: l.partner_user_id, tax_code: l.tax_code, tax_amount: l.tax_amount, amount: l.amount, description: l.description, source_line_ids: l.source_line_ids });
    r = await acc.put(`/api/journals/${entryId}`, { version: 1, lines: r.json.lines.map(strip) });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json.lines.map((l) => [l.account_code, l.tax_calc_kind]), [['6110', 'SEPARATE'], ['1310', 'NA'], ['2110', 'NA']]);
    // 税額 > 0 の費用行は INCLUDED（内税）
    r = await acc.put(`/api/journals/${entryId}`, { version: 2, lines: [
      { side: 'DR', account_code: '6110', tax_code: 'T10', tax_amount: 1000, amount: 11000 },
      { side: 'CR', account_code: '2110', amount: 11000 },
    ] });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json.lines.map((l) => l.tax_calc_kind), ['INCLUDED', 'NA']);

    // PUT: 1001 行は 422（1000 行は通る）
    const many = (n) => Array.from({ length: n }, (_, i) => ({ side: i % 2 === 0 ? 'DR' : 'CR', account_code: i % 2 === 0 ? '6110' : '2110', amount: 1 }));
    r = await acc.put(`/api/journals/${entryId}`, { version: 3, lines: many(1001) });
    assert.equal(r.status, 422);
    assert.ok(r.json.error.details.some((d) => d.path === 'lines' && /1000/.test(d.message)));
    r = await acc.put(`/api/journals/${entryId}`, { version: 3, lines: many(1000) });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.lines.length, 1000);

    // 生成側: 明細 200 行 × 行ルール 7 本（明細別）= 1,400 行 → 422（テンプレートの見直しを促す）。プレビューも同じ
    const reportD = fixtureReport(db, {
      applicant: 'yamada', title: '明細 200 行', reportNo: 'EXP-2026-00091', status: 'APPROVED',
      lines: Array.from({ length: 200 }, () => ({ cat: 'TRAVEL', pm: 'CASH', tax: 'T10', amount: 1100, tax_amount: 100 })),
    });
    const perLine = (seq, side, src, amt) => ({ seq, side, account_source: src, amount_source: amt, group_by: 'LINE' });
    const wide = {
      event: 'APPROVAL', tax_mode: 'EXCLUSIVE', entry_date_source: 'APPROVED_AT', description_template: '{report_no}',
      lines_json: [
        perLine(1, 'DR', 'CATEGORY', 'NET'), perLine(2, 'DR', 'TAX', 'TAX'), perLine(3, 'CR', 'PAYMENT_METHOD', 'GROSS'),
        perLine(4, 'DR', 'CATEGORY', 'GROSS'), perLine(5, 'CR', 'PAYMENT_METHOD', 'GROSS'),
        perLine(6, 'DR', 'CATEGORY', 'GROSS'), perLine(7, 'CR', 'PAYMENT_METHOD', 'GROSS'),
      ],
    };
    r = await acc.post('/api/journals/preview', { report_id: reportD, template: wide });
    assert.equal(r.status, 422, r.text);
    assert.equal(r.json.error.code, 'VALIDATION');
    assert.ok(r.json.error.details.some((d) => d.path === 'template' && /1000/.test(d.message)));
    // 3 本（600 行）なら通る
    r = await acc.post('/api/journals/preview', { report_id: reportD, template: { ...wide, lines_json: wide.lines_json.slice(0, 3) } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.lines.length, 600);
  });
});
