/**
 * 仕訳テンプレート設計（F4 所有）
 *   #/admin/templates            一覧（コード・名称・イベント・税処理・計上日基準・行数・既定・有効・更新日時）+ 新規 / 編集 / 複製 / 無効化
 *   #/admin/templates/new        新規（?copy=<id> で複製元を読み込む）
 *   #/admin/templates/:id        編集: 2 カラム（左 = ヘッダ・行ルール表、右 = 定義チェック・プレビュー・JSON 入出力）
 *   #/admin/templates?id=<id>    → #/admin/templates/<id> へ転送
 *
 * API（docs/dev/API_SHAPES.md B3 節・B2 節。応答の lines_json はパース済み）:
 *   GET    /admin/journal-templates?limit=500&event=&is_active=&q=   → { items, total }
 *   GET    /admin/journal-templates/:id                               → 詳細（entry_count 付き）
 *   POST   /admin/journal-templates                                   → 201 詳細 + warnings
 *   PUT    /admin/journal-templates/:id                               → 200 詳細 + warnings（部分更新）
 *   DELETE /admin/journal-templates/:id                               → { deleted:1 } / 409 IN_USE（仕訳が参照）
 *   GET    /reports?scope=all&status=APPROVED,JOURNALIZED,PAID&limit=200 → プレビュー対象の申請（ADMIN は scope=all 可）
 *   POST   /journals/preview  { report_id, template: { code, name, event, tax_mode, entry_date_source, description_template, lines_json }, entry_date? }
 *          → { ok, report, template, entry{entry_date, description, total_debit, total_credit}, lines[], totals{debit,credit,difference}, warnings[] }
 *          422 JOURNAL_UNBALANCED / NO_TARGET_LINES / TAX_ACCOUNT_MISSING は details にヒント・内訳・生成行、VALIDATION は path が template. で始まる
 *
 * 保存前に public/js/shared/validators.mjs の validateTemplate（サーバと同一）を実行し、errors を該当行・項目の横に、warnings を右ペイン上部に表示する。
 * 規約: style 属性は書かない。モジュールのトップレベルで document / window に触らない。
 */
import {
  el, button, field, table, badgeText, banner, card, pageHeader, link, kv, loading, replace, clear, toast, confirm, modal,
  handleApiError, fmtMoney, fmtDate, fmtDateTime, fmtPercent, labelOf, dictOptions, debounce,
  JOURNAL_EVENT, TAX_MODE, ENTRY_DATE_SOURCE, AMOUNT_SOURCE, GROUP_BY, DEPARTMENT_SOURCE, TAX_CODE_SOURCE, PARTNER_SOURCE, SETTLEMENT_TYPE, TAX_CALC_KIND, SIDE, REPORT_STATUS,
} from '../core/ui.js';
import { buildHash } from '../core/router.js';
import { validateTemplate } from '../shared/validators.mjs';
import {
  LIST_LIMIT, chipPicker, jsonPane, checkPanel, rowOps, rowErrorSink, helpDetails, listFilterBar, activeFilter, qFilter, defaultBadge, activeBadge,
  showWarnings, inUseBlock, errorsFromApi, assignErrors, errorList, dash, intOrNull,
} from './admin-design-shared.js';

const API = '/admin/journal-templates';
const HASH = '/admin/templates';

export const routes = [
  { path: '#/admin/templates', title: '仕訳テンプレート設計', auth: 'ADMIN', render: renderList },
  { path: '#/admin/templates/new', title: '仕訳テンプレート（新規）', auth: 'ADMIN', render: renderEdit },
  { path: '#/admin/templates/:id', title: '仕訳テンプレート編集', auth: 'ADMIN', render: renderEdit },
];

/** 科目決定の短い表示名（select 用。説明は RULE_HELP） */
const ACCOUNT_SOURCE_SHORT = Object.freeze({ FIXED: '固定科目', CATEGORY: '経費区分の科目', PAYMENT_METHOD: '支払方法の科目', TAX: '仮払消費税科目' });

/** 伝票摘要のプレースホルダ */
const ENTRY_PLACEHOLDERS = ['report_no', 'applicant_name', 'department_name', 'title', 'entry_date', 'total_amount'];
/** 行摘要のプレースホルダ（伝票用も使える） */
const LINE_PLACEHOLDERS = ['category_name', 'payment_method_name', 'line_description', 'payee', 'expense_date', 'expense_date_range', 'tax_code_name', 'invoice_no', 'line_count', 'amount'];
const PLACEHOLDER_HELP = Object.freeze({
  report_no: '申請番号', applicant_name: '申請者名', department_name: '申請部門名', title: '件名', entry_date: '計上日', total_amount: '申請合計（税込）',
  category_name: '経費区分名', payment_method_name: '支払方法名', line_description: '明細の内容', payee: '支払先', expense_date: '明細日付',
  expense_date_range: '明細日付の範囲（min〜max）', tax_code_name: '税区分名', invoice_no: 'インボイス登録番号', line_count: '集約した明細数', amount: '行金額（3 桁区切り）',
});

/** 行ルール項目の説明（ツールチップと「項目の説明」に使う） */
const RULE_HELP = Object.freeze({
  side: '借方（DR）/ 貸方（CR）',
  account_source: '科目の決め方。固定科目 / 経費区分に設定された科目 / 支払方法の貸方科目 / 税区分の仮払消費税科目',
  account_code: '科目決定 = 固定科目 のときの勘定科目',
  amount_source: '税込（GROSS）/ 税抜（NET = 税込 − 税額）/ 消費税額（TAX）。いずれも明細値の合算で、集約後に再計算・再丸めはしません',
  group_by: '集約単位。科目・税区分・部門・相手先の決定に必要なキーは自動で追加されます（例: 経費区分で集約しても 10% と 8% が混在すれば税区分ごとに分かれる）',
  filter: '対象明細の絞り込み（経費区分 / 支払方法 / 税区分 / 支払種別）。空 = 全明細',
  department_source: '仕訳行の部門。申請部門 / 明細の負担部門 / 固定 / なし。「負担部門で集約」には「明細の負担部門」を指定',
  tax_code_source: '仕訳行の税区分。明細の税区分を引き継ぐ / なし（対象外）/ 固定。税込経理の費用行で「明細の税区分」にすると内税（税額付き）になります',
  partner_source: '相手先。申請者 / 明細の支払先（集約 = 明細 のときのみ）/ なし',
  description_template: '行摘要。プレースホルダは集約時「一意ならその値、複数なら先頭 + 他N件」',
});

/** 行ルールの雛形 */
const RULE_PRESETS = [
  { key: 'exp_net', label: '借方 費用（税抜・経費区分の科目・経費区分で集約）', rule: { side: 'DR', account_source: 'CATEGORY', amount_source: 'NET', group_by: 'CATEGORY', tax_code_source: 'LINE', partner_source: 'NONE', description_template: '{category_name}' } },
  { key: 'tax', label: '借方 仮払消費税（消費税額・税区分で集約）', rule: { side: 'DR', account_source: 'TAX', amount_source: 'TAX', group_by: 'TAX_CODE', tax_code_source: 'LINE', partner_source: 'NONE', description_template: '仮払消費税 {tax_code_name}' } },
  { key: 'exp_gross', label: '借方 費用（税込・経費区分の科目・内税）', rule: { side: 'DR', account_source: 'CATEGORY', amount_source: 'GROSS', group_by: 'CATEGORY', tax_code_source: 'LINE', partner_source: 'NONE', description_template: '{category_name}' } },
  { key: 'exp_line', label: '借方 費用（税抜・明細ごと・支払先を相手先に・負担部門）', rule: { side: 'DR', account_source: 'CATEGORY', amount_source: 'NET', group_by: 'LINE', department_source: 'LINE', tax_code_source: 'LINE', partner_source: 'PAYEE', description_template: '{category_name} {line_description}' } },
  { key: 'cr_pm', label: '貸方 支払方法の貸方科目（税込・支払方法で集約・相手先 = 申請者）', rule: { side: 'CR', account_source: 'PAYMENT_METHOD', amount_source: 'GROSS', group_by: 'PAYMENT_METHOD', tax_code_source: 'NONE', partner_source: 'APPLICANT', description_template: '{payment_method_name}' } },
  { key: 'dr_pm', label: '借方 未払金の消込（支払方法の貸方科目・税込・立替払いのみ）', rule: { side: 'DR', account_source: 'PAYMENT_METHOD', amount_source: 'GROSS', group_by: 'PAYMENT_METHOD', tax_code_source: 'NONE', partner_source: 'APPLICANT', filter: { settlement_types: ['REIMBURSE'] }, description_template: '{payment_method_name} 精算' } },
  { key: 'cr_fixed', label: '貸方 固定科目（税込・申請単位。科目は選択）', rule: { side: 'CR', account_source: 'FIXED', account_code: null, amount_source: 'GROSS', group_by: 'REPORT', tax_code_source: 'NONE', partner_source: 'NONE', description_template: '{report_no} {applicant_name}' } },
  { key: 'blank', label: '空の行', rule: { side: 'DR', account_source: 'CATEGORY', amount_source: 'NET', group_by: 'CATEGORY', tax_code_source: 'LINE', partner_source: 'NONE', description_template: '{category_name}' } },
];

