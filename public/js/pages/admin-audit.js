/**
 * 監査ログ画面（F3 所有） #/admin/audit
 *
 *   GET /api/admin/audit-logs?from=&to=&user_id=&action=&target_type=&target_id=&q=&limit=&offset= → { items, total }
 *     items[]: { id, user_id, user_login_id, user_name, ip, action, target_type, target_id, detail（detail_json のパース済み。無ければ null）, created_at }
 *   絞り込み: 期間（created_at の日付・両端含む）/ ユーザー / action / 対象種別 / 対象ID / キーワード。フィルタは hash クエリに反映。
 *   detail は行内の <details> で折り畳み表示（JSON 整形）。追記専用のため編集・削除の操作は無い。
 *
 * 応答形は docs/dev/API_SHAPES.md の B3 節（実測値）に従う。モジュールのトップレベルで document / window に触らない。
 */
import { el, field, badgeText, link, fmtDateTime, labelOf, dictOptions, AUDIT_ACTION } from '../core/ui.js';
import { listPage, tableLabel, TABLE_LABELS, dash } from './admin-common.js';

export const routes = [
  { path: '#/admin/audit', title: '監査ログ', auth: 'ADMIN', render },
];

/** 対象種別の選択肢（監査で使われるテーブル名。SPEC 8.2） */
const TARGET_TYPES = ['users', 'departments', 'accounts', 'tax_codes', 'expense_categories', 'payment_methods', 'roles', 'approval_routes', 'journal_templates',
  'expense_reports', 'approval_tasks', 'journal_entries', 'app_settings', 'database', 'sessions'];

/** action の分類（バッジ色） */
function actionKind(action) {
  if (/^LOGIN_FAIL|LOCKED|ACCESS_DENIED/.test(action)) return 'danger';
  if (/^(REJECT|RETURN|JOURNAL_CANCEL|JOURNAL_REVERSE|MASTER_DISABLE|REPORT_DELETE|JOURNAL_DELETE|REPORT_CANCEL|REPORT_WITHDRAW)$/.test(action)) return 'warn';
  if (/^(APPROVE|JOURNAL_CONFIRM|REPORT_SUBMIT|LOGIN_OK)$/.test(action)) return 'ok';
  return 'info';
}

/**
 * 対象セル（種別 + ID。申請・仕訳は画面へのリンク）。
 * @param {{ target_type?: string|null, target_id?: string|null }} r
 */
function targetCell(r) {
  if (!r.target_type && !r.target_id) return dash();
  const id = r.target_id === null || r.target_id === undefined ? '' : String(r.target_id);
  let idEl = el('span', { class: 'mono' }, id);
  if (id && /^\d+$/.test(id)) {
    if (r.target_type === 'expense_reports') idEl = link(id, `#/reports/${id}`, { className: 'mono' });
    else if (r.target_type === 'journal_entries') idEl = link(id, `#/accounting/journals/${id}`, { className: 'mono' });
  }
  return el('span', { class: 'nowrap' }, tableLabel(r.target_type), r.target_type && id ? ' ' : '', idEl);
}

/**
 * detail の折り畳み表示。
 * @param {any} detail
 */
function detailCell(detail) {
  if (detail === null || detail === undefined) return dash();
  let text;
  try { text = typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2); } catch { text = String(detail); }
  const summaryText = summarize(detail);
  return el('details',
    el('summary', { class: 'text-sm' }, summaryText),
    el('pre', { class: 'pre mono text-sm mt-2' }, text));
}

/**
 * detail の 1 行要約（before/after の変更キー、コメント等）。
 * @param {any} d
 */
