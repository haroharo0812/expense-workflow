/**
 * 承認画面（F2 所有） #/approvals
 *
 * タブ（クエリ tab）:
 *   - inbox（既定）「承認待ち」 GET /approvals/inbox の項目
 *       申請番号・件名・申請者/部門・金額・ステップ位置 seq/total・ALL 進捗 acted/candidate・round≥2 は「再提出」バッジ・経過日数
 *       行の「開く」→ #/reports/:id?task_id=<task_id>（詳細 + 承認操作パネルは F1）
 *       一覧上のクイック操作: 承認 / 却下 / 差戻し（モーダルでコメント入力。却下・差戻しは必須）
 *   - history 「処理済」 GET /approvals/history?limit=&offset= をページング表示
 *
 * 応答形は docs/dev/API_SHAPES.md の B1 節（実測値）に従う。
 * モジュールのトップレベルで document / window に触らない。
 */
import {
  el, table, badge, badgeText, button, link, fmtMoney, fmtDateTime, fmtDays, loading, replace,
  pageHeader, tabs, pagination, promptText, toast, handleApiError,
} from '../core/ui.js';
import { buildHash } from '../core/router.js';

export const routes = [
  { path: '#/approvals', title: '承認', auth: 'user', render },
];

/** タブキー */
const TAB_KEYS = ['inbox', 'history'];
/** 処理済タブの 1 ページ件数 */
const PAGE_LIMIT = 50;
/** 経過日数がこの値以上なら強調表示 */
const WARN_DAYS = 3;

/** クイック操作の定義（SPEC 9 章のボタン文言固定） */
const ACTIONS = Object.freeze({
  APPROVE: { path: 'approve', label: '承認', required: false, done: '承認しました' },
  REJECT: { path: 'reject', label: '却下', required: true, done: '却下しました' },
  RETURN: { path: 'return', label: '差戻し', required: true, done: '差戻しました' },
});

/**
 * offset クエリを非負整数に正規化する。
 * @param {string|undefined} v
 * @returns {number}
 */
