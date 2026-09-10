/**
 * src/api/dashboard.js — ダッシュボード API（SPEC 8 章 / 9 章 #/）
 *
 *   GET /api/dashboard  ログイン →
 *   {
 *     action_required: { RETURNED, WITHDRAWN, DRAFT },                      // 要対応件数（自分の申請）
 *     my_reports: { by_status: { 9 状態すべて }, recent: [ 最新 5 件 ] },     // recent[].current_step_name は PENDING 以外 null
 *     approvals: { pending },                                               // 自分の承認待ち件数（6.4 の判定）
 *     accounting: null | { awaiting_journal, awaiting_payment, draft_journals }   // ACCOUNTING ロールのときのみ
 *   }
 *
 * 応答形は F0（public/js/pages/dashboard.js）と固定合意済み。読取のみのため tx は使わない。
 */

import { hasRole } from '../auth.js';
import { myReportsSummary } from '../services/reports.js';
import { inboxCount } from '../services/approvals.js';

/**
 * 経理向けの件数（仕訳待ち = APPROVED、支払待ち = JOURNALIZED かつ要支払、未確定仕訳 = journal_entries.DRAFT）。
 * @param {object} db
 * @returns {{awaiting_journal: number, awaiting_payment: number, draft_journals: number}}
 */
export function accountingCounts(db) {
  const n = (sql) => Number(db.prepare(sql).get().n);
  return {
    awaiting_journal: n(`SELECT COUNT(*) AS n FROM expense_reports WHERE status = 'APPROVED'`),
    awaiting_payment: n(`SELECT COUNT(*) AS n FROM expense_reports r WHERE r.status = 'JOURNALIZED'
                           AND EXISTS (SELECT 1 FROM expense_lines l JOIN payment_methods p ON p.id = l.payment_method_id
                                        WHERE l.report_id = r.id AND p.settlement_type = 'REIMBURSE')`),
    draft_journals: n(`SELECT COUNT(*) AS n FROM journal_entries WHERE status = 'DRAFT'`),
  };
}

/**
 * ダッシュボードの集計を組み立てる。
 * @param {object} ctx
 * @returns {object}
 */
export function dashboard(ctx) {
  const my = myReportsSummary(ctx);
  return {
    action_required: { RETURNED: my.by_status.RETURNED, WITHDRAWN: my.by_status.WITHDRAWN, DRAFT: my.by_status.DRAFT },
    my_reports: my,
    approvals: { pending: inboxCount(ctx) },
    accounting: hasRole(ctx.user, 'ACCOUNTING') ? accountingCounts(ctx.db) : null,
  };
}

/**
 * ルータへ登録する。
 * @param {import('../router.js').Router} router
 */
export function register(router) {
  router.add('GET', '/api/dashboard', { auth: 'user' }, async (ctx) => dashboard(ctx));
}