/** テンプレート全体の雛形（SPEC 10.1 のデモ定義と同じ構成） */
const TEMPLATE_PRESETS = [
  {
    key: 'J_STD', label: '標準（税抜経理）: 費用 NET + 仮払消費税 TAX / 貸方 支払方法 GROSS',
    header: { event: 'APPROVAL', tax_mode: 'EXCLUSIVE', entry_date_source: 'APPROVED_AT', description_template: '経費精算 {report_no} {applicant_name}' },
    rules: ['exp_net', 'tax', 'cr_pm'],
  },
  {
    key: 'J_INC', label: '税込経理: 費用 GROSS（内税）/ 貸方 支払方法 GROSS',
    header: { event: 'APPROVAL', tax_mode: 'INCLUSIVE', entry_date_source: 'APPROVED_AT', description_template: '経費精算 {report_no} {applicant_name}' },
    rules: ['exp_gross', 'cr_pm'],
  },
  {
    key: 'J_LINE', label: '明細別（税抜）: 費用 NET を明細ごと（支払先・負担部門）+ 仮払消費税 / 貸方 支払方法 GROSS',
    header: { event: 'APPROVAL', tax_mode: 'EXCLUSIVE', entry_date_source: 'LINE_DATE_MAX', description_template: '経費精算 {report_no} {applicant_name}' },
    rules: ['exp_line', { key: 'tax', over: { group_by: 'LINE' } }, { key: 'cr_pm', over: { group_by: 'REPORT' } }],
  },
  {
    key: 'J_PAY', label: '支払（振込）: 借方 未払金消込（立替払いのみ）/ 貸方 普通預金',
    header: { event: 'PAYMENT', tax_mode: 'EXCLUSIVE', entry_date_source: 'TODAY', description_template: '経費精算 支払 {report_no} {applicant_name}' },
    rules: ['dr_pm', { key: 'cr_fixed', over: { account_code: '1120', filter: { settlement_types: ['REIMBURSE'] }, description_template: '{applicant_name} 振込' } }],
  },
];

/* ============================================================
   共通ヘルパ
   ============================================================ */

/**
 * マスタが未読込なら再取得する。
 * @param {object} app
 */
async function ensureMasters(app) {
  const m = app.masters;
  if (!m || !Array.isArray(m.accounts) || m.accounts.length === 0) {
    try { await app.refreshMasters(); } catch (e) { /* 表示は続行 */ }
  }
}

/**
 * validateTemplate に渡す masters。未読込なら null（存在確認をスキップ）。
 * @param {object} app
 */
function mastersForValidate(app) {
  const m = app.masters;
  if (!m || !Array.isArray(m.accounts) || m.accounts.length === 0) return null;
  return m;
}

/** 空配列 → null */
function nz(a) {
  return Array.isArray(a) && a.length ? [...a] : null;
}

/**
 * 行ルールの filter を画面状態（4 キーすべて配列）にする。
 * @param {object|null} f
 */
function filterState(f) {
  const src = f && typeof f === 'object' && !Array.isArray(f) ? f : {};
  return {
    category_ids: Array.isArray(src.category_ids) ? [...src.category_ids] : [],
    payment_method_ids: Array.isArray(src.payment_method_ids) ? [...src.payment_method_ids] : [],
    tax_codes: Array.isArray(src.tax_codes) ? [...src.tax_codes] : [],
    settlement_types: Array.isArray(src.settlement_types) ? [...src.settlement_types] : [],
  };
}

/**
 * filter の画面状態 → 送信形（全部空なら null）。
 * @param {object} f
 */
function filterPayload(f) {
  const out = { category_ids: nz(f.category_ids), payment_method_ids: nz(f.payment_method_ids), tax_codes: nz(f.tax_codes), settlement_types: nz(f.settlement_types) };
  return Object.values(out).some((v) => v !== null) ? out : null;
}

/**
 * filter の要約文（ボタンラベル・一覧用）。
 * @param {object} f 画面状態の filter
 * @param {object} store
 */
function filterSummary(f, store) {
  const parts = [];
  if (f.category_ids.length) parts.push(`経費区分: ${f.category_ids.map((id) => store.categoryName(id)).join('・')}`);
  if (f.payment_method_ids.length) parts.push(`支払方法: ${f.payment_method_ids.map((id) => store.paymentMethodName(id)).join('・')}`);
  if (f.tax_codes.length) parts.push(`税区分: ${f.tax_codes.join('・')}`);
  if (f.settlement_types.length) parts.push(`支払種別: ${f.settlement_types.map((s) => labelOf(SETTLEMENT_TYPE, s)).join('・')}`);
  return parts;
}

/**
 * 雛形の行ルールを完全形にする。
 * @param {object} r 省略形
 */
function completeRule(r) {
  const src = r.account_source ?? 'CATEGORY';
  return {
    side: r.side ?? 'DR',
    account_source: src,
    account_code: r.account_code ?? null,
    amount_source: r.amount_source ?? 'GROSS',
    group_by: r.group_by ?? 'REPORT',
    filter: filterState(r.filter),
    department_source: r.department_source ?? 'APPLICANT',
    department_id: intOrNull(r.department_id),
    tax_code_source: r.tax_code_source ?? ((src === 'CATEGORY' || src === 'TAX') ? 'LINE' : 'NONE'),
    tax_code: r.tax_code ?? null,
    partner_source: r.partner_source ?? (src === 'PAYMENT_METHOD' ? 'APPLICANT' : 'NONE'),
    description_template: r.description_template ?? '{category_name}',
  };
}

/**
 * API 応答 → 画面状態。
 * @param {object|null} row
 * @param {{ copy?: boolean }} [opts]
 */
function stateFromRow(row, { copy = false } = {}) {
  const lines = Array.isArray(row && row.lines_json) ? row.lines_json : [];
  return {
    id: row && !copy ? row.id : null,
    code: row ? (copy ? `${row.code}_COPY` : row.code) : '',
    name: row ? (copy ? `${row.name}（複製）` : row.name) : '',
    event: (row && row.event) || 'APPROVAL',
    tax_mode: (row && row.tax_mode) || 'EXCLUSIVE',
    entry_date_source: (row && row.entry_date_source) || 'APPROVED_AT',
    description_template: row ? (row.description_template ?? '') : '経費精算 {report_no} {applicant_name}',
    is_default: row && !copy ? Number(row.is_default) === 1 : false,
    is_active: row ? Number(row.is_active) === 1 : true,
    entry_count: row && !copy ? Number(row.entry_count ?? 0) : 0,
    updated_at: row && !copy ? row.updated_at : null,
    lines: lines.map((l) => completeRule(l)),
    copiedFrom: copy && row ? row.code : null,
  };
}

/**
 * 画面状態 → 送信ボディ（validateTemplate / POST / PUT / preview の template に共通）。
 * @param {object} state
 */
function payloadOf(state) {
  return {
    code: String(state.code ?? '').trim(),
    name: String(state.name ?? '').trim(),
    event: state.event,
    tax_mode: state.tax_mode,
    entry_date_source: state.entry_date_source,
    description_template: String(state.description_template ?? ''),
    is_default: state.is_default ? 1 : 0,
    is_active: state.is_active ? 1 : 0,
    lines_json: state.lines.map((l, i) => ({
      seq: i + 1,
      side: l.side,
      account_source: l.account_source,
      account_code: l.account_source === 'FIXED' ? (l.account_code || null) : null,
      amount_source: l.amount_source,
      group_by: l.group_by,
      filter: filterPayload(l.filter),
      department_source: l.department_source,
      department_id: l.department_source === 'FIXED' ? (l.department_id ?? null) : null,
      tax_code_source: l.tax_code_source,
      tax_code: l.tax_code_source === 'FIXED' ? (l.tax_code || null) : null,
      partner_source: l.partner_source,
      description_template: String(l.description_template ?? ''),
    })),
  };
}

