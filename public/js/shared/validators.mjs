/**
 * public/js/shared/validators.mjs — 共有バリデータのバレル
 *
 * ルート定義（validateRoute）とテンプレート定義（validateTemplate）の検証関数を再エクスポートする。
 * Node（サーバ）とブラウザの双方から import できる（DOM / fs / sqlite を参照しない）。
 *
 * 戻り値の形（両関数共通）: { ok: boolean, errors: [{path, message}], warnings: [{path, message}] }
 * masters は GET /api/masters と同じ形（サーバ側は src/api/masters.js の loadMasters(db) で組み立てる）。
 */

export { validateRoute } from './validate-route.mjs';
export { validateTemplate } from './validate-template.mjs';
