/**
 * src/api/journals.js — 仕訳 API（SPEC 8 章 journals 系）
 *
 *   GET    /api/journals/pending-reports   ACCOUNTING           仕訳待ち（APPROVED）と支払待ち（JOURNALIZED かつ要支払）
 *   GET    /api/journals/templates         ACCOUNTING / ADMIN   仕訳テンプレート一覧 {items, total}（?event=&is_active=。仕訳作成モーダル用。I0 追加）
 *   POST   /api/journals/preview           ACCOUNTING / ADMIN   テンプレート（保存済 or 未保存）のプレビュー（7.5）
 *   POST   /api/journals/generate          ACCOUNTING           DRAFT 仕訳の保存 → 201
 *   POST   /api/journals/exports           ACCOUNTING           CSV 出力（7.4。text/csv・BOM・CRLF・Content-Disposition）
 *   GET    /api/journals                   ACCOUNTING           一覧 {items, total}
 *   GET    /api/journals/:id               ACCOUNTING           詳細（lines 付き）
 *   PUT    /api/journals/:id               ACCOUNTING           DRAFT の行編集（全置換・version）
 *   POST   /api/journals/:id/confirm       ACCOUNTING           確定 {version}
 *   POST   /api/journals/:id/cancel        ACCOUNTING           確定取消 {version, reason}
 *   POST   /api/journals/:id/reverse       ACCOUNTING           反対仕訳 {version, entry_date, reason} → 201
 *   DELETE /api/journals/:id               ACCOUNTING           DRAFT の破棄 → 204
 *
 * ハンドラは薄く保ち、業務ロジックは src/services/journals.js に置く。
 * 固定パス（pending-reports / preview / generate / exports）は `:id` より先に登録する（ルータは登録順に一致を探す）。
 */

import { HttpResponse, requireId } from '../util.js';
import * as journals from '../services/journals.js';

/** UTF-8 BOM（Excel 対応。SPEC 1 章） */
const BOM = '\uFEFF';

/**
 * ルータへ登録する。
 * @param {import('../router.js').Router} router
 */
export function register(router) {
  const acc = { auth: 'ACCOUNTING' };

  router.add('GET', '/api/journals/pending-reports', acc, async (ctx) => journals.pendingReports(ctx, ctx.query));

  // 仕訳テンプレート一覧（経理向け。仕訳作成モーダルの選択肢。SPEC 8 章に I0 が追記）
  router.add('GET', '/api/journals/templates', { auth: ['ACCOUNTING', 'ADMIN'] }, async (ctx) => journals.templates(ctx, ctx.query));

  router.add('POST', '/api/journals/preview', { auth: ['ACCOUNTING', 'ADMIN'] }, async (ctx) => journals.preview(ctx, ctx.body ?? {}));

  router.add('POST', '/api/journals/generate', acc, async (ctx) => ({ status: 201, json: journals.generate(ctx, ctx.body ?? {}) }));

  router.add('POST', '/api/journals/exports', acc, async (ctx) => {
    const r = journals.exportCsv(ctx, ctx.body ?? {});
    const buf = Buffer.from(BOM + r.csvText, 'utf8');
    return new HttpResponse(200, buf, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${r.filename}"; filename*=UTF-8''${encodeURIComponent(r.filenameUtf8)}`,
      'X-Export-Count': String(r.count),
      'X-Export-Line-Count': String(r.line_count),
    });
  });

  router.add('GET', '/api/journals', acc, async (ctx) => journals.list(ctx, ctx.query));

  router.add('GET', '/api/journals/:id', acc, async (ctx) => journals.get(ctx, requireId(ctx.params.id)));

  router.add('PUT', '/api/journals/:id', acc, async (ctx) => journals.update(ctx, requireId(ctx.params.id), ctx.body ?? {}));

  router.add('POST', '/api/journals/:id/confirm', acc, async (ctx) => journals.confirm(ctx, requireId(ctx.params.id), ctx.body ?? {}));

  router.add('POST', '/api/journals/:id/cancel', acc, async (ctx) => journals.cancel(ctx, requireId(ctx.params.id), ctx.body ?? {}));

  router.add('POST', '/api/journals/:id/reverse', acc, async (ctx) => ({ status: 201, json: journals.reverse(ctx, requireId(ctx.params.id), ctx.body ?? {}) }));

  router.add('DELETE', '/api/journals/:id', acc, async (ctx) => {
    journals.remove(ctx, requireId(ctx.params.id), ctx.body ?? {});
    return null;                                                  // 204 No Content
  });
}
