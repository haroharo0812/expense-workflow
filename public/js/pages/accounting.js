/**
 * 経理画面（F2 所有） #/accounting
 *
 * タブ（クエリ tab。ダッシュボードの経理カードもこのキーで遷移する）:
 *   - pending（既定）「仕訳待ち」 GET /journals/pending-reports?kind=journal（APPROVED → APPROVAL 仕訳）
 *   - payment 「支払待ち」          GET /journals/pending-reports?kind=payment（JOURNALIZED かつ要支払 → PAYMENT 仕訳）
 *       各行「仕訳作成」→ モーダル（event は行の event、テンプレートは event 一致かつ有効のみ・既定を初期選択、
 *       計上日は entry_date_source=TODAY のときのみ入力可）→「プレビュー」（POST /journals/preview）で行・貸借合計・差額、
 *       エラー（JOURNAL_UNBALANCED の details ヒント / NO_TARGET_LINES）→「この内容で作成」（POST /journals/generate）→ #/accounting/journals/:id
 *       下書きがある行は「下書きあり」バッジと「下書きを開く」リンク
 *   - journals 「仕訳一覧」  GET /journals?status=&event=&from=&to=&q=&limit=&offset=（フィルタとページング）
 *   - export   「CSV出力」   POST /journals/exports（期間・状態 CONFIRMED/EXPORTED・mark_exported）→ api.download
 *
 * 仕訳詳細 #/accounting/journals/:id は accounting-journal.js（routes を本ファイルから再エクスポート）。
 * 応答形は docs/dev/API_SHAPES.md の B2 節（実測値）に従う。トップレベルで document / window に触らない。
 */
import {
  el, table, badge, badgeText, button, link, field, createForm, modal, confirm, toast, handleApiError,
  fmtMoney, fmtNumber, fmtDate, fmtDateTime, fmtDays, todayInputDate, toInputDate, loading, replace,
  pageHeader, card, tabs, pagination, banner, kv, labelOf, dictOptions,
  JOURNAL_EVENT, JOURNAL_STATUS, TAX_MODE, ENTRY_DATE_SOURCE,
} from '../core/ui.js';
import { buildHash } from '../core/router.js';
import { routes as journalRoutes } from './accounting-journal.js';
import { entryTitle, journalLinesTable, totalsBlock, unbalancedDetails, isEngineError, loadTemplates, num } from './accounting-shared.js';

export const routes = [
  { path: '#/accounting', title: '経理', auth: 'ACCOUNTING', render },
  ...journalRoutes,
];

/** タブ定義 */
const TABS = [
  { key: 'pending', label: '仕訳待ち' },
  { key: 'payment', label: '支払待ち' },
  { key: 'journals', label: '仕訳一覧' },
  { key: 'export', label: 'CSV出力' },
];
const TAB_KEYS = TABS.map((t) => t.key);
/** 一覧の 1 ページ件数 */
const PAGE_LIMIT = 50;
/** 経過日数がこの値以上なら強調 */
const WARN_DAYS = 3;

/**
 * offset クエリを非負整数に正規化する。
 * @param {string|undefined} v
 */
