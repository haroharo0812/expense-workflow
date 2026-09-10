/**
 * 申請画面のルート集約（F1 所有）。app.js はこのファイルだけを import する。
 *
 *   #/reports                申請一覧            → reports-list.js
 *   #/reports/new            申請作成            → reports-edit.js
 *   #/reports/:id/edit       申請編集            → reports-edit.js
 *   #/reports/:id            申請詳細（承認操作パネル付き） → reports-detail.js
 *
 * 共通ヘルパ（税額計算・ルートプレビュー→提出フロー・履歴タイムライン等）は reports-common.js。
 * 契約は docs/dev/FRONTEND_CONVENTIONS.md（export const routes = [{ path, title, auth, render }]）。
 */
import { routes as listRoutes } from './reports-list.js';
import { routes as editRoutes } from './reports-edit.js';
import { routes as detailRoutes } from './reports-detail.js';

export const routes = [...listRoutes, ...editRoutes, ...detailRoutes];