function summarize(d) {
  if (!d || typeof d !== 'object') return '詳細';
  if (d.before && d.after && typeof d.after === 'object') {
    const keys = Object.keys(d.after).filter((k) => JSON.stringify(d.after[k]) !== JSON.stringify(d.before ? d.before[k] : undefined));
    return keys.length ? `変更: ${keys.slice(0, 5).join(', ')}${keys.length > 5 ? ' …' : ''}` : '詳細';
  }
  if (d.after && !d.before) return '登録内容';
  if (d.deleted) return '削除';
  if (d.comment) return `コメント: ${String(d.comment).slice(0, 30)}`;
  if (d.count !== undefined) return `件数: ${d.count}`;
  if (d.login_id) return `login_id: ${d.login_id}`;
  if (d.file_name) return d.file_name;
  return '詳細';
}

/**
 * @param {HTMLElement} container
 * @param {{ query: object, app: object }} ctx
 */
async function render(container, { query, app }) {
  // ユーザーの選択肢は無効ユーザーも含めたいので管理 API から取得（失敗時はマスタの有効ユーザーで代替）
  let userOptions = app.store.userOptions();
  try {
    const r = await app.api.get('/admin/users', { limit: 500 });
    userOptions = (r.items || []).map((u) => ({ value: u.id, label: `${u.name}（${u.login_id}）${Number(u.is_active) === 0 ? '（無効）' : ''}` }));
  } catch { /* マスタの有効ユーザーで代替 */ }

  const filterFields = [
    field.date({ name: 'from', label: '期間（自）', small: true, value: query.from ?? '' }),
    field.date({ name: 'to', label: '期間（至）', small: true, value: query.to ?? '' }),
    field.select({ name: 'user_id', label: 'ユーザー', number: true, small: true, size: 'md', placeholder: 'すべて', options: userOptions, value: query.user_id ?? '' }),
    field.select({ name: 'action', label: '操作（action）', small: true, size: 'md', placeholder: 'すべて', options: dictOptions(AUDIT_ACTION, { withCode: true }), value: query.action ?? '' }),
    field.select({ name: 'target_type', label: '対象種別', small: true, size: 'sm', placeholder: 'すべて', options: TARGET_TYPES.map((t) => ({ value: t, label: `${TABLE_LABELS[t] ?? t}（${t}）` })), value: query.target_type ?? '' }),
    field.text({ name: 'target_id', label: '対象ID', small: true, size: 'xs', value: query.target_id ?? '', mono: true }),
    field.text({ name: 'q', label: 'キーワード', small: true, size: 'md', placeholder: 'action・対象・detail・ユーザー', value: query.q ?? '', type: 'search' }),
  ];

  await listPage(container, {
    app,
    title: '監査ログ',
    subtitle: '追記専用（編集・削除はできません）',
    hashPath: '/admin/audit',
    query,
    filterFields,
    load: ({ limit, offset }) => app.api.get('/admin/audit-logs', {
      from: query.from, to: query.to, user_id: query.user_id, action: query.action, target_type: query.target_type, target_id: query.target_id, q: query.q, limit, offset,
    }),
    columns: () => [
      { key: 'created_at', label: '日時', render: (r) => el('span', { class: 'nowrap mono' }, fmtDateTime(r.created_at, { seconds: true })) },
      {
        key: 'user_name', label: 'ユーザー',
        render: (r) => (r.user_id
          ? el('div', el('div', r.user_name ?? `#${r.user_id}`), r.user_login_id ? el('div', { class: 'text-sm muted mono' }, r.user_login_id) : null)
          : el('span', { class: 'muted' }, '（未ログイン）')),
      },
      { key: 'action', label: '操作', render: (r) => el('div', badgeText(labelOf(AUDIT_ACTION, r.action), actionKind(r.action)), el('div', { class: 'text-sm muted mono' }, r.action)) },
      { key: 'target_type', label: '対象', render: targetCell },
      { key: 'ip', label: 'IP', render: (r) => (r.ip ? el('span', { class: 'mono text-sm' }, r.ip) : dash()) },
      { key: 'detail', label: '詳細', className: 'wrap', render: (r) => detailCell(r.detail) },
    ],
    empty: '該当する監査ログはありません',
    compact: true,
  });
}