function toOffset(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/**
 * 再提出（round ≥ 2）か。
 * @param {{ round?: number, is_resubmit?: number }} r
 */
function isResubmit(r) {
  return Number(r.is_resubmit) === 1 || Number(r.round) >= 2;
}

/**
 * 申請番号セル（未採番 / 再提出バッジ付き）。
 * @param {{ report_no?: string|null, round?: number, is_resubmit?: number }} r
 */
function reportNoCell(r) {
  return el('span', { class: 'nowrap' },
    r.report_no ? el('span', { class: 'mono' }, r.report_no) : el('span', { class: 'muted' }, '未採番'),
    isResubmit(r) && ' ',
    isResubmit(r) && badgeText(`再提出（第 ${r.round} 回）`, 'resubmit'));
}

/**
 * 申請者 / 部門セル。
 * @param {{ applicant_name?: string, department_name?: string|null }} r
 */
function applicantCell(r) {
  return el('div', el('div', r.applicant_name ?? ''), el('div', { class: 'text-sm muted' }, r.department_name ?? '—'));
}

/**
 * 経過日数セル（WARN_DAYS 以上は強調）。
 * @param {number|null|undefined} days
 */
function daysCell(days) {
  if (days === null || days === undefined) return el('span', { class: 'muted' }, '—');
  const n = Number(days);
  return el('span', { class: n >= WARN_DAYS ? 'text-warn text-strong' : undefined }, fmtDays(n));
}

/**
 * @param {HTMLElement} container
 * @param {{ params: object, query: object, app: object }} ctx
 */
async function render(container, { query, app }) {
  const tab = TAB_KEYS.includes(query.tab) ? query.tab : 'inbox';
  const offset = toOffset(query.offset);

  container.appendChild(pageHeader('承認', { subtitle: '自分が承認者になっている申請の確認と処理' }));
  const tabBar = tabs({
    items: [{ key: 'inbox', label: '承認待ち' }, { key: 'history', label: '処理済' }],
    active: tab,
    onChange: (key) => app.navigate(buildHash('/approvals', { tab: key === 'inbox' ? undefined : key })),
  });
  container.appendChild(tabBar.el);
  const panel = el('div', { class: 'tab-panel' }, loading());
  container.appendChild(panel);

  if (tab === 'inbox') await renderInbox(panel, tabBar, app);
  else await renderHistory(panel, tabBar, app, offset);
}

/* ============================================================
   承認待ち
   ============================================================ */

/**
 * 承認待ちタブ。
 * @param {HTMLElement} panel
 * @param {{ setCount: Function }} tabBar
 * @param {object} app
 */
async function renderInbox(panel, tabBar, app) {
  const data = await app.api.get('/approvals/inbox');
  const items = Array.isArray(data && data.items) ? data.items : [];
  tabBar.setCount('inbox', items.length);
  const reload = () => app.router.refresh();
  const detailHash = (r) => buildHash(`/reports/${r.report_id}`, { task_id: r.task_id });

  const tbl = table({
    columns: [
      { label: '申請番号', render: reportNoCell },
      { label: '件名', className: 'wrap', render: (r) => r.title ?? '' },
      { label: '申請者 / 部門', render: applicantCell },
      { label: '金額（税込）', num: true, render: (r) => fmtMoney(r.total_amount) },
      { label: 'ステップ', render: (r) => stepCell(r) },
      { label: '提出日時', render: (r) => fmtDateTime(r.submitted_at) },
      { label: '経過', num: true, render: (r) => daysCell(r.days_elapsed) },
      {
        label: '操作',
        className: 'cell-actions',
        render: (r) => el('div', { class: 'btn-group' },
          link('開く', detailHash(r), { className: 'btn btn-sm btn-secondary', title: '申請詳細を開く' }),
          button('承認', { kind: 'primary', size: 'sm', onClick: () => act(app, r, 'APPROVE', reload) }),
          button('却下', { kind: 'danger-outline', size: 'sm', onClick: () => act(app, r, 'REJECT', reload) }),
          button('差戻し', { kind: 'danger-outline', size: 'sm', onClick: () => act(app, r, 'RETURN', reload) })),
      },
    ],
    rows: items,
    empty: '現在、承認待ちの申請はありません',
    onRowClick: (r) => app.navigate(detailHash(r)),
  });

  replace(panel,
    el('div', { class: 'row-between mb-2' },
      el('span', { class: 'text-sm text-2' }, `承認待ち ${items.length} 件（提出が古い順）`),
      el('span', { class: 'hint' }, '行をクリックすると申請詳細（ステッパー・明細）を確認できます')),
    tbl);
}

/**
 * ステップセル（ステップ名 + 位置 seq/total + ALL 進捗 + 委任表示）。
 * @param {object} r inbox の 1 行
 */
function stepCell(r) {
  const parts = [
    el('div', el('span', { class: 'text-strong' }, r.step_name ?? ''), ' ', el('span', { class: 'text-sm muted' }, `(${r.seq}/${r.total_steps})`)),
  ];
  if (r.mode === 'ALL') {
    parts.push(el('div', { class: 'mt-0' }, badgeText(`全員承認 済 ${r.acted_count ?? 0}/${r.candidate_count ?? 0}`, 'info')));
  }
  if (Number(r.is_delegate) === 1) {
    parts.push(el('div', { class: 'text-sm muted' }, '委任により候補（代理人）'));
  }
  return el('div', parts);
}

/**
 * クイック操作（承認 / 却下 / 差戻し）。コメントはモーダルで入力（却下・差戻しは必須）。
 * @param {object} app
 * @param {object} row inbox の 1 行
 * @param {'APPROVE'|'REJECT'|'RETURN'} action
 * @param {() => void} reload 成功後の再読込
 */
async function act(app, row, action, reload) {
  const a = ACTIONS[action];
  const title = `${a.label}: ${row.report_no ?? '未採番'}`;
  const message = [
    `件名: ${row.title ?? ''}`,
    `申請者: ${row.applicant_name ?? ''}（${row.department_name ?? '—'}）`,
    `金額（税込）: ${fmtMoney(row.total_amount)} 円`,
    `ステップ: ${row.step_name ?? ''}（${row.seq}/${row.total_steps}）${row.mode === 'ALL' ? ` 全員承認 済 ${row.acted_count ?? 0}/${row.candidate_count ?? 0}` : ''}`,
  ].join('\n');
  const comment = await promptText({
    title,
    message,
    label: a.required ? 'コメント（必須）' : 'コメント（任意）',
    required: a.required,
    okLabel: a.label,
    danger: action !== 'APPROVE',
  });
  if (comment === null) return;

  let res;
  try {
    const body = comment ? { comment } : {};
    res = await app.api.post(`/approvals/${row.task_id}/${a.path}`, body);
  } catch (e) {
    if (e && e.isStale) { reload(); return; }
    handleApiError(e);
    return;
  }
  toast(resultMessage(action, row, res), 'success');
  reload();
}

/**
 * 操作結果のメッセージ（承認後の進み先を添える）。
 * @param {'APPROVE'|'REJECT'|'RETURN'} action
 * @param {object} row
 * @param {object} res 更新後の申請詳細
 */
function resultMessage(action, row, res) {
  const base = ACTIONS[action].done;
  if (action !== 'APPROVE' || !res || typeof res !== 'object') return base;
  if (res.status === 'APPROVED') return `${base}（すべてのステップが完了し、申請は承認済になりました）`;
  if (res.status === 'PENDING') {
    const sameStep = Number(res.round) === Number(row.round) && Number(res.current_step) === Number(row.seq);
    if (sameStep) return `${base}（全員承認の完了待ちです）`;
    if (res.current_step_name) return `${base}（次のステップ: ${res.current_step_name}）`;
  }
  return base;
}

/* ============================================================
   処理済
   ============================================================ */

/**
 * 処理内容のバッジ（承認 / 却下 / 差戻し + 代理）。
 * @param {{ action: string, on_behalf?: number, on_behalf_of_name?: string|null }} r
 */
function actionCell(r) {
  const kind = r.action === 'APPROVE' ? 'ok' : r.action === 'REJECT' ? 'danger' : r.action === 'RETURN' ? 'warn' : 'muted';
  const label = r.action === 'APPROVE' ? '承認' : r.action === 'REJECT' ? '却下' : r.action === 'RETURN' ? '差戻し' : String(r.action ?? '');
  return el('div', badgeText(label, kind),
    Number(r.on_behalf) === 1 && r.on_behalf_of_name && el('div', { class: 'text-sm muted' }, `代理: ${r.on_behalf_of_name}`));
}

/**
 * 処理済タブ（ページング）。
 * @param {HTMLElement} panel
 * @param {{ setCount: Function }} tabBar
 * @param {object} app
 * @param {number} offset
 */
async function renderHistory(panel, tabBar, app, offset) {
  const data = await app.api.get('/approvals/history', { limit: PAGE_LIMIT, offset });
  const items = Array.isArray(data && data.items) ? data.items : [];
  const total = Number(data && data.total !== undefined ? data.total : items.length) || 0;
  const limit = Number(data && data.limit) || PAGE_LIMIT;
  const off = Number(data && data.offset !== undefined ? data.offset : offset) || 0;
  tabBar.setCount('history', total);

  const tbl = table({
    columns: [
      { label: '処理日時', render: (r) => fmtDateTime(r.acted_at) },
      { label: '処理', render: actionCell },
      { label: '申請番号', render: (r) => el('span', { class: 'nowrap' }, r.report_no ? el('span', { class: 'mono' }, r.report_no) : el('span', { class: 'muted' }, '未採番'), Number(r.round) >= 2 && ' ', Number(r.round) >= 2 && badgeText(`第 ${r.round} 回`, 'resubmit')) },
      { label: '件名', className: 'wrap', render: (r) => r.title ?? '' },
      { label: '申請者 / 部門', render: applicantCell },
      { label: '金額（税込）', num: true, render: (r) => fmtMoney(r.total_amount) },
      { label: 'ステップ', render: (r) => r.step_name || el('span', { class: 'muted' }, '—') },
      { label: '申請の現在状態', render: (r) => badge(r.report_status, 'report') },
      { label: 'コメント', className: 'wrap', render: (r) => r.comment || el('span', { class: 'muted' }, '—') },
    ],
    rows: items,
    empty: '処理済の申請はありません',
    onRowClick: (r) => app.navigate(`#/reports/${r.report_id}`),
  });
  const pager = pagination({
    total, limit, offset: off,
    onChange: (o) => app.navigate(buildHash('/approvals', { tab: 'history', offset: o > 0 ? o : undefined })),
  });
  replace(panel,
    el('div', { class: 'row-between mb-2' },
      el('span', { class: 'text-sm text-2' }, `自分が処理した承認・却下・差戻し（新しい順）`)),
    tbl, pager);
}