/**
 * 行ルールの要約（一覧用）。
 * @param {object[]} lines
 */
function rulesSummary(lines) {
  return (Array.isArray(lines) ? lines : []).map((l) => `${labelOf(SIDE, l.side)} ${labelOf(ACCOUNT_SOURCE_SHORT, l.account_source)}${l.account_source === 'FIXED' && l.account_code ? `(${l.account_code})` : ''}/${labelOf(AMOUNT_SOURCE, l.amount_source)}`).join('、');
}

/**
 * 409 IN_USE をモーダルで表示する。
 * @param {import('../core/api.js').ApiError} e
 */
function showInUse(e) {
  e.handled = true;
  modal({
    title: '使用中のため削除できません', size: 'md',
    body: el('div', { class: 'stack' }, el('div', { class: 'modal-message' }, e.message), el('div', { class: 'text-strong' }, '参照している定義'), inUseBlock(e.details),
      el('div', { class: 'hint' }, '生成済みの仕訳が参照しているテンプレートは削除できません。使用を止める場合は無効化してください。')),
    actions: [{ label: '閉じる' }],
  });
}

/**
 * 仕訳行テーブル（プレビュー結果・エラー時の生成行）。
 * @param {object[]} lines B2 の lines
 */
function journalLinesTable(lines) {
  return table({
    compact: true,
    columns: [
      { label: '行', num: true, render: (l, i) => String(l.seq ?? i + 1) },
      { label: 'ルール', num: true, title: '採用した行ルールの seq', render: (l) => (l.rule_seq !== undefined && l.rule_seq !== null ? String(l.rule_seq) : '') },
      { label: '貸借', render: (l) => el('span', { class: l.side === 'DR' ? 'text-strong' : 'text-2' }, labelOf(SIDE, l.side)) },
      { label: '科目', render: (l) => `${l.account_code ?? ''} ${l.account_name ?? ''}`.trim() || dash() },
      { label: '部門', render: (l) => l.department_name || dash() },
      { label: '相手先', render: (l) => l.partner_name || dash() },
      { label: '税区分', render: (l) => (l.tax_code ? `${l.tax_code}${l.tax_rate !== null && l.tax_rate !== undefined ? `（${fmtPercent(l.tax_rate)}）` : ''}` : dash()) },
      { label: '税計算', render: (l) => labelOf(TAX_CALC_KIND, l.tax_calc_kind) || dash() },
      { label: '税額', num: true, render: (l) => fmtMoney(l.tax_amount ?? 0) },
      { label: '借方', num: true, render: (l) => (l.side === 'DR' ? el('span', { class: 'text-strong' }, fmtMoney(l.amount)) : '') },
      { label: '貸方', num: true, render: (l) => (l.side === 'CR' ? el('span', { class: 'text-strong' }, fmtMoney(l.amount)) : '') },
      { label: '摘要', className: 'wrap', render: (l) => l.description || dash() },
      { label: '元明細', title: '集約した明細の seq', render: (l) => (Array.isArray(l.source_line_seqs) && l.source_line_seqs.length ? l.source_line_seqs.join(',') : (Array.isArray(l.source_line_ids) ? `#${l.source_line_ids.join(',#')}` : '')) },
    ],
    rows: Array.isArray(lines) ? lines : [],
    empty: '仕訳行はありません',
  });
}

/**
 * 借方合計 / 貸方合計 / 差額。
 * @param {{ debit?: number, credit?: number, difference?: number, total_debit?: number, total_credit?: number }} t
 */
function totalsBlock(t) {
  const d = Number((t && (t.debit ?? t.total_debit)) ?? 0) || 0;
  const c = Number((t && (t.credit ?? t.total_credit)) ?? 0) || 0;
  const diff = t && t.difference !== undefined && t.difference !== null ? Number(t.difference) : d - c;
  const item = (label, v, cls) => el('div', { class: 'totals-item' }, el('span', { class: 'totals-label' }, label), el('span', { class: ['totals-value', cls] }, v));
  return el('div', { class: 'totals', dataset: { balanced: diff === 0 ? '1' : '0' } },
    item('借方合計', fmtMoney(d)), item('貸方合計', fmtMoney(c)),
    item('差額（借方 − 貸方）', diff === 0 ? '0（一致）' : `${fmtMoney(diff)}（不一致）`, diff === 0 ? 'is-balanced' : 'is-unbalanced'));
}

/**
 * 仕訳エンジン由来の 422（JOURNAL_UNBALANCED / NO_TARGET_LINES / TAX_ACCOUNT_MISSING）の詳細表示。
 * @param {import('../core/api.js').ApiError} err
 */
function engineErrorBlock(err) {
  const d = err && err.details && typeof err.details === 'object' && !Array.isArray(err.details) ? err.details : {};
  const title = err.code === 'JOURNAL_UNBALANCED' ? '貸借が一致しません' : err.code === 'NO_TARGET_LINES' ? '対象となる明細がありません' : err.code === 'TAX_ACCOUNT_MISSING' ? '仮払消費税科目が未設定です' : '仕訳を生成できません';
  const parts = [banner({ kind: 'error', title, body: el('div', err.message || '') })];
  if (Array.isArray(d.hints) && d.hints.length) parts.push(el('div', el('div', { class: 'field-label' }, 'ヒント'), el('ul', { class: 'help-list' }, d.hints.map((h) => el('li', String(h))))));
  const unc = d.uncovered_lines && typeof d.uncovered_lines === 'object' ? d.uncovered_lines : null;
  if (unc && ((Array.isArray(unc.DR) && unc.DR.length) || (Array.isArray(unc.CR) && unc.CR.length))) {
    const fmt = (a) => (Array.isArray(a) && a.length ? a.join(', ') : 'なし');
    parts.push(el('div', { class: 'text-sm' }, `採用された行ルールが 0 件だった明細 seq — 借方側: ${fmt(unc.DR)} / 貸方側: ${fmt(unc.CR)}。フィルタや金額の組合せ（GROSS = NET + TAX）を見直してください`));
  }
  if (d.rule_seq !== undefined || d.tax_code !== undefined) {
    parts.push(el('div', { class: 'text-sm' }, `行ルール ${d.rule_seq ?? '—'} / 税区分 ${d.tax_code ?? '—'}${Array.isArray(d.line_seqs) && d.line_seqs.length ? `、対象明細 seq: ${d.line_seqs.join(', ')}` : ''}。管理 > 税区分 で仮払消費税科目を設定してください`));
  }
  if (Array.isArray(d.breakdown) && d.breakdown.length) {
    parts.push(el('div', el('div', { class: 'field-label' }, '科目 × 税区分別の差額内訳'), table({
      compact: true,
      columns: [
        { label: '科目', render: (b) => `${b.account_code ?? ''} ${b.account_name ?? ''}`.trim() },
        { label: '税区分', render: (b) => b.tax_code || dash() },
        { label: '借方', num: true, render: (b) => fmtMoney(b.debit ?? 0) },
        { label: '貸方', num: true, render: (b) => fmtMoney(b.credit ?? 0) },
        { label: '差額', num: true, render: (b) => el('span', { class: Number(b.difference) === 0 ? '' : 'text-danger' }, fmtMoney(b.difference ?? 0)) },
      ],
      rows: d.breakdown,
    })));
  }
  if (Array.isArray(d.lines) && d.lines.length) parts.push(el('div', el('div', { class: 'field-label' }, '生成された行（保存されていません）'), journalLinesTable(d.lines)));
  if (d.total_debit !== undefined || d.total_credit !== undefined) parts.push(totalsBlock({ debit: d.total_debit, credit: d.total_credit, difference: d.difference }));
  return el('div', { class: 'stack' }, parts);
}

