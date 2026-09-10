/**
 * src/api/approvals.js — 承認 API（SPEC 6.4 / 6.5 / 8 章）
 *
 *   GET  /api/approvals/inbox                       ログイン   自分の承認待ち {items, total}
 *   GET  /api/approvals/history?limit=&offset=      ログイン   自分が処理したタスク一覧 {items, total}
 *   POST /api/approvals/:taskId/approve             候補者 / ADMIN 代理   {comment?, on_behalf_of_user_id?} → 申請詳細
 *   POST /api/approvals/:taskId/reject              同上（comment 必須）
 *   POST /api/approvals/:taskId/return              同上（comment 必須）
 *   GET  /api/admin/approval-tasks?status=PENDING&all=0&limit=&offset=   ADMIN   進行中タスク（代理承認の入口）
 *   POST /api/admin/approval-routes/test            ADMIN   ルートテスト（6.5）
 *
 * ※ /api/admin/approval-tasks と /api/admin/approval-routes/test はエンジン所有者（B1）がここに登録する（16.3）。
 *    B3（src/api/admin.js）はこの 2 つを登録しないこと。
 */

import { requireId } from '../util.js';
import * as approvals from '../services/approvals.js';

/**
 * ルータへ登録する。
 * @param {import('../router.js').Router} router
 */
export function register(router) {
  router.add('GET', '/api/approvals/inbox', { auth: 'user' }, async (ctx) => approvals.inbox(ctx));
  router.add('GET', '/api/approvals/history', { auth: 'user' }, async (ctx) => approvals.history(ctx, ctx.query));
  router.add('POST', '/api/approvals/:taskId/approve', { auth: 'user' }, async (ctx) => approvals.act(ctx, requireId(ctx.params.taskId, 'taskId'), 'APPROVE', ctx.body));
  router.add('POST', '/api/approvals/:taskId/reject', { auth: 'user' }, async (ctx) => approvals.act(ctx, requireId(ctx.params.taskId, 'taskId'), 'REJECT', ctx.body));
  router.add('POST', '/api/approvals/:taskId/return', { auth: 'user' }, async (ctx) => approvals.act(ctx, requireId(ctx.params.taskId, 'taskId'), 'RETURN', ctx.body));
  router.add('GET', '/api/admin/approval-tasks', { auth: 'ADMIN' }, async (ctx) => approvals.listAdminTasks(ctx, ctx.query));
  router.add('POST', '/api/admin/approval-routes/test', { auth: 'ADMIN' }, async (ctx) => approvals.testRoute(ctx, ctx.body));
}
