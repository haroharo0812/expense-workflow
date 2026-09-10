/**
 * tests/seed-samples.test.js — サンプル申請（src/seed-samples.js）の投入結果を検証する
 *
 *   startTestServer()（seedSamples 既定 true）で in-process 起動し、SPEC 10.2 の状態列・現在ステップと
 *   10.3 の「デモアカウントで見えるもの」（ダッシュボード / 承認待ち / 経理 / 進行中タスク）を SQL と API で確認する。
 *   SPEC 10.2 #8 は I0 の決定により「R_STD 1 段目（部門長承認 = takahashi）で PENDING」を期待値とする。
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { initDatabase } from '../src/db.js';
import { loginGuard } from '../src/auth.js';
import { makeClient, startTestServer } from './helpers.js';

describe('seed-samples: SPEC 10.2 / 10.3 の再現', () => {
  /** @type {Awaited<ReturnType<typeof startTestServer>>} */
  let app;
  /** サンプル番号 → 申請行（title で引く） */
  const byTitle = {};
  const clients = {};

  before(async () => {
    app = await startTestServer();
    loginGuard.clear();
    for (const r of app.db.all('SELECT * FROM expense_reports ORDER BY id')) byTitle[r.title] = { ...r };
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
  const rep = (title) => { const r = byTitle[title]; assert.ok(r, `申請「${title}」が投入されていません`); return r; };

  test('起動時に 12 件が投入され、id はサンプル番号順、状態は 10.2 の状態列と一致する', () => {
    const expected = [
      ['客先訪問交通費', 'yamada', 3480, 'DRAFT'],
      ['展示会出張', 'yamada', 15000, 'PENDING'],
      ['打合せ会議費', 'yamada', 8640, 'RETURNED'],
      ['検証機材購入', 'ito', 120000, 'PENDING'],
      ['開発合宿交通費', 'ito', 42000, 'JOURNALIZED'],
      ['営業部懇親会', 'sato', 66000, 'APPROVED'],
      ['技術書購入', 'tanaka', 9900, 'REJECTED'],
      ['事務用品', 'suzuki', 4400, 'PENDING'],
      ['決算説明会会場費', 'takahashi', 55000, 'APPROVED'],
      ['出張仮払精算', 'ito', 30000, 'PAID'],
      ['個人タクシー利用', 'yamada', 6600, 'PENDING'],
      ['役員会議費', 'senmu', 12000, 'PENDING'],
    ];
    const rows = app.db.all('SELECT r.id, r.title, u.login_id, r.total_amount, r.status, r.report_no FROM expense_reports r JOIN users u ON u.id = r.applicant_id ORDER BY r.id');
    assert.equal(rows.length, 12);
    rows.forEach((r, i) => {
      assert.equal(Number(r.id), i + 1, `id はサンプル番号 ${i + 1}`);
      assert.deepEqual([r.title, r.login_id, Number(r.total_amount), r.status], expected[i]);
      if (r.status === 'DRAFT') assert.equal(r.report_no, null, 'DRAFT は未採番');
      else assert.match(r.report_no, /^EXP-\d{4}-\d{5}$/);
    });
    const nos = rows.map((r) => r.report_no).filter(Boolean);
    assert.equal(new Set(nos).size, 11, 'report_no は一意');
    assert.equal(app.init.seeded, true);
  });

  test('現在ステップ: #2 / #8 / #11 / #12 は部門長承認、#4 は役員承認（ALL 1/2）', () => {
    const step = (title) => {
      const r = rep(title);
      return app.db.get('SELECT step_name, mode, status FROM approval_tasks WHERE report_id = ? AND round = ? AND seq = ?', r.id, r.round, r.current_step);
    };
    for (const t of ['展示会出張', '事務用品', '個人タクシー利用', '役員会議費']) assert.equal(step(t).step_name, '部門長承認', t);
    const s4 = step('検証機材購入');
    assert.equal(s4.step_name, '役員承認');
    assert.equal(s4.mode, 'ALL');
    const r4 = rep('検証機材購入');
    const cands = app.db.all(
      `SELECT u.login_id, c.acted_at, c.action FROM approval_task_candidates c JOIN approval_tasks t ON t.id = c.task_id JOIN users u ON u.id = c.user_id
        WHERE t.report_id = ? AND t.round = ? AND t.seq = ? ORDER BY u.login_id`, r4.id, r4.round, r4.current_step);
    assert.deepEqual(cands.map((c) => [c.login_id, c.action]), [['senmu', null], ['shacho', 'APPROVE']], 'shacho 承認済 1/2、senmu 待ち');
    // #4 は 3 日前提出（相対日時）
    const days = (Date.now() - Date.parse(r4.submitted_at)) / 86400000;
    assert.ok(days >= 2.5 && days <= 3.5, `#4 の提出は約 3 日前（実際 ${days.toFixed(2)} 日）`);
  });

  test('ESCALATE / DEPT_MANAGER_OF / SAME_APPROVER 不成立: #6 #9 #12 の候補者と #5 #10 の経路', () => {
    const tasks = (title) => {
      const r = rep(title);
      return app.db.all(
        `SELECT t.seq, t.step_name, t.status, t.skip_reason, ab.login_id AS acted_by,
                (SELECT group_concat(u.login_id, ',') FROM (SELECT u2.login_id FROM approval_task_candidates c JOIN users u2 ON u2.id = c.user_id WHERE c.task_id = t.id ORDER BY u2.login_id) u) AS cands
           FROM approval_tasks t LEFT JOIN users ab ON ab.id = t.acted_by WHERE t.report_id = ? AND t.round = ? ORDER BY t.seq`, r.id, r.round);
    };
    const t6 = tasks('営業部懇親会');
    assert.deepEqual(t6.map((t) => [t.step_name, t.cands, t.acted_by, t.status]),
      [['部門長承認', 'shacho', 'shacho', 'APPROVED'], ['役員承認', 'senmu,shacho', 'senmu', 'APPROVED'], ['経理確認', 'suzuki,takahashi', 'takahashi', 'APPROVED']],
      '#6: 部門長本人 → ESCALATE で shacho、senmu 役員承認、takahashi 経理確認');
    const t9 = tasks('決算説明会会場費');
    assert.deepEqual(t9.map((t) => [t.step_name, t.cands, t.acted_by]), [['部門長承認', 'shacho', 'shacho'], ['経理確認', 'suzuki', 'suzuki']],
      '#9: 部門長本人 → shacho、経理確認は本人 SKIP で suzuki のみ');
    const t12 = tasks('役員会議費');
    assert.deepEqual(t12.map((t) => [t.step_name, t.cands, t.status]), [['部門長承認', 'shacho', 'PENDING'], ['経理確認', 'suzuki,takahashi', 'PENDING']]);
    const t5 = tasks('開発合宿交通費');
    assert.deepEqual(t5.map((t) => [t.step_name, t.acted_by]), [['部門長承認', 'tanaka'], ['管理部長確認', 'takahashi'], ['経理確認', 'suzuki']], '#5: R_DEV（DEPT_MANAGER_OF）');
    const t10 = tasks('出張仮払精算');
    assert.deepEqual(t10.map((t) => [t.step_name, t.acted_by]), [['部門長承認', 'tanaka'], ['管理部長確認', 'takahashi'], ['経理確認', 'suzuki']]);
    const t7 = tasks('技術書購入');
    assert.deepEqual(t7.map((t) => [t.step_name, t.acted_by, t.status]), [['部門長承認', 'shacho', 'APPROVED'], ['管理部長確認', 'takahashi', 'REJECTED'], ['経理確認', null, 'CANCELLED']]);
  });

  test('#3 差戻し（コメント・税区分分割）、#7 却下コメント、#11 適格請求書なし → T10N80', () => {
    const r3 = rep('打合せ会議費');
    const ret = app.db.get(`SELECT h.comment, u.login_id FROM approval_history h JOIN users u ON u.id = h.actor_id WHERE h.report_id = ? AND h.action = 'RETURN'`, r3.id);
    assert.deepEqual([ret.login_id, ret.comment], ['sato', '日付が領収書と不一致']);
    const l3 = app.db.all('SELECT tax_code, amount, tax_amount FROM expense_lines WHERE report_id = ? ORDER BY seq', r3.id).map((l) => [l.tax_code, Number(l.amount), Number(l.tax_amount)]);
    assert.deepEqual(l3, [['T08', 3240, 240], ['T10', 5400, 490]]);
    assert.equal(Number(r3.total_tax), 730);
    const rej = app.db.get(`SELECT h.comment, u.login_id FROM approval_history h JOIN users u ON u.id = h.actor_id WHERE h.report_id = ? AND h.action = 'REJECT'`, rep('技術書購入').id);
    assert.deepEqual([rej.login_id, rej.comment], ['takahashi', '私費対象のため却下']);
    const l11 = app.db.get('SELECT tax_code, has_qualified_invoice, expense_date, tax_amount FROM expense_lines WHERE report_id = ?', rep('個人タクシー利用').id);
    assert.deepEqual([l11.tax_code, Number(l11.has_qualified_invoice), l11.expense_date, Number(l11.tax_amount)], ['T10N80', 0, '2026-09-02', 480]);
  });

  test('仕訳: #5 確定済（支払待ち）、#9 DRAFT あり、#10 AUTO_PAID（journalized_at = paid_at）', () => {
    const je = (title) => app.db.all('SELECT entry_no, event, status, total_debit, total_credit FROM journal_entries WHERE report_id = ? ORDER BY id', rep(title).id);
    const j5 = je('開発合宿交通費');
    assert.equal(j5.length, 1);
    assert.match(j5[0].entry_no, /^JE-\d{4}-\d{5}$/);
    assert.deepEqual([j5[0].event, j5[0].status, Number(j5[0].total_debit)], ['APPROVAL', 'CONFIRMED', 42000]);
    const j9 = je('決算説明会会場費');
    assert.deepEqual([j9[0].entry_no, j9[0].status, Number(j9[0].total_debit), Number(j9[0].total_credit)], [null, 'DRAFT', 55000, 55000]);
    const j10 = je('出張仮払精算');
    assert.equal(j10[0].status, 'CONFIRMED');
    const r10 = rep('出張仮払精算');
    assert.ok(r10.journalized_at && r10.journalized_at === r10.paid_at, 'AUTO_PAID は journalized_at = paid_at');
    const h10 = app.db.all('SELECT action FROM approval_history WHERE report_id = ? ORDER BY id', r10.id).map((h) => h.action);
    assert.deepEqual(h10.slice(-2), ['JOURNALIZE', 'AUTO_PAID']);
    // J_STD の複合仕訳（#5: 旅費交通費 NET + 仮払消費税 + 未払金）
    const lines5 = app.db.all('SELECT side, account_code, amount FROM journal_lines WHERE entry_id = (SELECT id FROM journal_entries WHERE report_id = ?) ORDER BY seq', rep('開発合宿交通費').id)
      .map((l) => [l.side, l.account_code, Number(l.amount)]);
    assert.deepEqual(lines5, [['DR', '6110', 38183], ['DR', '1310', 3817], ['CR', '2110', 42000]]);
  });

  test('10.3 yamada: 要対応 差戻し 1・下書き 1、承認中 2、承認待ち 0', async () => {
    const c = await as('yamada');
    const d = (await c.get('/api/dashboard')).json;
    assert.deepEqual(d.action_required, { RETURNED: 1, WITHDRAWN: 0, DRAFT: 1 });
    assert.equal(d.my_reports.by_status.PENDING, 2);
    assert.equal(d.approvals.pending, 0);
    assert.equal(d.accounting, null);
    const inbox = (await c.get('/api/approvals/inbox')).json;
    assert.equal(inbox.total, 0);
  });

  test('10.3 sato: 承認済 1、承認待ち #2・#11（部門長承認）', async () => {
    const c = await as('sato');
    const d = (await c.get('/api/dashboard')).json;
    assert.equal(d.my_reports.by_status.APPROVED, 1);
    assert.equal(d.approvals.pending, 2);
    const inbox = (await c.get('/api/approvals/inbox')).json;
    assert.deepEqual(inbox.items.map((i) => [i.title, i.step_name]).sort(), [['個人タクシー利用', '部門長承認'], ['展示会出張', '部門長承認']]);
  });

  test('10.3 shacho: 承認待ち #12 / senmu: 承認中 1・承認待ち #4（ALL 残り 1）', async () => {
    const s = await as('shacho');
    const si = (await s.get('/api/approvals/inbox')).json;
    assert.deepEqual(si.items.map((i) => i.title), ['役員会議費']);
    const m = await as('senmu');
    const md = (await m.get('/api/dashboard')).json;
    assert.equal(md.my_reports.by_status.PENDING, 1);
    const mi = (await m.get('/api/approvals/inbox')).json;
    assert.equal(mi.items.length, 1);
    const it = mi.items[0];
    assert.deepEqual([it.title, it.step_name, it.mode, it.acted_count, it.candidate_count], ['検証機材購入', '役員承認', 'ALL', 1, 2]);
    assert.ok(it.days_elapsed >= 2 && it.days_elapsed <= 3, `経過日数 ${it.days_elapsed}`);
  });

  test('10.3 takahashi: 承認待ち #8（部門長承認）、仕訳待ち #6・#9（下書きあり）、支払待ち #5', async () => {
    const c = await as('takahashi');
    const inbox = (await c.get('/api/approvals/inbox')).json;
    assert.deepEqual(inbox.items.map((i) => [i.title, i.step_name]), [['事務用品', '部門長承認']]);
    const d = (await c.get('/api/dashboard')).json;
    assert.deepEqual(d.accounting, { awaiting_journal: 2, awaiting_payment: 1, draft_journals: 1 });
    const pj = (await c.get('/api/journals/pending-reports?kind=journal')).json;
    const titles = Object.fromEntries(pj.items.map((i) => [i.title, i]));
    assert.deepEqual(Object.keys(titles).sort(), ['営業部懇親会', '決算説明会会場費']);
    assert.equal(titles['営業部懇親会'].draft_entry_id, null);
    assert.ok(titles['決算説明会会場費'].draft_entry_id > 0, '#9 は下書きあり');
    const pp = (await c.get('/api/journals/pending-reports?kind=payment')).json;
    assert.deepEqual(pp.items.map((i) => [i.title, i.requires_payment, i.reimburse_amount]), [['開発合宿交通費', 1, 42000]]);
    // 経理権限でテンプレート一覧が取れる（仕訳作成モーダル用。I0 追加 API）
    const tp = (await c.get('/api/journals/templates?event=APPROVAL')).json;
    assert.deepEqual(tp.items.map((t) => [t.code, t.is_default]), [['J_STD', 1], ['J_INC', 0], ['J_LINE', 0]]);
    const tpay = (await c.get('/api/journals/templates?event=PAYMENT')).json;
    assert.deepEqual(tpay.items.map((t) => t.code), ['J_PAY']);
  });

  test('10.3 admin: 進行中タスク 5 件、監査ログに投入時の操作が残る', async () => {
    const c = await as('admin');
    const t = (await c.get('/api/admin/approval-tasks?status=PENDING')).json;
    assert.equal(t.total, 5);
    assert.deepEqual(t.items.map((i) => i.title).sort(), ['事務用品', '個人タクシー利用', '展示会出張', '役員会議費', '検証機材購入']);
    const a = (await c.get('/api/admin/audit-logs?action=REPORT_SUBMIT&limit=100')).json;
    assert.equal(a.total, 11, '提出 11 件');
    const yamadaViewNotAllowed = await (await as('yamada')).get('/api/journals/templates');
    assert.equal(yamadaViewNotAllowed.status, 403, '一般ユーザーはテンプレート一覧を参照できない');
  });

  test('再初期化しても二重投入されない（users が存在する DB は seed をスキップ）', async () => {
    const r = await initDatabase(app.db, { demoMode: true, seedSamples: true, log: () => {} });
    assert.equal(r.seeded, false);
    assert.equal(Number(app.db.get('SELECT COUNT(*) AS n FROM expense_reports').n), 12);
  });
});