/** 7.2 の複合仕訳例（J_STD で再現できることの説明） */
function exampleDetails() {
  const rows = [
    ['1', '借方', '6110 旅費交通費', '9,091', 'T10 別記', '行ルール 1: 経費区分の科目 / 税抜 / 経費区分で集約'],
    ['2', '借方', '6140 会議費', '4,546', 'T10 別記', '行ルール 1（同上。経費区分ごとに 1 行）'],
    ['3', '借方', '1310 仮払消費税', '1,363', 'T10 対象外', '行ルール 2: 仮払消費税科目 / 消費税額 / 税区分で集約（909 + 454）'],
    ['4', '貸方', '2110 未払金', '15,000', '対象外・相手先: 申請者', '行ルール 3: 支払方法の貸方科目 / 税込 / 支払方法で集約'],
  ];
  const body = el('div', { class: 'stack-sm mt-2' },
    el('div', { class: 'text-sm' }, '明細: 旅費交通費 10,000 円（T10）+ 会議費 5,000 円（T10）、いずれも立替払い。税額は明細ごとに切り捨て（909 / 454）。'),
    table({
      compact: true,
      columns: [
        { label: '行', num: true, render: (r) => r[0] }, { label: '貸借', render: (r) => r[1] }, { label: '科目', render: (r) => r[2] },
        { label: '金額', num: true, render: (r) => r[3] }, { label: '税', render: (r) => r[4] }, { label: '由来', className: 'wrap', render: (r) => r[5] },
      ],
      rows,
    }),
    el('div', { class: 'text-sm' }, 'ΣNET 13,637 + ΣTAX 1,363 = ΣGROSS 15,000。税額は明細値の合算のみで求め、集約後に再計算しない（15,000 × 100 ÷ 110 = 13,636 のような計算は行わない）ため、集約単位に関わらず貸借は一致します。'),
    el('div', { class: 'text-sm' }, '右の「プレビュー」で承認済みの申請（例: 展示会出張）を選ぶと、この 4 行が生成されることを確認できます。'));
  return el('details', { class: 'stepper-prev' }, el('summary', '複合仕訳の例（標準テンプレート J_STD で SPEC 7.2 の例を再現）'), body);
}

/* ============================================================
   一覧
   ============================================================ */

/**
 * 一覧画面。
 * @param {HTMLElement} container
 * @param {{ query: object, app: object }} ctx
 */
async function renderList(container, { query, app }) {
  const { api } = app;
  if (query.id) { app.navigate(`#${HASH}/${encodeURIComponent(query.id)}`, { replace: true }); return; }

  container.appendChild(pageHeader('仕訳テンプレート設計', {
    subtitle: '行ルールの組合せで承認時仕訳・支払時仕訳（複合仕訳を含む）を自由に定義します',
    actions: [link('新規作成', `#${HASH}/new`, { className: 'btn btn-primary' })],
  }));
  container.appendChild(banner({
    kind: 'info', title: 'テンプレートの使われ方',
    body: el('ul', { class: 'help-list' },
      el('li', '経理の「仕訳作成」では、申請の状態に応じたイベント（承認済 → 承認仕訳 / 仕訳済・要支払 → 支払仕訳）の有効なテンプレートから選びます。既定（イベントごとに 1 件）が初期選択されます。'),
      el('li', '各行ルールは「対象明細をフィルタ → 集約 → 科目・金額・部門・税区分・相手先を決定」の順に評価され、金額 0 の行は出力されません。借方合計 = 貸方合計 でなければ生成できません。'),
      el('li', '編集画面の「プレビュー」で、承認済みの申請に対して保存前の定義を試せます。')),
  }));
  const eventFilter = field.select({ name: 'event', label: 'イベント', small: true, size: 'sm', placeholder: 'すべて', options: dictOptions(JOURNAL_EVENT), value: query.event ?? '' });
  container.appendChild(card({ body: listFilterBar({ app, hashPath: HASH, query, fields: [eventFilter, activeFilter(query), qFilter(query)] }) }).el);

  const body = el('div', { class: 'stack-sm' }, loading());
  container.appendChild(body);
  await ensureMasters(app);

  const load = async () => {
    const r = await api.get(API, { limit: LIST_LIMIT, event: query.event, is_active: query.is_active, q: query.q });
    return Array.isArray(r && r.items) ? r.items : [];
  };
  let wrap = null;
  const reload = async () => { const items = await load(); if (wrap) wrap.update(items); return items; };

  const toggleActive = async (r) => {
    const next = Number(r.is_active) === 1 ? 0 : 1;
    if (next === 0 && !(await confirm(`テンプレート「${r.code} ${r.name}」を無効化します。以後の仕訳作成では選べなくなります（生成済みの仕訳には影響しません）。よろしいですか？`, { okLabel: '無効化', danger: true }))) return;
    try {
      const res = await api.put(`${API}/${r.id}`, { is_active: next });
      toast(next === 0 ? '無効化しました' : '有効化しました', 'success');
      showWarnings(res.warnings);
      await reload();
    } catch (e) {
      if (e.isValidation) { e.handled = true; toast(`${e.message}\n定義に誤りがあるため有効化できません。編集画面で修正してください`, 'error'); return; }
      handleApiError(e);
    }
  };

  const items = await load();
  wrap = table({
    columns: [
      {
        key: 'code', label: 'コード / 名称', className: 'wrap',
        render: (r) => el('div', el('div', { class: 'mono text-sm' }, r.code), el('div', { class: 'text-strong' }, r.name)),
      },
      { key: 'event', label: 'イベント', render: (r) => badgeText(labelOf(JOURNAL_EVENT, r.event), r.event === 'PAYMENT' ? 'info' : 'ok') },
      { key: 'tax_mode', label: '税処理', render: (r) => labelOf(TAX_MODE, r.tax_mode) },
      { key: 'entry_date_source', label: '計上日基準', render: (r) => labelOf(ENTRY_DATE_SOURCE, r.entry_date_source) },
      {
        key: 'lines_json', label: '行ルール', num: true, title: '行数（借方 / 貸方）。マウスを載せると内訳',
        render: (r) => {
          const lines = Array.isArray(r.lines_json) ? r.lines_json : [];
          const dr = lines.filter((l) => l.side === 'DR').length;
          return el('span', { title: rulesSummary(lines) }, `${fmtMoney(lines.length)} 行`, el('span', { class: 'muted text-sm' }, `（借 ${dr} / 貸 ${lines.length - dr}）`));
        },
      },
      {
        key: 'is_active', label: '状態', title: '既定 / 有効',
        render: (r) => el('div', { class: 'row' }, activeBadge(r.is_active), Number(r.is_default) === 1 ? defaultBadge(1) : null),
      },
      { key: 'entry_count', label: '仕訳数', num: true, title: 'このテンプレートで生成した仕訳伝票数', render: (r) => fmtMoney(r.entry_count ?? 0) },
      { key: 'updated_at', label: '更新日時', render: (r) => el('span', { class: 'text-sm' }, fmtDateTime(r.updated_at)) },
      {
        label: '', className: 'cell-actions',
        render: (r) => el('div', { class: 'btn-group' },
          link('編集', `#${HASH}/${r.id}`, { className: 'btn btn-sm btn-secondary' }),
          link('複製', buildHash(`${HASH}/new`, { copy: r.id }), { className: 'btn btn-sm btn-secondary' }),
          button(Number(r.is_active) === 1 ? '無効化' : '有効化', { size: 'sm', kind: Number(r.is_active) === 1 ? 'danger-outline' : 'secondary', onClick: () => toggleActive(r) })),
      },
    ],
    rows: items,
    empty: '仕訳テンプレートはありません',
    rowClass: (r) => (Number(r.is_active) === 1 ? null : 'row-muted'),
    onRowClick: (r) => app.navigate(`#${HASH}/${r.id}`),
  });
  replace(body, wrap, el('div', { class: 'hint' }, `${fmtMoney(items.length)} 件。行をクリックすると編集画面を開きます。`));
}

/* ============================================================
   編集
   ============================================================ */

/**
 * 編集画面（新規 / 複製 / 既存）。
 * @param {HTMLElement} container
 * @param {{ params: object, query: object, app: object }} ctx
 */
