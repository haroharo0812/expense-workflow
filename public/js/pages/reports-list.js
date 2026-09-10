/**
 * 申請一覧 #/reports（F1 所有）
 *
 * - クエリ: status（状態コード。カンマ区切り可）/ q（申請番号・件名・目的・申請者名の部分一致）/ scope（mine 既定 / all）/ offset
 *   フィルタの状態は hash のクエリに反映する（buildHash → navigate。戻る操作で再現できる）
 * - API: GET /api/reports?scope=&status=&q=&limit=&offset= → { items, total, limit, offset }
 * - ACCOUNTING / ADMIN には「自分の申請 / すべての申請」の切替（scope=all）を表示する
 * - 行クリックで #/reports/:id、「新規作成」で #/reports/new。空状態は「申請はありません」（SPEC 9 章）
 */
import {
  el, link, button, field, table, badge, badgeText, fmtMoney, fmtDateTime, loading, replace, pageHeader, card, tabs, pagination,
  REPORT_STATUS, REPORT_STATUS_ORDER,
} from '../core/ui.js';
import { buildHash } from '../core/router.js';
import { reportNoEl } from './reports-common.js';

export const routes = [
  { path: '#/reports', title: '申請一覧', auth: 'user', render },
];

const PAGE_LIMIT = 50;

/**
 * @param {HTMLElement} container
 * @param {{ params: object, query: object, app: object }} ctx
 */
async function render(container, { query, app }) {
  const canAll = app.hasRole('ACCOUNTING', 'ADMIN');
  const state = {
    scope: canAll && query.scope === 'all' ? 'all' : 'mine',
    status: query.status || '',
    q: query.q || '',
    offset: Math.max(0, Number(query.offset) || 0),
    limit: PAGE_LIMIT,
  };

  /** 現在の state をクエリにして遷移する（同じ hash なら再描画） */
  const go = (offset = 0) => app.navigate(buildHash('/reports', {
    scope: state.scope === 'all' ? 'all' : undefined,
    status: state.status || undefined,
    q: state.q || undefined,
    offset: offset > 0 ? offset : undefined,
  }));

  container.appendChild(pageHeader('申請一覧', {
    subtitle: state.scope === 'all' ? 'すべての申請（経理・管理者）' : '自分の申請',
    actions: [link('新規作成', '#/reports/new', { className: 'btn btn-primary' })],
  }));

  // ---- フィルタ行 ----
  const statusF = field.select({
    name: 'status', label: '状態', placeholder: 'すべて', value: state.status,
    options: REPORT_STATUS_ORDER.map((s) => ({ value: s, label: REPORT_STATUS[s] })),
    onChange: (v) => { state.status = v || ''; go(0); },
  });
  const qF = field.text({
    name: 'q', label: '検索', value: state.q, placeholder: '申請番号・件名・目的・申請者名', size: 'lg',
    onEnter: () => { state.q = qF.value.trim(); go(0); },
  });
  const searchBtn = button('検索', { kind: 'secondary', onClick: () => { state.q = qF.value.trim(); go(0); } });
  const clearBtn = button('クリア', { kind: 'ghost', onClick: () => { state.q = ''; state.status = ''; go(0); } });
  const filterRow = el('div', { class: 'row' }, statusF.el, qF.el, el('div', { class: 'field' }, el('span', { class: 'field-label' }, ' '), el('div', { class: 'row' }, searchBtn, clearBtn)));

  let scopeTabs = null;
  if (canAll) {
    scopeTabs = tabs({
      items: [{ key: 'mine', label: '自分の申請' }, { key: 'all', label: 'すべての申請' }],
      active: state.scope,
      onChange: (key) => { state.scope = key; go(0); },
    });
  }
  const filterCard = card({ body: el('div', { class: 'stack-sm' }, scopeTabs && scopeTabs.el, filterRow) });
  container.appendChild(filterCard.el);

  const body = el('div', { class: 'stack' }, loading());
  container.appendChild(body);

  // ---- 取得 ----
  const res = await app.api.get('/reports', {
    scope: state.scope, status: state.status || undefined, q: state.q || undefined, limit: state.limit, offset: state.offset,
  });
  const items = Array.isArray(res && res.items) ? res.items : [];
  const total = Number(res && res.total) || 0;

  const columns = [
    { key: 'report_no', label: '申請番号', render: (r) => reportNoEl(r) },
    { key: 'title', label: '件名', className: 'wrap' },
  ];
  if (state.scope === 'all') {
    columns.push({ key: 'applicant_name', label: '申請者' });
    columns.push({ key: 'department_name', label: '部門', render: (r) => r.department_name || el('span', { class: 'muted' }, '—') });
  }
  columns.push(
    { key: 'total_amount', label: '金額（税込）', num: true, render: (r) => fmtMoney(r.total_amount) },
    { key: 'status', label: '状態', render: (r) => el('span', { class: 'row' }, badge(r.status, 'report'), Number(r.round) >= 2 && r.status === 'PENDING' && badgeText('再提出', 'resubmit')) },
    { key: 'current_step_name', label: '現在ステップ', render: (r) => (r.status === 'PENDING' ? (r.current_step_name || '') : el('span', { class: 'muted' }, '—')) },
    { key: 'requires_payment', label: '支払', center: true, render: (r) => (Number(r.requires_payment) === 1 ? '要' : el('span', { class: 'muted' }, '—')) },
    { key: 'submitted_at', label: '提出日時', render: (r) => fmtDateTime(r.submitted_at) || el('span', { class: 'muted' }, '—') },
    { key: 'updated_at', label: '更新日時', render: (r) => fmtDateTime(r.updated_at) },
  );

  const tbl = table({
    columns,
    rows: items,
    empty: '申請はありません',
    onRowClick: (r) => app.navigate(`#/reports/${r.id}`),
  });
  const pager = pagination({ total, limit: state.limit, offset: state.offset, onChange: (offset) => go(offset) });
  const listCard = card({
    title: state.status ? `${REPORT_STATUS[state.status] ?? state.status} の申請` : '申請',
    actions: [el('span', { class: 'text-sm muted' }, `全 ${fmtMoney(total)} 件`)],
    body: tbl,
    flush: true,
    footer: total > state.limit ? pager : null,
  });
  replace(body, listCard.el);
}
