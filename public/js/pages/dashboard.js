/**
 * ダッシュボード（F0 所有） #/
 *
 * GET /api/dashboard（B1 実装）の応答形:
 * {
 *   action_required: { RETURNED, WITHDRAWN, DRAFT },
 *   my_reports: { by_status: { DRAFT, PENDING, ... 9 状態 }, recent: [{ id, report_no, title, total_amount, status, updated_at, current_step_name }] },
 *   approvals: { pending },
 *   accounting: null | { awaiting_journal, awaiting_payment, draft_journals }   // ACCOUNTING のときのみ
 * }
 *
 * - 要対応ブロック（差戻し / 取下げ / 下書き）→ #/reports?status=…
 * - 自分の申請 状態別件数カード → #/reports?status=…
 * - 承認待ち → #/approvals
 * - 最近の申請 → #/reports/:id
 * - 経理カード → #/accounting?tab=pending | payment | journals&status=DRAFT
 */
import { el, link, table, badge, fmtMoney, fmtNumber, fmtDateTime, loading, replace, pageHeader, card, REPORT_STATUS, REPORT_STATUS_ORDER } from '../core/ui.js';
import { buildHash } from '../core/router.js';

export const routes = [
  { path: '#/', title: 'ダッシュボード', auth: 'user', render },
];

/** 要対応の並び（表示名は REPORT_STATUS と同じ） */
const ACTION_ITEMS = [
  { status: 'RETURNED', label: '差戻し', hint: '修正して再提出、または取消' },
  { status: 'WITHDRAWN', label: '取下げ', hint: '修正して再提出、または取消' },
  { status: 'DRAFT', label: '下書き', hint: '提出待ちの下書き' },
];

/** 状態カードの並び */
const STATUS_CARD_ORDER = ['PENDING', 'APPROVED', 'JOURNALIZED', 'PAID', 'DRAFT', 'RETURNED', 'WITHDRAWN', 'REJECTED', 'CANCELLED'];

function n(v) {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
}

/**
 * 統計カード（リンク）。
 */
function statCard({ label, value, hash, accent, note, badgeEl }) {
  const v = n(value);
  return el('a', { class: ['stat-card', accent && `accent-${accent}`], href: hash },
    el('span', { class: 'stat-label' }, badgeEl || label),
    el('span', { class: ['stat-value', v === 0 && 'is-zero'] }, fmtNumber(v)),
    note && el('span', { class: 'stat-note' }, note));
}

/**
 * 要対応ブロック。
 */
function actionRequiredBlock(ar) {
  const counts = ACTION_ITEMS.map((it) => ({ ...it, count: n(ar && ar[it.status]) }));
  const total = counts.reduce((s, x) => s + x.count, 0);
  const items = el('div', { class: 'action-items' });
  for (const it of counts) {
    items.appendChild(el('a', { class: ['action-item', it.count === 0 && 'is-zero'], href: buildHash('/reports', { status: it.status }), title: it.hint },
      el('span', it.label),
      el('span', { class: 'action-count' }, fmtNumber(it.count)),
      el('span', { class: 'text-sm muted' }, '件')));
  }
  return el('section', { class: ['action-required', total === 0 && 'is-empty'], 'aria-label': '要対応' },
    el('div', { class: 'action-required-title' }, total === 0 ? '要対応' : `要対応 ${fmtNumber(total)} 件`),
    items,
    total === 0 && el('span', { class: 'action-required-empty' }, '要対応の申請はありません'));
}

/**
 * @param {HTMLElement} container
 * @param {{ params: object, query: object, app: object }} ctx
 */
async function render(container, { app }) {
  const user = app.user;
  container.appendChild(pageHeader('ダッシュボード', {
    subtitle: `${user.name ?? ''} さん`,
    actions: [link('新規申請', '#/reports/new', { className: 'btn btn-primary' })],
  }));
  const body = el('div', { class: 'stack' }, loading());
  container.appendChild(body);

  const data = await app.api.get('/dashboard');
  const my = data.my_reports || {};
  const byStatus = my.by_status || {};
  const recent = Array.isArray(my.recent) ? my.recent : [];
  const approvals = data.approvals || {};
  const acc = data.accounting;

  // 自分の申請 状態別カード
  const statusGrid = el('div', { class: 'grid grid-3' });
  for (const st of STATUS_CARD_ORDER) {
    if (!REPORT_STATUS_ORDER.includes(st)) continue;
    statusGrid.appendChild(statCard({
      label: REPORT_STATUS[st],
      badgeEl: badge(st, 'report'),
      value: byStatus[st],
      hash: buildHash('/reports', { status: st }),
    }));
  }
  const myTotal = STATUS_CARD_ORDER.reduce((s, st) => s + n(byStatus[st]), 0);
  const myCard = card({
    title: '自分の申請',
    actions: [el('span', { class: 'text-sm muted' }, `全 ${fmtNumber(myTotal)} 件`), link('申請一覧へ', '#/reports', { className: 'btn btn-ghost btn-sm' })],
    body: statusGrid,
  });

  // 最近の申請
  const recentTable = table({
    columns: [
      { key: 'report_no', label: '申請番号', render: (r) => r.report_no || el('span', { class: 'muted' }, '未採番') },
      { key: 'title', label: '件名', className: 'wrap' },
      { key: 'total_amount', label: '金額', num: true, render: (r) => fmtMoney(r.total_amount) },
      { key: 'status', label: '状態', render: (r) => badge(r.status, 'report') },
      { key: 'current_step_name', label: '現在ステップ', render: (r) => (r.status === 'PENDING' ? (r.current_step_name || '') : el('span', { class: 'muted' }, '—')) },
      { key: 'updated_at', label: '更新日時', render: (r) => fmtDateTime(r.updated_at) },
    ],
    rows: recent,
    empty: '申請はありません',
    onRowClick: (r) => app.navigate(`#/reports/${r.id}`),
  });
  const recentCard = card({ title: '最近の申請', body: recentTable, flush: true, actions: [el('span', { class: 'text-sm muted' }, '最新 5 件')] });

  // 右列: 承認待ち・経理
  const side = el('div', { class: 'stack' });
  side.appendChild(el('div', null,
    el('div', { class: 'section-title' }, '承認'),
    statCard({ label: '承認待ち（自分が承認者）', value: approvals.pending, hash: '#/approvals', accent: n(approvals.pending) > 0 ? 'primary' : null, note: '承認画面へ' })));
  if (acc && typeof acc === 'object') {
    side.appendChild(el('div', null,
      el('div', { class: 'section-title' }, '経理'),
      el('div', { class: 'stack-sm' },
        statCard({ label: '仕訳待ち（承認済）', value: acc.awaiting_journal, hash: buildHash('/accounting', { tab: 'pending' }), accent: n(acc.awaiting_journal) > 0 ? 'success' : null }),
        statCard({ label: '支払待ち（仕訳済・要支払）', value: acc.awaiting_payment, hash: buildHash('/accounting', { tab: 'payment' }), accent: n(acc.awaiting_payment) > 0 ? 'success' : null }),
        statCard({ label: '未確定仕訳（下書き）', value: acc.draft_journals, hash: buildHash('/accounting', { tab: 'journals', status: 'DRAFT' }), accent: n(acc.draft_journals) > 0 ? 'warn' : null }))));
  }

  replace(body,
    actionRequiredBlock(data.action_required),
    el('div', { class: 'grid dashboard-grid' },
      el('div', { class: 'stack' }, myCard.el, recentCard.el),
      side));
}