async function renderEdit(container, { params, query, app }) {
  const { api, store } = app;
  const editId = params.id ? Number(params.id) : null;
  const copyId = !editId && query.copy ? Number(query.copy) : null;
  if ((params.id && !Number.isInteger(editId)) || (query.copy && !Number.isInteger(copyId))) {
    container.appendChild(banner({ kind: 'error', title: 'ID が不正です', actions: [link('一覧へ戻る', `#${HASH}`, { className: 'btn btn-secondary' })] }));
    return;
  }

  container.appendChild(loading());
  await ensureMasters(app);
  const source = editId || copyId ? await api.get(`${API}/${editId ?? copyId}`) : null;
  const state = stateFromRow(source, { copy: !!copyId });
  clear(container);

  /* ---- options ---- */
  const accountOptions = store.accountOptions();
  const deptOptions = store.departmentOptions();
  const taxOptions = store.taxCodeOptions().map((o) => ({ value: o.value, label: `${o.value} ${o.label}` }));
  const categoryOptions = store.categoryOptions();
  const paymentOptions = store.paymentMethodOptions();
  const settlementOptions = dictOptions(SETTLEMENT_TYPE);
  const hasAccount = (code) => (store.getMasters().accounts || []).some((a) => String(a.code) === String(code));

  /* ---- 右ペイン: 定義チェック / JSON ---- */
  const check = checkPanel({ title: '定義チェック' });
  const json = jsonPane({
    get: () => payloadOf(state),
    rows: 22,
    help: 'lines_json を含む定義全体です。他環境へコピーしたり、貼り付けて「フォームへ反映」で取り込めます（保存は「保存」ボタン）。',
    apply: (obj) => {
      let lines = obj.lines_json ?? obj.lines;
      if (typeof lines === 'string') { try { lines = JSON.parse(lines); } catch { return 'lines_json の JSON 構文が不正です'; } }
      if (!Array.isArray(lines)) return 'lines_json は配列で指定してください';
      if (lines.some((l) => !l || typeof l !== 'object' || Array.isArray(l))) return 'lines_json の要素はオブジェクトで指定してください';
      const next = stateFromRow({
        id: state.id, code: obj.code ?? state.code, name: obj.name ?? state.name, event: obj.event ?? state.event, tax_mode: obj.tax_mode ?? state.tax_mode,
        entry_date_source: obj.entry_date_source ?? state.entry_date_source, description_template: obj.description_template ?? state.description_template,
        is_default: obj.is_default ?? (state.is_default ? 1 : 0), is_active: obj.is_active ?? (state.is_active ? 1 : 0),
        lines_json: lines, entry_count: state.entry_count, updated_at: state.updated_at,
      });
      next.id = state.id;
      Object.assign(state, next);
      rebuildLeft();
      runCheck();
      return undefined;
    },
  });

  /** 右ペイン（プレビュー）へヘッダ変更を伝える（計上日入力の活性切替） */
  const hooks = { onHeaderChange: () => {} };
  const runCheck = () => {
    const v = validateTemplate(payloadOf(state), mastersForValidate(app));
    check.update(v);
    json.refresh();
    hooks.onHeaderChange();
    return v;
  };
  const changed = debounce(runCheck, 250);

  /* ---- 左ペイン ---- */
  const left = el('div', { class: 'stack' });
  const fields = { header: {}, lines: [], linesErr: null };
  /** プレビュー結果（全幅カード。buildPreviewCard で作り、2 カラムの下に置く） */
  let previewDetail = null;

  function rebuildLeft() {
    fields.header = {};
    fields.lines = [];
    clear(left);
    left.appendChild(buildHeaderCard());
    left.appendChild(buildLinesCard());
  }

  function buildHeaderCard() {
    const h = fields.header;
    h.code = field.text({ name: 'code', label: 'コード', required: true, maxlength: 50, mono: true, value: state.code, help: '英数字・_・-（50 文字以内）。一意', onInput: (v) => { state.code = v; changed(); } });
    h.name = field.text({ name: 'name', label: '名称', required: true, maxlength: 100, value: state.name, help: '例: 標準（税抜経理）', onInput: (v) => { state.name = v; changed(); } });
    h.event = field.select({
      name: 'event', label: 'イベント', required: true, placeholder: false, options: dictOptions(JOURNAL_EVENT), value: state.event,
      help: '承認仕訳 = 承認時の費用計上 / 支払仕訳 = 立替払い分の未払金消込（計上日は本日固定）',
      onChange: (v) => {
        state.event = v;
        if (v === 'PAYMENT') { state.entry_date_source = 'TODAY'; h.entry_date_source.value = 'TODAY'; }
        h.entry_date_source.setDisabled(v === 'PAYMENT');
        changed();
      },
    });
    h.tax_mode = field.select({ name: 'tax_mode', label: '税処理', required: true, placeholder: false, options: dictOptions(TAX_MODE), value: state.tax_mode, help: '税抜経理 = 費用は税抜（NET）+ 仮払消費税（TAX）/ 税込経理 = 税込（GROSS）のみ（NET・TAX は使えません）', onChange: (v) => { state.tax_mode = v; changed(); } });
    h.entry_date_source = field.select({ name: 'entry_date_source', label: '計上日基準', required: true, placeholder: false, options: dictOptions(ENTRY_DATE_SOURCE), value: state.entry_date_source, disabled: state.event === 'PAYMENT', help: '「本日」のときだけ仕訳作成時に計上日を指定できます。支払仕訳は本日固定', onChange: (v) => { state.entry_date_source = v; changed(); } });
    h.description_template = field.text({ name: 'description_template', label: '伝票摘要テンプレート', maxlength: 200, value: state.description_template, help: '下のプレースホルダをクリックすると挿入します', onInput: (v) => { state.description_template = v; changed(); } });
    const insert = (tok) => {
      const inp = h.description_template.input;
      const s = inp.selectionStart ?? inp.value.length;
      const e = inp.selectionEnd ?? s;
      inp.value = inp.value.slice(0, s) + tok + inp.value.slice(e);
      state.description_template = inp.value;
      inp.focus();
      try { inp.setSelectionRange(s + tok.length, s + tok.length); } catch (err) { /* 非対応でも続行 */ }
      changed();
    };
    const chips = el('div', { class: 'row' }, ENTRY_PLACEHOLDERS.map((k) => button(`{${k}}`, { size: 'xs', kind: 'secondary', title: PLACEHOLDER_HELP[k], onClick: () => insert(`{${k}}`) })));
    h.is_default = field.checkbox({ name: 'is_default', label: '既定テンプレート（同じイベントの有効テンプレートで 1 件。仕訳作成時に初期選択）', checked: state.is_default, onChange: (v) => { state.is_default = v; changed(); } });
    h.is_active = field.checkbox({ name: 'is_active', label: '有効（オフにすると仕訳作成で選べません）', checked: state.is_active, onChange: (v) => { state.is_active = v; changed(); } });
    const info = state.id
      ? kv([['ID', String(state.id)], ['このテンプレートで生成した仕訳', `${fmtMoney(state.entry_count)} 件`], ['更新日時', fmtDateTime(state.updated_at)]])
      : (state.copiedFrom ? el('div', { class: 'hint' }, `テンプレート「${state.copiedFrom}」を複製しています。コードを変更して保存してください（既定フラグは複製されません）。`) : null);
    return card({
      title: 'ヘッダ',
      body: el('div', { class: 'form' },
        el('div', { class: 'form-row form-row-2' }, h.code.el, h.name.el),
        el('div', { class: 'form-row form-row-3' }, h.event.el, h.tax_mode.el, h.entry_date_source.el),
        h.description_template.el, chips,
        el('div', { class: 'row' }, h.is_default.el, h.is_active.el),
        info && el('div', { class: 'mt-2' }, info)),
    }).el;
  }

  const linesTbody = el('tbody');

  /** フィルタ編集モーダル */
  function openFilterModal(l, i) {
    const f = filterState(l.filter);
    const pick = {
      category_ids: chipPicker({ name: 'f_category_ids', label: '経費区分', options: categoryOptions, values: f.category_ids }),
      payment_method_ids: chipPicker({ name: 'f_payment_method_ids', label: '支払方法', options: paymentOptions, values: f.payment_method_ids }),
      tax_codes: chipPicker({ name: 'f_tax_codes', label: '税区分', options: taxOptions, values: f.tax_codes }),
      settlement_types: chipPicker({ name: 'f_settlement_types', label: '支払種別（支払方法の settlement_type）', options: settlementOptions, values: f.settlement_types, help: '例: 支払仕訳では「立替払い」だけを対象にする' }),
    };
    modal({
      title: `行 ${i + 1} のフィルタ（対象明細の絞り込み）`, size: 'md',
      body: el('div', { class: 'stack' },
        el('div', { class: 'hint' }, '指定した項目はすべて満たす明細だけが対象になります（AND）。同じ項目内の複数値は OR。空 = 全明細。'),
        pick.category_ids.el, pick.payment_method_ids.el, pick.tax_codes.el, pick.settlement_types.el),
      actions: [
        { label: 'クリア', kind: 'danger-outline', onClick: ({ close }) => { l.filter = filterState(null); close(true); renderLines(); changed(); } },
        { label: 'キャンセル' },
        { label: '適用', kind: 'primary', onClick: ({ close }) => { l.filter = { category_ids: pick.category_ids.value, payment_method_ids: pick.payment_method_ids.value, tax_codes: pick.tax_codes.value, settlement_types: pick.settlement_types.value }; close(true); renderLines(); changed(); } },
      ],
    });
  }

  /** 行ルール表を state から描き直す（seq は配列順 = 1 から自動採番） */
  function renderLines() {
    fields.lines = [];
    clear(linesTbody);
    if (state.lines.length === 0) {
      linesTbody.appendChild(el('tr', { class: 'table-empty' }, el('td', { colSpan: 6 }, '行ルールがありません。下の「行を追加」または「雛形を読み込む」で追加してください（借方・貸方 各 1 行以上）')));
      return;
    }
    const move = (from, to) => {
      if (to < 0 || to >= state.lines.length) return;
      const [x] = state.lines.splice(from, 1);
      state.lines.splice(to, 0, x);
      renderLines();
      changed();
    };
    state.lines.forEach((l, i) => {
      const f = {};
      fields.lines.push(f);
      f.side = field.select({ name: `side_${i}`, small: true, size: 'xs', placeholder: false, options: dictOptions(SIDE), value: l.side, onChange: (v) => { l.side = v; changed(); } });
      f.account_source = field.select({
        name: `account_source_${i}`, small: true, size: 'sm', placeholder: false, options: dictOptions(ACCOUNT_SOURCE_SHORT), value: l.account_source,
        onChange: (v) => {
          l.account_source = v;
          // 既定値（SPEC 7.1）を種別に合わせて更新
          l.tax_code_source = (v === 'CATEGORY' || v === 'TAX') ? 'LINE' : 'NONE';
          l.partner_source = v === 'PAYMENT_METHOD' ? 'APPLICANT' : 'NONE';
          if (v === 'TAX') l.amount_source = 'TAX';
          changed();
          renderLines();
        },
      });
      // 固定科目の select は幅を取るので下段（詳細行）に置く
      f.account_code = l.account_source === 'FIXED'
        ? field.select({ name: `account_code_${i}`, inline: true, label: '科目', small: true, size: 'md', placeholder: '科目を選択', options: accountOptions, value: l.account_code, onChange: (v) => { l.account_code = v; changed(); } })
        : null;
      f.amount_source = field.select({ name: `amount_source_${i}`, small: true, size: 'xs', placeholder: false, options: dictOptions(AMOUNT_SOURCE), value: l.amount_source, onChange: (v) => { l.amount_source = v; changed(); } });
      f.group_by = field.select({ name: `group_by_${i}`, small: true, size: 'sm', placeholder: false, options: dictOptions(GROUP_BY), value: l.group_by, onChange: (v) => { l.group_by = v; if (v === 'DEPARTMENT') l.department_source = 'LINE'; changed(); renderLines(); } });
      f.department_source = field.select({ name: `department_source_${i}`, inline: true, label: '部門', small: true, size: 'sm', placeholder: false, options: dictOptions(DEPARTMENT_SOURCE), value: l.department_source, onChange: (v) => { l.department_source = v; changed(); renderLines(); } });
      f.department_id = l.department_source === 'FIXED'
        ? field.select({ name: `department_id_${i}`, small: true, size: 'sm', number: true, placeholder: '部門を選択', options: deptOptions, value: l.department_id, onChange: (v) => { l.department_id = v; changed(); } })
        : null;
      f.tax_code_source = field.select({ name: `tax_code_source_${i}`, inline: true, label: '税区分', small: true, size: 'sm', placeholder: false, options: dictOptions(TAX_CODE_SOURCE), value: l.tax_code_source, onChange: (v) => { l.tax_code_source = v; changed(); renderLines(); } });
      f.tax_code = l.tax_code_source === 'FIXED'
        ? field.select({ name: `tax_code_${i}`, small: true, size: 'sm', placeholder: '税区分を選択', options: taxOptions, value: l.tax_code, onChange: (v) => { l.tax_code = v; changed(); } })
        : null;
      f.partner_source = field.select({ name: `partner_source_${i}`, inline: true, label: '相手先', small: true, size: 'sm', placeholder: false, options: dictOptions(PARTNER_SOURCE), value: l.partner_source, onChange: (v) => { l.partner_source = v; changed(); } });
      f.description_template = field.text({ name: `description_template_${i}`, inline: true, label: '行摘要', small: true, size: 'md', maxlength: 200, value: l.description_template, placeholder: '{category_name}', onInput: (v) => { l.description_template = v; changed(); } });
      const fsum = filterSummary(l.filter, store);
      const filterBtn = button(fsum.length ? `フィルタ: ${fsum.join(' / ')}` : 'フィルタなし（全明細）', { size: 'sm', kind: fsum.length ? 'primary' : 'secondary', title: RULE_HELP.filter, onClick: () => openFilterModal(l, i) });
      for (const [k, fld] of Object.entries(f)) if (fld && fld.input && RULE_HELP[k]) fld.input.title = RULE_HELP[k];

      // エラー表示: 欄は赤枠、メッセージは行の全幅の欄にまとめる（セルが nowrap のため）
      const sink = rowErrorSink();
      f._rowErr = sink;
      f._row = sink.el;
      const labels = {
        side: '貸借', account_source: '科目決定', account_code: '科目', amount_source: '金額', group_by: '集約', department_source: '部門',
        department_id: '部門（固定）', tax_code_source: '税区分', tax_code: '税区分（固定）', partner_source: '相手先', description_template: '行摘要',
      };
      f._marks = {};
      for (const [k, label] of Object.entries(labels)) {
        f._marks[k] = f[k] ? sink.field(f[k], label) : { hasError: false, setError(m) { sink.setError(`${label}: ${m}`); }, clearError() {}, focus() {} };
      }
      f._marks.filter = sink.field({ el: filterBtn, input: filterBtn }, 'フィルタ');
      f._marks.seq = sink;

      linesTbody.appendChild(el('tr', { dataset: { rule: i + 1 } },
        el('td', { class: 'num text-strong' }, String(i + 1)),
        el('td', f.side.el),
        el('td', f.account_source.el),
        el('td', f.amount_source.el),
        el('td', f.group_by.el),
        el('td', { class: 'cell-actions' }, rowOps({
          index: i, count: state.lines.length,
          onUp: () => move(i, i - 1), onDown: () => move(i, i + 1),
          onRemove: () => { state.lines.splice(i, 1); renderLines(); changed(); },
        }))));
      linesTbody.appendChild(el('tr', { class: 'row-muted', dataset: { ruleDetail: i + 1 } },
        el('td'),
        el('td', { colSpan: 5 },
          el('div', { class: 'row' },
            f.account_code && f.account_code.el,
            f.department_source.el, f.department_id && f.department_id.el,
            f.tax_code_source.el, f.tax_code && f.tax_code.el,
            f.partner_source.el, f.description_template.el, filterBtn),
          f._row)));
    });
  }

  /** 雛形（全体）を読み込む */
  async function loadTemplatePreset(key) {
    const p = TEMPLATE_PRESETS.find((x) => x.key === key);
    if (!p) return;
    if (state.lines.length && !(await confirm(`現在の行ルール ${state.lines.length} 行を雛形「${p.label}」で置き換えます。よろしいですか？`, { okLabel: '置き換える' }))) return;
    Object.assign(state, p.header);
    state.lines = p.rules.map((r) => {
      const key2 = typeof r === 'string' ? r : r.key;
      const base = RULE_PRESETS.find((x) => x.key === key2).rule;
      const merged = { ...base, ...(typeof r === 'string' ? {} : r.over) };
      if (merged.account_source === 'FIXED' && merged.account_code && !hasAccount(merged.account_code)) merged.account_code = null;
      return completeRule(merged);
    });
    rebuildLeft();
    runCheck();
    toast(`雛形「${p.key}」を読み込みました。名称・コードを付けて保存してください`, 'info');
  }

  function buildLinesCard() {
    fields.linesErr = el('div', { class: 'field-error' });
    const thead = el('thead', el('tr',
      el('th', { class: 'num', title: '出力順（並び替えで自動採番）' }, '#'),
      el('th', { title: RULE_HELP.side }, '貸借'),
      el('th', { title: RULE_HELP.account_source }, '科目決定'),
      el('th', { title: RULE_HELP.amount_source }, '金額'),
      el('th', { title: RULE_HELP.group_by }, '集約'),
      el('th', { class: 'cell-actions' }, '操作')));
    const tbl = el('div', { class: 'table-wrap' }, el('table', { class: 'table table-compact' }, thead, linesTbody));
    renderLines();

    const presetSelect = el('select', { class: 'select select-sm input-sm input-w-lg', 'aria-label': '雛形の行を追加' },
      el('option', { value: '' }, '雛形の行を追加…'),
      RULE_PRESETS.map((p) => el('option', { value: p.key }, p.label)));
    presetSelect.addEventListener('change', () => {
      const p = RULE_PRESETS.find((x) => x.key === presetSelect.value);
      presetSelect.value = '';
      if (!p) return;
      state.lines.push(completeRule(p.rule));
      renderLines();
      changed();
    });
    const tplSelect = el('select', { class: 'select select-sm input-sm input-w-lg', 'aria-label': 'テンプレート全体の雛形を読み込む' },
      el('option', { value: '' }, 'テンプレート全体を雛形から…'),
      TEMPLATE_PRESETS.map((p) => el('option', { value: p.key }, `${p.key}: ${p.label}`)));
    tplSelect.addEventListener('change', () => { const k = tplSelect.value; tplSelect.value = ''; if (k) loadTemplatePreset(k); });
    const addBtn = button('行を追加', { kind: 'secondary', size: 'sm', onClick: () => { state.lines.push(completeRule(RULE_PRESETS.find((p) => p.key === 'blank').rule)); renderLines(); changed(); } });

    return card({
      title: '行ルール（借方・貸方 各 1 行以上）',
      actions: [el('span', { class: 'hint' }, '各行は 2 段で表示（上段: 科目決定・金額・集約、下段: 固定科目・部門・税区分・相手先・摘要・フィルタ）')],
      flush: true,
      body: el('div', { class: 'stack-sm' },
        el('div', { class: 'card-body' }, fields.linesErr),
        tbl,
        el('div', { class: 'card-body stack-sm' },
          el('div', { class: 'row' }, addBtn, presetSelect, tplSelect),
          helpDetails('項目の説明', [
            ['貸借', RULE_HELP.side], ['科目決定', RULE_HELP.account_source], ['科目', RULE_HELP.account_code], ['金額', RULE_HELP.amount_source],
            ['集約', RULE_HELP.group_by], ['フィルタ', RULE_HELP.filter], ['部門', RULE_HELP.department_source], ['税区分', RULE_HELP.tax_code_source],
            ['相手先', RULE_HELP.partner_source], ['行摘要', RULE_HELP.description_template],
            ['行摘要のプレースホルダ', [...LINE_PLACEHOLDERS, ...ENTRY_PLACEHOLDERS].map((k) => `{${k}} = ${PLACEHOLDER_HELP[k]}`).join(' / ')],
          ]),
          exampleDetails())),
    }).el;
  }

  /* ---- エラーの振り分け ---- */

  function resolveField(p) {
    const parts = p.split('.');
    if (parts[0] === 'lines_json') {
      if (parts.length === 1) return { setError: (m) => { fields.linesErr.textContent = m; } };
      const i = Number(parts[1]);
      const f = fields.lines[i];
      if (!f) return null;
      if (parts.length === 2) return f._rowErr;
      return f._marks[parts[2]] || f._rowErr;
    }
    return fields.header[parts[0]] || null;
  }

  function clearErrors() {
    for (const f of Object.values(fields.header)) if (f.clearError) f.clearError();
    if (fields.linesErr) fields.linesErr.textContent = '';
    for (const f of fields.lines) {
      f._rowErr.clearError();
      for (const m of Object.values(f._marks)) if (m && m.clearError) m.clearError();
    }
  }

  function showErrors(errors, warnings = []) {
    clearErrors();
    const rest = assignErrors(errors, resolveField);
    check.update({ errors, warnings }, { extra: rest.length ? [el('div', { class: 'hint' }, '項目に紐付かないエラー:'), errorList(rest)] : [] });
    const first = [...Object.values(fields.header), ...fields.lines.flatMap((f) => Object.values(f._marks))].find((f) => f && f.hasError && f.focus);
    if (first) first.focus();
  }

  /* ---- 保存・無効化・削除 ---- */

  async function save() {
    const payload = payloadOf(state);
    const v = validateTemplate(payload, mastersForValidate(app));
    if (!v.ok) {
      showErrors(v.errors, v.warnings);
      toast('入力内容に誤りがあります。赤字の項目を確認してください', 'error');
      return;
    }
    clearErrors();
    try {
      const res = state.id ? await api.put(`${API}/${state.id}`, payload) : await api.post(API, payload);
      toast('保存しました', 'success');
      showWarnings(res.warnings);
      if (!state.id) { app.navigate(`#${HASH}/${res.id}`, { replace: true }); return; }
      Object.assign(state, stateFromRow(res));
      rebuildLeft();
      json.refresh(true);
      runCheck();
      renderHeader();
    } catch (e) {
      if (e.isValidation) {
        e.handled = true;
        showErrors(errorsFromApi(e.details));
        toast(e.message || '入力内容に誤りがあります', 'error');
        return;
      }
      handleApiError(e);
    }
  }

  async function toggleActive() {
    const next = state.is_active ? 0 : 1;
    if (next === 0 && !(await confirm(`テンプレート「${state.code} ${state.name}」を無効化します。以後の仕訳作成では選べなくなります（生成済みの仕訳には影響しません）。よろしいですか？`, { okLabel: '無効化', danger: true }))) return;
    try {
      const res = await api.put(`${API}/${state.id}`, { is_active: next });
      toast(next === 0 ? '無効化しました' : '有効化しました', 'success');
      showWarnings(res.warnings);
      Object.assign(state, stateFromRow(res));
      rebuildLeft();
      json.refresh(true);
      runCheck();
      renderHeader();
    } catch (e) {
      if (e.isValidation) { e.handled = true; showErrors(errorsFromApi(e.details)); toast(`${e.message}\n定義に誤りがあるため有効化できません。修正して保存してください`, 'error'); return; }
      handleApiError(e);
    }
  }

  async function remove() {
    const msg = state.entry_count > 0
      ? `このテンプレートは ${fmtMoney(state.entry_count)} 件の仕訳が参照しているため削除できません（無効化を使ってください）。それでも削除を試みますか？`
      : `テンプレート「${state.code} ${state.name}」を削除します。よろしいですか？（元に戻せません）`;
    if (!(await confirm(msg, { okLabel: '削除', danger: true }))) return;
    try {
      await api.del(`${API}/${state.id}`);
      toast('削除しました', 'success');
      app.navigate(`#${HASH}`, { replace: true });
    } catch (e) {
      if (e.status === 409 && e.code === 'IN_USE') { showInUse(e); return; }
      handleApiError(e);
    }
  }

  /* ---- プレビュー ---- */

  function buildPreviewCard() {
    const p = {};
    const reportSelect = field.select({ name: 'report_id', label: '申請', number: true, required: true, options: [], placeholder: '読み込み中…', help: '申請の状態に関わらずプレビューできます（保存はしません）' });
    p.report_id = reportSelect;
    const allStatus = field.checkbox({ name: 'all_status', label: '承認済・仕訳済・支払済 以外（下書き・承認中など）も含める', checked: false });
    p.entry_date = field.date({ name: 'entry_date', label: '計上日', help: '計上日基準が「本日」（支払仕訳は常に）のときだけ使われます' });
    // 右ペインには判定の要約、生成行の表（列が多い）は 2 カラムの下の全幅カードに出す
    const result = el('div', { class: 'stack-sm', dataset: { previewResult: '1' } }, el('div', { class: 'hint' }, '未保存の定義（左の内容）で仕訳行を生成します。判定はここに、生成行の一覧はページ下部の「プレビュー結果」に表示します。'));
    const detailBody = el('div', { class: 'stack', dataset: { previewDetail: '1' } });
    previewDetail = card({ title: 'プレビュー結果（生成される仕訳行。保存はされません）', body: detailBody });
    previewDetail.el.hidden = true;
    const showDetail = (...nodes) => {
      replace(detailBody, ...nodes);
      previewDetail.el.hidden = false;
      try { previewDetail.el.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) { /* 非対応でも続行 */ }
    };

    let reportsCache = [];
    const loadReports = async () => {
      reportSelect.setOptions([], false);
      reportSelect.setDisabled(true);
      try {
        const q = { scope: 'all', limit: 200 };
        if (!allStatus.value) q.status = 'APPROVED,JOURNALIZED,PAID';
        const r = await api.get('/reports', q);
        reportsCache = Array.isArray(r && r.items) ? r.items : [];
        const opts = reportsCache.map((x) => ({ value: x.id, label: `${x.report_no ?? '未採番'} ${x.title}（${x.applicant_name ?? ''} / ${fmtMoney(x.total_amount)} 円 / ${labelOf(REPORT_STATUS, x.status)}）` }));
        reportSelect.setOptions(opts, true);
        if (reportSelect.value === null && opts.length) reportSelect.value = opts[0].value;
        reportSelect.input.querySelector('option[value=""]').textContent = opts.length ? '申請を選択' : (allStatus.value ? '申請がありません' : '承認済以降の申請がありません（下のチェックで全状態を対象にできます）');
      } catch (e) {
        e.handled = true;
        reportSelect.setError(`申請一覧を取得できません: ${e.message}`);
      } finally {
        reportSelect.setDisabled(false);
      }
    };
    allStatus.input.addEventListener('change', () => { loadReports(); });

    hooks.onHeaderChange = () => {
      const usable = state.entry_date_source === 'TODAY' || state.event === 'PAYMENT';
      p.entry_date.setDisabled(!usable);
    };
    hooks.onHeaderChange();

    const run = async () => {
      for (const f of Object.values(p)) if (f.clearError) f.clearError();
      if (reportSelect.value === null) { reportSelect.setError('申請を選択してください'); return; }
      const payload = payloadOf(state);
      const body = {
        report_id: reportSelect.value,
        template: { code: payload.code || null, name: payload.name || '(未保存)', event: payload.event, tax_mode: payload.tax_mode, entry_date_source: payload.entry_date_source, description_template: payload.description_template, lines_json: payload.lines_json },
      };
      if (p.entry_date.value && !p.entry_date.input.disabled) body.entry_date = p.entry_date.value;
      replace(result, loading('生成中…'));
      try {
        const res = await api.post('/journals/preview', body);
        const r = renderPreviewResult(res);
        replace(result, r.summary);
        showDetail(r.detail);
      } catch (e) {
        if (e.name === 'ApiError' && e.status === 422) {
          e.handled = true;
          if (e.code === 'VALIDATION') {
            const errs = errorsFromApi(e.details, 'template.');
            const mine = errs.filter((x) => x.path === 'report_id' || x.path === 'entry_date');
            assignErrors(mine, (q) => p[q] || null);
            const defErrs = errs.filter((x) => !mine.includes(x));
            if (defErrs.length) showErrors(defErrs);
            replace(result, banner({ kind: 'error', title: 'テンプレート定義に誤りがあるためプレビューできません', body: errorList(errs) }));
            return;
          }
          // 仕訳エンジンの 422（貸借不一致など）: 要約を右に、詳細（ヒント・内訳・生成行）を下に
          replace(result, banner({ kind: 'error', title: e.code === 'JOURNAL_UNBALANCED' ? '貸借が一致しません' : e.code === 'NO_TARGET_LINES' ? '対象となる明細がありません' : '仕訳を生成できません', body: el('div', { class: 'text-sm' }, `${e.message || ''}　詳細はページ下部の「プレビュー結果」を参照`) }));
          showDetail(engineErrorBlock(e));
          return;
        }
        replace(result, banner({ kind: 'error', title: 'プレビューに失敗しました', body: el('div', e.message || '') }));
        e.handled = true;
      }
    };

    loadReports();
    return card({
      title: 'プレビュー（保存前）',
      body: el('div', { class: 'stack' },
        reportSelect.el, allStatus.el, p.entry_date.el,
        el('div', { class: 'row' }, button('プレビュー', { kind: 'primary', onClick: run }), button('申請一覧を再読込', { size: 'sm', kind: 'ghost', onClick: loadReports })),
        el('div', { class: 'divider' }),
        result),
    }).el;
  }

  /**
   * プレビュー結果の描画。右ペイン用の要約と、下部カード用の詳細（生成行・合計）を返す。
   * @param {object} res POST /journals/preview の応答
   * @returns {{ summary: HTMLElement, detail: HTMLElement }}
   */
  function renderPreviewResult(res) {
    const entry = res.entry || {};
    const rep = res.report || {};
    const balanced = Number(res.totals && res.totals.difference) === 0;
    const info = kv([
      ['申請', `${rep.report_no ?? '未採番'} ${rep.title ?? ''}（${rep.applicant_name ?? ''} / ${labelOf(REPORT_STATUS, rep.status)}）`],
      ['計上日', `${fmtDate(entry.entry_date)}（${labelOf(ENTRY_DATE_SOURCE, entry.entry_date_source)}）`],
      ['伝票摘要', entry.description || ''],
      ['支払要否', rep.requires_payment ? `あり（立替払い ${fmtMoney(rep.reimburse_amount)} 円）` : 'なし'],
    ]);
    const summary = el('div', { class: 'stack-sm' },
      banner({ kind: balanced ? 'success' : 'warn', title: balanced ? `生成できます（${fmtMoney((res.lines || []).length)} 行・貸借一致）` : '貸借が一致しません', body: el('div', { class: 'text-sm' }, `借方 ${fmtMoney(res.totals && res.totals.debit)} / 貸方 ${fmtMoney(res.totals && res.totals.credit)}。生成行はページ下部の「プレビュー結果」を参照`) }),
      info);
    const detail = el('div', { class: 'stack' },
      info.cloneNode(true),
      journalLinesTable(res.lines || []),
      totalsBlock(res.totals || entry));
    if (Array.isArray(res.warnings) && res.warnings.length) {
      detail.appendChild(banner({ kind: 'warn', title: '定義の警告', body: el('ul', { class: 'help-list' }, res.warnings.map((w) => el('li', `${w.path ? `${w.path}: ` : ''}${w.message}`))) }));
    }
    return { summary, detail };
  }

  /* ---- ヘッダ・組み立て ---- */

  const headerHost = el('div');
  function renderHeader() {
    const actions = [link('一覧へ戻る', `#${HASH}`, { className: 'btn btn-secondary' })];
    if (state.id) {
      actions.push(link('複製', buildHash(`${HASH}/new`, { copy: state.id }), { className: 'btn btn-secondary' }));
      actions.push(button(state.is_active ? '無効化' : '有効化', { kind: state.is_active ? 'danger-outline' : 'secondary', onClick: toggleActive }));
      actions.push(button('削除', { kind: 'danger-outline', onClick: remove, title: state.entry_count > 0 ? '仕訳が参照しているため削除できません（無効化を使います）' : 'このテンプレートを削除' }));
    }
    actions.push(button('保存', { kind: 'primary', onClick: save }));
    const title = state.id ? `仕訳テンプレート: ${state.code}` : (state.copiedFrom ? '仕訳テンプレート（複製から新規）' : '仕訳テンプレート（新規）');
    replace(headerHost, pageHeader(title, {
      subtitle: state.id ? `${state.name}（${labelOf(JOURNAL_EVENT, state.event)}）` : '行ルールを定義し、右の「プレビュー」で承認済みの申請に当てて確認してから保存します',
      badge: state.id ? (state.is_active ? badgeText('有効', 'ok') : badgeText('無効', 'muted')) : null,
      actions,
    }));
  }

  rebuildLeft();
  renderHeader();
  const right = el('div', { class: 'stack' },
    card({ title: '定義チェック（入力のたびに実行）', body: check.el }).el,
    buildPreviewCard(),
    card({ title: 'JSON 入出力', body: json.el }).el);
  container.appendChild(headerHost);
  container.appendChild(el('div', { class: 'grid grid-main-side' }, left, right));
  container.appendChild(previewDetail.el);
  runCheck();
}
