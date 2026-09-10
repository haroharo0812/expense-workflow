/**
 * src/api/admin.js — 管理 API（SPEC 8 章 /admin。すべて ADMIN）
 *
 *   GET/POST        /api/admin/users | departments | accounts | tax-codes | categories | payment-methods | roles | approval-routes | journal-templates
 *   GET/PUT/DELETE  /api/admin/<master>/:id       （accounts / tax-codes / roles は :code）
 *   POST            /api/admin/users/:id/reset-password
 *   GET             /api/admin/audit-logs?from=&to=&user_id=&action=&target_type=&target_id=&q=&limit=&offset=
 *   GET/PUT         /api/admin/settings
 *   POST            /api/admin/backup
 *
 * ※ GET /api/admin/approval-tasks と POST /api/admin/approval-routes/test は B1（src/api/approvals.js）が登録する。ここでは登録しない。
 * ハンドラは薄く、入力の取り出しと services/admin.js の呼出しのみ行う。
 */

import { notFound, requireId } from '../util.js';
import * as admin from '../services/admin.js';

/** API パスのセグメント → services のマスタキー / PK 種別 */
const MASTER_PATHS = [
  { path: 'users', key: 'users', pk: 'id' },
  { path: 'departments', key: 'departments', pk: 'id' },
  { path: 'accounts', key: 'accounts', pk: 'code' },
  { path: 'tax-codes', key: 'tax_codes', pk: 'code' },
  { path: 'categories', key: 'categories', pk: 'id' },
  { path: 'payment-methods', key: 'payment_methods', pk: 'id' },
  { path: 'roles', key: 'roles', pk: 'code' },
  { path: 'approval-routes', key: 'approval_routes', pk: 'id' },
  { path: 'journal-templates', key: 'journal_templates', pk: 'id' },
];

/**
 * コード PK（英数字・_・-、50 文字以内）を検証する。不正なら 404。
 * @param {*} v
 * @returns {string}
 */
export function requireCode(v) {
  const s = String(v ?? '');
  if (!/^[A-Za-z0-9_\-]{1,50}$/.test(s)) throw notFound('code が不正です');
  return s;
}

/**
 * ルータへ登録する。
 * @param {import('../router.js').Router} router
 */
export function register(router) {
  const A = { auth: 'ADMIN' };
  for (const m of MASTER_PATHS) {
    const base = `/api/admin/${m.path}`;
    const pkOf = (ctx) => (m.pk === 'id' ? requireId(ctx.params.pk) : requireCode(ctx.params.pk));
    router.add('GET', base, A, async (ctx) => admin.list(ctx, m.key, ctx.query));
    router.add('POST', base, A, async (ctx) => ({ status: 201, json: await admin.create(ctx, m.key, ctx.body) }));
    router.add('GET', `${base}/:pk`, A, async (ctx) => admin.get(ctx, m.key, pkOf(ctx)));
    router.add('PUT', `${base}/:pk`, A, async (ctx) => admin.update(ctx, m.key, pkOf(ctx), ctx.body));
    router.add('DELETE', `${base}/:pk`, A, async (ctx) => admin.remove(ctx, m.key, pkOf(ctx)));
  }
  router.add('POST', '/api/admin/users/:pk/reset-password', A, async (ctx) => admin.resetPassword(ctx, requireId(ctx.params.pk), ctx.body));
  router.add('GET', '/api/admin/audit-logs', A, async (ctx) => admin.auditLogs(ctx, ctx.query));
  router.add('GET', '/api/admin/settings', A, async (ctx) => admin.getSettings(ctx));
  router.add('PUT', '/api/admin/settings', A, async (ctx) => admin.updateSettings(ctx, ctx.body));
  router.add('POST', '/api/admin/backup', A, async (ctx) => admin.backup(ctx));
}