function toOffset(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

function dash() {
  return el('span', { class: 'muted' }, '—');
}

/**
 * @param {HTMLElement} container
 * @param {{ params: object, query: object, app: object }} ctx
 */
async function render(container, { query, app }) {
  const tab = TAB_KEYS.includes(query.tab) ? query.tab : 'pending';
  container.appendChild(pageHeader('経理', { subtitle: '承認済申請の仕訳作成・確定・CSV 出力' }));
  const tabBar = tabs({
    items: TABS.map((t) => ({ key: t.key, label: t.label })),
    active: tab,
    onChange: (key) => app.navigate(buildHash('/accounting', { tab: key })),
  });
  container.appendChild(tabBar.el);
  const panel = el('div', { class: 'tab-panel' }, loading());
  container.appendChild(panel);

  // 仕訳待ち / 支払待ちの件数は常に表示する（両タブ分を 1 回で取得）
  const pendingPromise = app.api.get('/journals/pending-reports', { limit: 500 });
  const tabPromise = tab === 'journals' ? app.api.get('/journals', journalsQuery(query)) : Promise.resolve(null);
  const [pendingData, tabData] = await Promise.all([pendingPromise, tabPromise]);
  const pendingItems = Array.isArray(pendingData && pendingData.items) ? pendingData.items : [];
  const journalItems = pendingItems.filter((r) => r.kind === 'journal' || (r.kind === undefined && r.event === 'APPROVAL'));
  const paymentItems = pendingItems.filter((r) => r.kind === 'payment' || (r.kind === undefined && r.event === 'PAYMENT'));
  tabBar.setCount('pending', journalItems.length);
  tabBar.setCount('payment', paymentItems.length);

  if (tab === 'pending') renderPendingTab(panel, app, journalItems, 'journal');
  else if (tab === 'payment') renderPendingTab(panel, app, paymentItems, 'payment');
  else if (tab === 'journals') renderJournalsTab(panel, app, query, tabData);
  else renderExportTab(panel, app, query);
}

/* ============================================================
   仕訳待ち / 支払待ち
   ============================================================ */

/**
 * 仕訳待ち（kind=journal）/ 支払待ち（kind=payment）のテーブル。
 * @param {HTMLElement} panel
 * @param {object} app
 * @param {object[]} items pending-reports の items
 * @param {'journal'|'payment'} kind
 */
function renderPendingTab(panel, app, items, kind) {
  const isPayment = kind === 'payment';
  const columns = [
    { label: '申請番号', render: (r) => (r.report_no ? el('span', { class: 'mono' }, r.report_no) : el('span', { class: 'muted' }, '未採番')) },
    { label: '件名', className: 'wrap', render: (r) => r.title ?? '' },
    { label: '申請者 / 部門', render: (r) => el('div', el('div', r.applicant_name ?? ''), el('div', { class: 'text-sm muted' }, r.department_name ?? '—')) },
    { label: '状態', render: (r) => badge(r.status, 'report') },
    { label: '金額（税込）', num: true, render: (r) => fmtMoney(r.total_amount) },
  ];
  // 仕訳日 / 承認日は日付のみ（SPEC 9 章「日付は YYYY/MM/DD 表示」。時刻まで出すと 1,280px 幅で表が横スクロールする）
  if (isPayment) {
    columns.push({ label: '支払額（立替）', num: true, render: (r) => el('span', { class: 'text-strong' }, fmtMoney(r.reimburse_amount)) });
    columns.push({ label: '仕訳日', render: (r) => el('span', { title: fmtDateTime(r.journalized_at) }, fmtDate(r.journalized_at)) });
  } else {
    columns.push({ label: '支払要否', render: (r) => (Number(r.requires_payment) === 1 ? el('span', badgeText('要支払', 'info'), ' ', el('span', { class: 'text-sm muted' }, `立替 ${fmtMoney(r.reimburse_amount)}`)) : badgeText('支払不要', 'muted')) });
    columns.push({ label: '承認日', render: (r) => el('span', { title: fmtDateTime(r.decided_at) }, fmtDate(r.decided_at)) });
  }
  columns.push({ label: '経過', num: true, render: (r) => (r.days_elapsed === null || r.days_elapsed === undefined ? dash() : el('span', { class: num(r.days_elapsed) >= WARN_DAYS ? 'text-warn text-strong' : undefined }, fmtDays(r.days_elapsed))) });
  columns.push({
    label: '下書き',
    render: (r) => (r.draft_entry_id
      ? el('span', { class: 'nowrap' }, badgeText('下書きあり', 'draft-exists'), ' ', link(`#${r.draft_entry_id} を開く`, `#/accounting/journals/${r.draft_entry_id}`))
      : dash()),
  });
  columns.push({
    label: '操作',
    className: 'cell-actions',
    render: (r) => el('div', { class: 'btn-group' },
      link('申請を開く', `#/reports/${r.id}`, { className: 'btn btn-sm btn-secondary' }),
      r.draft_entry_id
        ? link('下書きを開く', `#/accounting/journals/${r.draft_entry_id}`, { className: 'btn btn-sm btn-primary' })
        : button('仕訳作成', { kind: 'primary', size: 'sm', onClick: () => openGenerateModal(app, r) })),
  });

  const tbl = table({
    columns,
    rows: items,
    empty: isPayment ? '支払待ちの申請はありません' : '仕訳待ちの申請はありません',
    onRowClick: (r) => app.navigate(`#/reports/${r.id}`),
  });
  const note = isPayment
    ? '仕訳済（承認仕訳 確定済）で立替払いの明細がある申請です。支払仕訳（PAYMENT）を確定すると「支払済」になります。'
    : '承認済の申請です。承認仕訳（APPROVAL）を確定すると「仕訳済」に、立替払いの明細が無い申請は同時に「支払済」になります。';
  replace(panel,
    el('div', { class: 'row-between mb-2' }, el('span', { class: 'text-sm text-2' }, `${items.length} 件`), el('span', { class: 'hint' }, note)),
    tbl);
}

/* ============================================================
   仕訳作成モーダル
   ============================================================ */

/**
 * 仕訳作成モーダル（テンプレート選択 → プレビュー → 作成）。
 * @param {object} app
 * @param {object} row pending-reports の 1 行（id, report_no, title, event, applicant_name, department_name, total_amount, reimburse_amount, requires_payment）
 */
async function openGenerateModal(app, row) {
  const event = row.event === 'PAYMENT' ? 'PAYMENT' : 'APPROVAL';
  let templates;
  try {
    templates = await loadTemplates(app, event);
  } catch (e) {
    if (e && e.name === 'ApiError') { handleApiError(e); return; }
    toast(e && e.message ? e.message : 'テンプレート一覧の取得に失敗しました', 'error', { duration: 8000 });
    return;
  }
  if (!templates.length) {
    toast(`有効な${labelOf(JOURNAL_EVENT, event)}のテンプレートがありません。管理者に仕訳テンプレートの登録を依頼してください`, 'error', { duration: 8000 });
    return;
  }
  const def = templates.find((t) => Number(t.is_default) === 1) || templates[0];
  const byId = new Map(templates.map((t) => [Number(t.id), t]));
  const selected = () => byId.get(Number(tplF.value)) || null;
  /** 選択中テンプレートの実効 entry_date_source（PAYMENT は TODAY 固定） */
  const dateSource = (t) => (t ? (t.event === 'PAYMENT' ? 'TODAY' : t.entry_date_source) : null);

  const tplF = field.select({
    name: 'template_id', label: '仕訳テンプレート', required: true, number: true, placeholder: false,
    options: templates.map((t) => ({ value: t.id, label: `${t.code} ${t.name}${Number(t.is_default) === 1 ? '（既定）' : ''}` })),
    value: def.id,
    onChange: () => { syncTemplate(); resetPreview(); },
  });
  const dateF = field.date({ name: 'entry_date', label: '計上日', value: todayInputDate(), onChange: resetPreview });
  const tplInfo = el('div', { class: 'hint' });
  const form = createForm({ fields: [tplF, dateF], layout: 'row-2' });
  const previewBox = el('div', { class: 'stack', hidden: true });
  const previewHint = el('div', { class: 'hint' }, '「プレビュー」で生成される仕訳行と貸借合計を確認してから「この内容で作成」を押してください（作成後も下書きとして行を編集できます）。');

  function syncTemplate() {
    const t = selected();
    const src = dateSource(t);
    const editable = src === 'TODAY';
    dateF.setDisabled(!editable);
    dateF.clearError();
    tplInfo.textContent = t
      ? `${labelOf(TAX_MODE, t.tax_mode)} / 計上日: ${labelOf(ENTRY_DATE_SOURCE, src)}${editable ? '（入力した日付を使用）' : '（テンプレートの基準で自動決定。入力不可）'}`
      : '';
  }
  function resetPreview() {
    previewBox.hidden = true;
    replace(previewBox);
    previewHint.hidden = false;
  }
  /** 送信ボディ（未選択・計上日未入力は null） */
  function buildBody() {
    form.clearErrors();
    const t = selected();
    if (!t) { tplF.setError('テンプレートを選択してください'); return null; }
    const body = { report_id: row.id, template_id: Number(t.id) };
    if (dateSource(t) === 'TODAY') {
      if (!dateF.value) { dateF.setError('計上日を入力してください'); return null; }
      body.entry_date = dateF.value;
    }
    return body;
  }
  function showPreview(res) {
    previewHint.hidden = true;
    previewBox.hidden = false;
    const entry = res.entry || {};
    replace(previewBox,
      el('div', { class: 'row-between' },
        el('div', el('span', { class: 'field-label' }, '計上日 '), el('span', { class: 'text-strong' }, fmtDate(entry.entry_date)), ' ',
          el('span', { class: 'text-sm muted' }, `（${labelOf(ENTRY_DATE_SOURCE, entry.entry_date_source)}）`)),
        el('div', { class: 'text-sm' }, el('span', { class: 'field-label' }, '摘要 '), entry.description ?? '')),
      journalLinesTable(res.lines, { compact: true }),
      totalsBlock(res.totals || { debit: entry.total_debit, credit: entry.total_credit }),
      Array.isArray(res.warnings) && res.warnings.length
        ? banner({ kind: 'warn', title: 'テンプレートの警告', body: el('ul', { class: 'help-list' }, res.warnings.map((w) => el('li', `${w.path ? `${w.path}: ` : ''}${w.message}`))) })
        : null);
  }
  function showEngineError(err) {
    err.handled = true;
    previewHint.hidden = true;
    previewBox.hidden = false;
    replace(previewBox, unbalancedDetails(err));
  }
  syncTemplate();

  const info = kv([
    ['申請', el('span', el('span', { class: 'mono' }, row.report_no ?? '未採番'), ' ', row.title ?? '')],
    ['申請者', `${row.applicant_name ?? ''}（${row.department_name ?? '—'}）`],
    ['金額（税込）', `${fmtMoney(row.total_amount)} 円`],
    event === 'PAYMENT' ? ['支払額（立替）', `${fmtMoney(row.reimburse_amount)} 円`] : ['支払要否', Number(row.requires_payment) === 1 ? `あり（立替 ${fmtMoney(row.reimburse_amount)} 円）` : 'なし（承認仕訳の確定と同時に支払済になります）'],
    ['仕訳種別', `${labelOf(JOURNAL_EVENT, event)}（${event}）`],
  ]);

  modal({
    title: `仕訳作成 — ${labelOf(JOURNAL_EVENT, event)}`,
    size: 'xl',
    body: el('div', { class: 'stack' }, info, el('div', { class: 'divider' }), form.el, tplInfo, previewHint, previewBox),
    actions: [
      { label: 'キャンセル' },
      {
        label: 'プレビュー',
        onClick: async () => {
          const body = buildBody();
          if (!body) return;
          previewHint.hidden = true;
          previewBox.hidden = false;
          replace(previewBox, loading('プレビューを生成しています…'));
          try {
            showPreview(await app.api.post('/journals/preview', body));
          } catch (e) {
            if (isEngineError(e)) { showEngineError(e); return; }
            resetPreview();
            handleApiError(e, { form });
          }
        },
      },
      {
        label: 'この内容で作成',
        kind: 'primary',
        onClick: async ({ close }) => {
          const body = buildBody();
          if (!body) return;
          try {
            const r = await app.api.post('/journals/generate', body);
            close(r);
            toast(`仕訳（下書き #${r.id}）を作成しました。内容を確認して確定してください`, 'success');
            app.navigate(`#/accounting/journals/${r.id}`);
          } catch (e) {
            if (isEngineError(e)) { showEngineError(e); return; }
            if (e && e.name === 'ApiError' && e.code === 'JOURNAL_DRAFT_EXISTS') {
              e.handled = true;
              const draftId = e.details && e.details.entry_id;
              previewHint.hidden = true;
              previewBox.hidden = false;
              replace(previewBox, banner({
                kind: 'warn', title: '下書きの仕訳があります', body: el('div', e.message),
                actions: draftId ? [button('下書きを開く', { kind: 'secondary', size: 'sm', onClick: () => { close(); app.navigate(`#/accounting/journals/${draftId}`); } })] : [],
              }));
              return;
            }
            if (e && e.isStale) { close(); app.router.refresh(); return; }
            handleApiError(e, { form });
          }
        },
      },
    ],
  });
}

/* ============================================================
   仕訳一覧
   ============================================================ */

/**
 * 仕訳一覧の API クエリを画面クエリから組み立てる。
 * @param {object} query
 */
function journalsQuery(query) {
  return {
    status: query.status || undefined,
    event: query.event || undefined,
    from: query.from || undefined,
    to: query.to || undefined,
    q: query.q || undefined,
    limit: PAGE_LIMIT,
    offset: toOffset(query.offset),
  };
}

/**
 * 仕訳一覧タブ（フィルタ + テーブル + ページング）。
 * @param {HTMLElement} panel
 * @param {object} app
 * @param {object} query 画面クエリ
 * @param {{ items: object[], total: number }} data GET /journals の応答
 */
function renderJournalsTab(panel, app, query, data) {
  const items = Array.isArray(data && data.items) ? data.items : [];
  const total = Number(data && data.total) || 0;
  const offset = toOffset(query.offset);

  const stF = field.select({ name: 'status', label: '状態', options: dictOptions(JOURNAL_STATUS), value: query.status || '', placeholder: 'すべて', small: true });
  const evF = field.select({ name: 'event', label: '種別', options: dictOptions(JOURNAL_EVENT), value: query.event || '', placeholder: 'すべて', small: true });
  const fromF = field.date({ name: 'from', label: '計上日（自）', value: query.from || '', small: true });
  const toF = field.date({ name: 'to', label: '計上日（至）', value: query.to || '', small: true });
  const doSearch = () => app.navigate(buildHash('/accounting', {
    tab: 'journals', status: stF.value, event: evF.value, from: fromF.value, to: toF.value, q: (qF.value || '').trim(),
  }));
  const qF = field.text({ name: 'q', label: '検索', value: query.q || '', placeholder: '仕訳番号 / 申請番号 / 件名 / 摘要 / 申請者', small: true, size: 'md', onEnter: doSearch });
  const filters = el('div', { class: 'row' },
    stF.el, evF.el, fromF.el, toF.el, qF.el,
    el('div', { class: 'field' }, el('span', { class: 'field-label' }, ' '), el('div', { class: 'btn-group' },
      button('検索', { kind: 'primary', size: 'sm', onClick: doSearch }),
      button('クリア', { size: 'sm', onClick: () => app.navigate(buildHash('/accounting', { tab: 'journals' })) }))));

  const tbl = table({
    columns: [
      { label: '仕訳番号', render: (r) => (r.entry_no ? el('span', { class: 'mono' }, r.entry_no) : el('span', { class: 'muted' }, entryTitle(r))) },
      { label: '計上日', render: (r) => fmtDate(r.entry_date) },
      { label: '伝票種別', render: (r) => r.kind || labelOf(JOURNAL_EVENT, r.event) },
      { label: '状態', render: (r) => badge(r.status, 'journal') },
      { label: '申請番号', render: (r) => (r.report_no ? el('span', { class: 'mono' }, r.report_no) : dash()) },
      { label: '件名', className: 'wrap', render: (r) => r.title ?? '' },
      { label: '申請者', render: (r) => r.applicant_name ?? '' },
      { label: '金額（借方合計）', num: true, render: (r) => el('span', num(r.total_debit) !== num(r.total_credit) && el('span', { class: 'text-danger text-sm' }, '不一致 '), fmtMoney(r.total_debit)) },
      { label: '行数', num: true, render: (r) => fmtNumber(r.line_count ?? 0) },
      { label: 'テンプレート', render: (r) => (r.template_code ? `${r.template_code}` : (r.reversal_of_id ? '（反対仕訳）' : dash())) },
      { label: '摘要', className: 'wrap', render: (r) => r.description || dash() },
    ],
    rows: items,
    empty: '仕訳はありません',
    onRowClick: (r) => app.navigate(`#/accounting/journals/${r.id}`),
  });
  const pager = pagination({
    total, limit: PAGE_LIMIT, offset,
    onChange: (o) => app.navigate(buildHash('/accounting', { ...journalsQuery(query), limit: undefined, tab: 'journals', offset: o > 0 ? o : undefined })),
  });
  replace(panel, card({ body: filters }).el, tbl, pager);
}

/* ============================================================
   CSV 出力
   ============================================================ */

/**
 * CSV 出力タブ。
 * @param {HTMLElement} panel
 * @param {object} app
 * @param {object} query
 */
function renderExportTab(panel, app, query) {
  const now = new Date();
  const fromF = field.date({ name: 'from', label: '計上日（自）', required: true, value: query.from || toInputDate(new Date(now.getFullYear(), now.getMonth(), 1)) });
  const toF = field.date({ name: 'to', label: '計上日（至）', required: true, value: query.to || todayInputDate() });
  const cConfirmed = field.checkbox({ name: 'st_confirmed', label: '確定（未出力）', checked: true });
  const cExported = field.checkbox({ name: 'st_exported', label: '出力済（再出力）', checked: false });
  const markF = field.checkbox({
    name: 'mark_exported', label: '出力した確定仕訳を「出力済」にする', checked: true,
    help: 'オンのとき、対象の「確定」仕訳は同時に「出力済」になり、以後の訂正は反対仕訳で行います。オフなら状態は変わりません',
  });
  const countBox = el('div', { class: 'hint' }, '「対象件数を確認」で出力される仕訳の件数を表示します');
  const form = createForm({ fields: [fromF, toF], layout: 'row-2' });

  const statuses = () => [cConfirmed.value && 'CONFIRMED', cExported.value && 'EXPORTED'].filter(Boolean);
  const validate = () => {
    form.clearErrors();
    let ok = true;
    if (!fromF.value) { fromF.setError('開始日を入力してください'); ok = false; }
    if (!toF.value) { toF.setError('終了日を入力してください'); ok = false; }
    if (fromF.value && toF.value && fromF.value > toF.value) { toF.setError('終了日は開始日以降にしてください'); ok = false; }
    if (!statuses().length) { toast('出力する状態（確定 / 出力済）を 1 つ以上選択してください', 'warn'); ok = false; }
    return ok;
  };
  const countTargets = async () => {
    const r = await app.api.get('/journals', { status: statuses().join(','), from: fromF.value, to: toF.value, limit: 1 });
    return Number(r && r.total) || 0;
  };
  const countBtn = button('対象件数を確認', {
    onClick: async () => {
      if (!validate()) return;
      const n = await countTargets();
      countBox.textContent = `対象: ${fmtNumber(n)} 件（${fmtDate(fromF.value)}〜${fmtDate(toF.value)}、${statuses().map((s) => labelOf(JOURNAL_STATUS, s)).join(' / ')}）`;
    },
  });
  const exportBtn = button('CSV出力', {
    kind: 'primary',
    onClick: async () => {
      if (!validate()) return;
      const st = statuses();
      const n = await countTargets();
      if (n === 0 && !(await confirm('対象の仕訳が 0 件です。ヘッダ行のみの CSV を出力しますか？', { okLabel: 'CSV出力' }))) return;
      if (markF.value && st.includes('CONFIRMED') && n > 0
        && !(await confirm(`${fmtNumber(n)} 件を出力します。対象の「確定」仕訳は「出力済」になります。よろしいですか？`, { okLabel: 'CSV出力' }))) return;
      const fallback = `journal_${todayInputDate().replace(/-/g, '')}.csv`;
      const r = await app.api.download('/journals/exports', { from: fromF.value, to: toF.value, status: st, mark_exported: !!markF.value }, fallback);
      toast(`CSV を出力しました（${r.filename}、${fmtNumber(n)} 件）`, 'success');
      countBox.textContent = `出力済: ${r.filename}（${fmtNumber(n)} 件、${fmtNumber(r.size)} バイト）`;
    },
  });

  const help = el('ul', { class: 'help-list' },
    el('li', '対象は計上日が期間内で、状態が「確定」または「出力済」の仕訳です（反対仕訳を含む）。下書き・取消・反対仕訳済は出力されません。'),
    el('li', '文字コードは UTF-8（BOM 付き）、改行 CRLF、20 列固定（仕訳番号・伝票日付・行No・貸借・科目コード・科目名・補助科目コード・部門コード・部門名・取引先・税区分コード・税率・税額・税計算区分・金額・摘要・申請番号・申請者・伝票種別・インボイス登録番号）。'),
    el('li', 'Shift_JIS が必要な場合は Excel で開いて別名保存してください。'));

  replace(panel,
    card({
      title: 'CSV出力',
      body: el('div', { class: 'stack' },
        form.el,
        el('div', { class: 'field' }, el('span', { class: 'field-label' }, '対象の状態'), el('div', { class: 'row' }, cConfirmed.el, cExported.el)),
        markF.el,
        countBox,
        el('div', { class: 'form-actions' }, countBtn, exportBtn)),
      footer: help,
    }).el);
}
