/**
 * 管理マスタ画面のルート集約（F3 所有）。app.js はこのファイルだけを import する。
 *
 *   admin-users.js     #/admin/users            ユーザー（委任設定・パスワード初期化・無効化時の affected_tasks 警告）
 *   admin-masters.js   #/admin/departments, accounts, tax-codes, categories, payment-methods, roles（汎用 CRUD）
 *   admin-tasks.js     #/admin/approval-tasks   進行中タスク（代理承認 / 却下 / 差戻し）
 *   admin-audit.js     #/admin/audit            監査ログ
 *   admin-settings.js  #/admin/settings, #/admin/backup  設定・バックアップ
 *   admin-common.js    共通部品（一覧の骨組み・IN_USE 表示・warnings 表示）
 *
 * #/admin/routes（承認ルート）と #/admin/templates（仕訳テンプレート）は F4（admin-routes.js / admin-templates.js）が担当。
 * 契約: export const routes = [{ path, title, auth, render(container, ctx) }]（docs/dev/FRONTEND_CONVENTIONS.md 参照）。
 * モジュールのトップレベルで document / window に触らない。
 */
import { routes as usersRoutes } from './admin-users.js';
import { routes as mastersRoutes } from './admin-masters.js';
import { routes as tasksRoutes } from './admin-tasks.js';
import { routes as auditRoutes } from './admin-audit.js';
import { routes as settingsRoutes } from './admin-settings.js';

export const routes = [
  ...usersRoutes,
  ...mastersRoutes,
  ...tasksRoutes,
  ...auditRoutes,
  ...settingsRoutes,
];
