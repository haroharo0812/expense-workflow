/**
 * src/api/reports.js — 申請 API（SPEC 8 章）
 *
 *   GET    /api/reports?scope=mine|all&status=&q=&limit=&offset=   ログイン（all は ACCOUNTING / ADMIN）  一覧 {items, total}
 *   POST   /api/reports                        ログイン        下書き作成 {title, purpose, lines} → 201 詳細
 *   GET    /api/reports/:id                    閲覧権限者      詳細
 *   PUT    /api/reports/:id                    本人            更新 {title, purpose, version, lines}
 *   DELETE /api/reports/:id                    本人（DRAFT）   物理削除
 *   POST   /api/reports/:id/submit             本人            {version, comment?} 提出 / 再提出
 *   POST   /api/reports/:id/withdraw           本人            {version, comment?} 取下げ
 *   POST   /api/reports/:id/cancel             本人            {version, comment?} 取消
 *   POST   /api/reports/:id/preview-route      本人            ルート・承認者のプレビュー
 *   POST   /api/reports/:id/copy               本人            複製 → 201 新しい下書きの詳細
 *
 * 行単位の認可（本人 / 閲覧権限）は services 側で判定する。
 */

import { requireId } from '../util.js';
import * as reports from '../services/reports.js';

/**
 * ルータへ登録する。
 * @param {import('../router.js').Router} router
 */
export function register(router) {
  router.add('GET', '/api/reports', { auth: 'user' }, async (ctx) => reports.list(ctx, ctx.query));
  router.add('POST', '/api/reports', { auth: 'user' }, async (ctx) => ({ status: 201, json: reports.create(ctx, ctx.body) }));
  router.add('GET', '/api/reports/:id', { auth: 'user' }, async (ctx) => reports.get(ctx, requireId(ctx.params.id)));
  router.add('PUT', '/api/reports/:id', { auth: 'user' }, async (ctx) => reports.update(ctx, requireId(ctx.params.id), ctx.body));
  router.add('DELETE', '/api/reports/:id', { auth: 'user' }, async (ctx) => reports.remove(ctx, requireId(ctx.params.id)));
  router.add('POST', '/api/reports/:id/submit', { auth: 'user' }, async (ctx) => reports.submit(ctx, requireId(ctx.params.id), ctx.body));
  router.add('POST', '/api/reports/:id/withdraw', { auth: 'user' }, async (ctx) => reports.withdraw(ctx, requireId(ctx.params.id), ctx.body));
  router.add('POST', '/api/reports/:id/cancel', { auth: 'user' }, async (ctx) => reports.cancel(ctx, requireId(ctx.params.id), ctx.body));
  router.add('POST', '/api/reports/:id/preview-route', { auth: 'user' }, async (ctx) => reports.previewRoute(ctx, requireId(ctx.params.id)));
  router.add('POST', '/api/reports/:id/copy', { auth: 'user' }, async (ctx) => ({ status: 201, json: reports.copy(ctx, requireId(ctx.params.id)) }));
}
