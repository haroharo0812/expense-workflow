/**
 * 申請作成 / 編集 #/reports/new, #/reports/:id/edit（F1 所有）
 *
 * - ヘッダ: 件名（必須）・目的・申請部門（表示のみ。提出時に所属部門が確定する）
 * - 明細グリッド: 1 明細 = 2 段構成（1,280px 幅で横スクロールなし。.line-grid）。行追加 / 行複製 / 削除
 *     上段（tr.line-main）: 行番号・日付・経費区分（選択で税区分を既定に）・支払方法・税区分・金額・
 *                          税額（自動計算値を表示し手入力可。差 ±1 円超で警告）・削除
 *     下段（tr.line-detail）: 負担部門（既定は自部門）・適格請求書（外すと経過措置税区分を提案）・支払先・摘要・
 *                            インボイス登録番号（T+13 桁）・行複製
 * - 無効化されたマスタを持つ明細: GET /masters には無効行が無いため、API 応答の名称（category_name 等）で
 *   「名称（無効）」の選択肢を補い現在値を選択状態のまま保持する。項目エラーとバナーで変更を促し、
 *   そのまま保存すると必ずサーバの 422 で止まる（select が空になって別の値に黙って置き換わらない）
 * - 合計（税込 / 税額 / 税抜）はクライアント計算で表示（保存後はサーバの再計算値で上書き）
 * - 保存: POST /api/reports（新規）/ PUT /api/reports/:id（version 必須）。応答は申請詳細。
 *   保存中は保存 / 提出ボタンを無効化し、保存中の再呼び出し（保存直後の提出・件名欄の Enter 連打）は同じ保存に合流させる
 * - 提出: 保存 → POST /api/reports/:id/preview-route の結果をモーダル表示 → 確認して POST /api/reports/:id/submit
 * - RETURNED / WITHDRAWN の編集時: 上部に差戻し / 取下げバナー（最新 round の履歴）と再提出コメント欄
 * - 422 の details（lines[i].field 形式）は該当行・項目へ紐付けて表示。409 STALE_VERSION / STATE_CHANGED は再読込
 */
import {
  el, button, link, field, createForm, card, banner, pageHeader, loading, replace, toast, confirm, handleApiError, setBusy,
  fmtMoney, todayInputDate, badgeText,
} from '../core/ui.js';
import * as store from '../core/store.js';
import { autoTaxFor, isTaxCodeValidOn, suggestTransitionalTaxCode, runSubmitFlow, statusBanner, reportNoEl } from './reports-common.js';

export const routes = [
  { path: '#/reports/new', title: '申請作成', auth: 'user', render },
  { path: '#/reports/:id/edit', title: '申請編集', auth: 'user', render },
];

const INVOICE_RE = /^T\d{13}$/;
/** 再提出コメント欄を出す状態 */
const RESUBMIT_STATUSES = ['RETURNED', 'WITHDRAWN'];
/** 上段の列数（# + 6 入力列 + 操作）。空状態の colSpan に使う */
const GRID_COLS = 8;
/** 無効化されたマスタを選択中の項目に付けるエラー文言（サーバ 422 の「〜は無効化されています」と同系） */
const INACTIVE_MSG = '無効化されています。変更してください';

/**
 * @param {HTMLElement} container
 * @param {{ params: object, query: object, app: object, isCurrent?: () => boolean }} ctx
 */
async function render(container, { params, app, isCurrent }) {
  const id = params.id ? Number(params.id) : null;
  const body = el('div', { class: 'stack' }, loading());
  container.appendChild(body);

  let report = null;
  if (id) {
    report = await app.api.get(`/reports/${id}`);
    // 取得中に別画面へ移っていたら何もしない（古い画面からの強制遷移やトーストを漏らさない）
    if (typeof isCurrent === 'function' && !isCurrent()) return undefined;
    if (!report.can || Number(report.can.edit) !== 1) {
      toast('この申請は現在の状態では編集できません', 'warn');
      app.navigate(`#/reports/${id}`, { replace: true });
      return undefined;
    }
  }
  const editor = buildEditor({ app, report });
  replace(body, editor.nodes);
  return undefined;
}

/**
 * 編集画面を組み立てる。
 * @param {{ app: object, report: object|null }} o report が null なら新規作成
 * @returns {{ nodes: HTMLElement[] }}
 */
function buildEditor({ app, report }) {
  const { api } = app;
  const user = app.user;
  const isNew = !report;
  const state = {
    id: report ? report.id : null,
    version: report ? report.version : null,
    status: report ? report.status : 'DRAFT',
    round: report ? Number(report.round ?? 0) : 0,
    rows: [],
    seq: 0,
  };
  const isResubmit = !isNew && RESUBMIT_STATUSES.includes(state.status);
  const defaultDeptId = user.department_id ?? null;
  const deptName = user.department_name ?? store.departmentName(user.department_id);

  /* ---------------- ヘッダ ---------------- */
  const titleF = field.text({ name: 'title', label: '件名', required: true, maxlength: 100, value: report ? report.title : '', placeholder: '例: 展示会出張' });
  const purposeF = field.textarea({ name: 'purpose', label: '目的', rows: 2, maxlength: 1000, value: report ? report.purpose : '' });
  const deptF = field.readonly({
    name: 'department', label: '申請部門', value: deptName || null,
    help: deptName ? '提出時に所属部門が申請部門として確定します（変更できません）' : '所属部門が未設定のため提出できません。管理者に連絡してください',
  });
  if (report && report.department_name && report.department_name !== deptName) {
    deptF.el.appendChild(el('div', { class: 'field-help' }, `前回提出時の申請部門: ${report.department_name}`));
  }
  const headerForm = createForm({
    fields: [titleF, deptF, purposeF],
    layout: 'row-2',
    // 件名欄の Enter。保存中（キーリピート等）は何もしない
    onSubmit: () => (inflight ? undefined : onSave()),
  });
  purposeF.el.style.gridColumn = '1 / -1';
  const headerCard = card({
    title: isNew ? '申請の作成' : '申請の編集',
    actions: report ? [el('span', { class: 'text-sm muted' }, '申請番号: '), reportNoEl(report), el('span', ' '), badgeText(state.status === 'DRAFT' ? '下書き' : state.status === 'RETURNED' ? '差戻し' : '取下げ', state.status === 'DRAFT' ? 'muted' : 'warn')] : [],
    body: headerForm.el,
  });

  /* ---------------- 再提出コメント ---------------- */
  let commentF = null;
  let commentCard = null;
  if (isResubmit) {
    commentF = field.textarea({ name: 'comment', label: '再提出コメント（任意）', rows: 2, maxlength: 1000, help: '再提出時に履歴へ記録され、承認者に表示されます', placeholder: '例: 日付を領収書どおりに修正しました' });
    commentCard = card({ title: '再提出', body: commentF.el });
  }

  /* ---------------- 明細グリッド ---------------- */
  const linesErr = el('div', { class: 'form-error', hidden: true, role: 'alert' });
  const thead = el('thead', el('tr',
    el('th', { class: 'num' }, '#'),
    el('th', '日付'), el('th', '経費区分'), el('th', '支払方法'), el('th', '税区分'),
    el('th', { class: 'num' }, '金額（税込）'), el('th', { class: 'num' }, '税額'), el('th', { class: 'cell-actions' }, '')));
  const tbody = el('tbody');
  const grid = el('div', { class: 'table-wrap line-grid' }, el('table', { class: 'table table-compact' }, thead, tbody));

  const grossEl = el('span', { class: 'totals-value' }, '0');
  const taxEl = el('span', { class: 'totals-value' }, '0');
  const netEl = el('span', { class: 'totals-value' }, '0');
  const countEl = el('span', { class: 'text-sm muted' }, '0 行');
  const totals = el('div', { class: 'totals' },
    el('div', { class: 'totals-item' }, el('span', { class: 'totals-label' }, '明細'), countEl),
    el('div', { class: 'totals-item' }, el('span', { class: 'totals-label' }, '合計（税込）'), grossEl),
    el('div', { class: 'totals-item' }, el('span', { class: 'totals-label' }, '消費税'), taxEl),
    el('div', { class: 'totals-item' }, el('span', { class: 'totals-label' }, '税抜'), netEl));

  const addBtn = button('行追加', { kind: 'secondary', size: 'sm', onClick: () => addRow(defaultLine(), { focus: true }) });
  const addBtn2 = button('行追加', { kind: 'ghost', size: 'sm', onClick: () => addRow(defaultLine(), { focus: true }) });
  const linesCard = card({
    title: '明細',
    actions: [el('span', { class: 'text-sm muted' }, `税額の丸め: ${store.settings().tax_rounding === 'ROUND' ? '四捨五入' : '切り捨て'}`), addBtn],
    body: el('div', null, linesErr, grid),
    flush: true,
    footer: [addBtn2, el('span', { class: 'hint' }, '経費区分を選ぶと税区分が既定値になります。税額は空欄のままなら自動計算、入力すると手入力として保存されます。負担部門・支払先などは各明細の 2 段目に入力します。')],
  });

  /** 新規行の初期値 */
  function defaultLine() {
    const pms = store.getMasters().payment_methods || [];
    return {
      expense_date: todayInputDate(), category_id: null, payment_method_id: pms.length ? pms[0].id : null, tax_code: '',
      department_id: defaultDeptId, amount: null, tax_amount: null, tax_amount_is_manual: 0, has_qualified_invoice: 1,
      payee: '', description: '', invoice_no: '',
    };
  }

  /**
   * 1 行分のフィールドと tr（上段 tr / 下段 trDetail）を生成する。
   * @param {object} line 明細（API の形。新規は defaultLine()）
   */
  function buildRow(line) {
    const row = {
      key: ++state.seq, line, f: {}, manualTax: Number(line.tax_amount_is_manual) === 1, autoTax: Number(line.auto_tax_amount ?? 0),
      origDeptId: line.department_id ?? null, inactive: false, tr: null, trDetail: null,
    };
    const f = row.f;
    // 無効化されたマスタ（GET /masters に無い値）は API 応答の名称で「名称（無効）」の選択肢を補う（includeLabel）
    f.expense_date = field.date({ name: 'expense_date', value: line.expense_date || '', small: true, size: 'sm', onChange: () => onDateChange(row) });
    f.category_id = field.select({
      name: 'category_id', number: true, small: true, size: 'md', value: line.category_id,
      options: store.categoryOptions({ includeValue: line.category_id, includeLabel: line.category_name }),
      onChange: () => onCategoryChange(row),
    });
    f.payment_method_id = field.select({
      name: 'payment_method_id', number: true, small: true, size: 'sm', value: line.payment_method_id,
      options: store.paymentMethodOptions({ includeValue: line.payment_method_id, includeLabel: line.payment_method_name }),
    });
    f.tax_code = field.select({
      name: 'tax_code', small: true, size: 'md', value: line.tax_code || '',
      options: store.taxCodeOptions({ includeValue: line.tax_code, includeLabel: line.tax_code_name }),
      onChange: () => recalcRow(row),
    });
    f.amount = field.number({
      name: 'amount', money: true, min: 1, max: 99999999, required: true, small: true, size: 'sm', value: line.amount,
      onInput: () => recalcRow(row), onChange: () => recalcRow(row),
    });
    f.tax_amount = field.number({
      name: 'tax_amount', money: true, min: 0, small: true, size: 'xs', value: line.tax_amount,
      onChange: (v) => { row.manualTax = v !== null && !Number.isNaN(v) && v !== row.autoTax; recalcRow(row); },
    });
    row.diffEl = el('div', { class: 'diff-ok' });
    row.resetBtn = button('自動に戻す', { kind: 'link', onClick: () => { row.manualTax = false; recalcRow(row); } });
    row.resetBtn.classList.add('text-sm');
    // 下段（ラベル付き）
    f.department_id = field.select({
      name: 'department_id', label: '負担部門', inline: true, number: true, small: true, size: 'sm', value: line.department_id ?? defaultDeptId,
      options: store.departmentOptions({ includeValue: line.department_id, includeLabel: line.department_name }),
    });
    f.has_qualified_invoice = field.checkbox({ name: 'has_qualified_invoice', label: '適格請求書あり', checked: Number(line.has_qualified_invoice ?? 1) !== 0, onChange: (c) => onQualifiedChange(row, c) });
    f.payee = field.text({ name: 'payee', label: '支払先', inline: true, value: line.payee ?? '', small: true, size: 'sm', maxlength: 200, placeholder: '支払先' });
    f.description = field.text({ name: 'description', label: '摘要', inline: true, value: line.description ?? '', small: true, size: 'md', maxlength: 500, placeholder: '摘要' });
    f.invoice_no = field.text({
      name: 'invoice_no', label: 'インボイス登録番号', inline: true, value: line.invoice_no ?? '', small: true, size: 'sm', maxlength: 14, mono: true, placeholder: 'T1234567890123',
      onChange: () => validateInvoice(row),
    });
    row.seqEl = el('td', { class: 'num cell-muted' });
    const td = (x, cls) => el('td', { class: cls }, x);
    const dupBtn = button('行複製', { kind: 'ghost', size: 'xs', onClick: () => duplicateRow(row) });
    const delBtn = button('削除', { kind: 'danger-outline', size: 'xs', onClick: () => removeRow(row) });
    row.tr = el('tr', { class: 'line-main', dataset: { lineKey: row.key } },
      row.seqEl,
      td(f.expense_date.el), td(f.category_id.el), td(f.payment_method_id.el), td(f.tax_code.el),
      td(f.amount.el, 'num'),
      td(el('div', { class: 'stack-sm' }, f.tax_amount.el, el('div', { class: 'row' }, row.diffEl, row.resetBtn)), 'num cell-tax'),
      td(delBtn, 'cell-actions'));
    row.trDetail = el('tr', { class: 'line-detail', dataset: { lineDetail: row.key } },
      el('td'),
      el('td', { colSpan: GRID_COLS - 1 },
        el('div', { class: 'row line-detail-fields' },
          f.department_id.el, f.has_qualified_invoice.el, f.payee.el, f.description.el, f.invoice_no.el,
          el('div', { class: 'ml-auto' }, dupBtn))));
    markInactive(row);
    return row;
  }

  /**
   * 無効化されたマスタ（マスタキャッシュに無い値）を選択中の項目にエラーを付ける。
   * @param {object} row
   * @returns {boolean} 該当があれば true
   */
  function markInactive(row) {
    const f = row.f;
    let any = false;
    const check = (fld, lookup) => {
      const v = fld.value;
      if (v !== null && v !== undefined && v !== '' && !lookup(v)) { fld.setError(INACTIVE_MSG); any = true; }
    };
    check(f.category_id, store.category);
    check(f.payment_method_id, store.paymentMethod);
    check(f.tax_code, store.taxCode);
    check(f.department_id, store.department);
    row.inactive = any;
    return any;
  }

  /** state.rows の順に tbody を並べ直し（上段 + 下段）、行番号と合計を更新する */
  function syncRows() {
    while (tbody.firstChild) tbody.removeChild(tbody.firstChild);
    if (state.rows.length === 0) {
      tbody.appendChild(el('tr', { class: 'table-empty' }, el('td', { colSpan: GRID_COLS }, '明細がありません。「行追加」で明細を追加してください')));
    }
    state.rows.forEach((row, i) => {
      row.seqEl.textContent = String(i + 1);
      tbody.appendChild(row.tr);
      tbody.appendChild(row.trDetail);
    });
    recalcTotals();
  }

  /**
   * 行を追加する。
   * @param {object} line
   * @param {{ focus?: boolean, after?: object }} [opts]
   */
  function addRow(line, { focus = false, after } = {}) {
    const row = buildRow(line);
    const idx = after ? state.rows.indexOf(after) : -1;
    if (idx >= 0) state.rows.splice(idx + 1, 0, row); else state.rows.push(row);
    linesErr.hidden = true;
    syncRows();
    recalcRow(row);
    if (focus) row.f.expense_date.focus();
    return row;
  }

  function removeRow(row) {
    const i = state.rows.indexOf(row);
    if (i >= 0) state.rows.splice(i, 1);
    syncRows();
  }

  function duplicateRow(row) {
    const src = collectLine(row);
    // 名称スナップショット（*_name）は元行から引き継ぎ、無効マスタの「（無効）」表示を保つ（値が変わっていれば使われない）
    const l = row.line || {};
    const names = { category_name: l.category_name, payment_method_name: l.payment_method_name, tax_code_name: l.tax_code_name, department_name: l.department_name };
    addRow({ ...names, ...src, tax_amount: row.manualTax ? src.tax_amount : null, tax_amount_is_manual: row.manualTax ? 1 : 0, auto_tax_amount: row.autoTax }, { after: row });
  }

  /** 税額の自動計算・差分表示・期間チェック・合計更新 */
  function recalcRow(row) {
    const f = row.f;
    const amount = f.amount.value;
    const hasAmount = amount !== null && !Number.isNaN(amount) && amount > 0;
    const taxCode = f.tax_code.value;
    // 無効化された税区分（マスタキャッシュに無い）は再計算できないため、サーバの自動計算値（auto_tax_amount）を維持する
    const known = !taxCode || !!store.taxCode(taxCode);
    if (known) row.autoTax = hasAmount && taxCode ? autoTaxFor(amount, taxCode) : 0;
    if (!row.manualTax) f.tax_amount.value = hasAmount && taxCode ? row.autoTax : null;
    updateDiff(row);
    checkTaxPeriod(row);
    recalcTotals();
  }

  function updateDiff(row) {
    const v = row.f.tax_amount.value;
    if (!row.manualTax || v === null || Number.isNaN(v)) {
      row.diffEl.textContent = '自動計算';
      row.diffEl.className = 'diff-ok';
      row.resetBtn.hidden = true;
      return;
    }
    const d = v - row.autoTax;
    row.diffEl.textContent = `自動計算: ${fmtMoney(row.autoTax)}（差 ${d > 0 ? '+' : ''}${fmtMoney(d)}）`;
    row.diffEl.className = Math.abs(d) > 1 ? 'diff-warn' : 'diff-ok';
    row.resetBtn.hidden = false;
  }

  /** 税区分の有効期間外なら注意を出す（保存はサーバが 422 で止める） */
  function checkTaxPeriod(row) {
    const tc = store.taxCode(row.f.tax_code.value);
    const date = row.f.expense_date.value;
    if (tc && date && !isTaxCodeValidOn(tc, date)) {
      row.f.tax_code.setError(`有効期間外（${tc.valid_from ?? '—'}〜${tc.valid_to ?? '—'}）`);
      row.periodWarn = true;
    } else if (row.periodWarn) {
      row.f.tax_code.clearError();
      row.periodWarn = false;
    }
  }

  function onCategoryChange(row) {
    const cat = store.category(row.f.category_id.value);
    if (cat && cat.default_tax_code) {
      row.f.tax_code.value = cat.default_tax_code;
      if (!row.f.has_qualified_invoice.value) applyTransitional(row, false);
    }
    recalcRow(row);
  }

  function onDateChange(row) {
    // 適格請求書なしの明細は、日付に応じた経過措置区分へ追従する
    if (!row.f.has_qualified_invoice.value) applyTransitional(row, false);
    recalcRow(row);
  }

  function onQualifiedChange(row, checked) {
    if (!checked) {
      applyTransitional(row, true);
    } else {
      const tc = store.taxCode(row.f.tax_code.value);
      if (tc && Number(tc.deductible_rate) < 100) {
        const cat = store.category(row.f.category_id.value);
        if (cat && cat.default_tax_code) row.f.tax_code.value = cat.default_tax_code;
      }
    }
    recalcRow(row);
  }

  /**
   * 経過措置の税区分を提案・設定する。
   * @param {object} row
   * @param {boolean} notify トーストで知らせるか
   */
  function applyTransitional(row, notify) {
    const cur = row.f.tax_code.value;
    const suggested = suggestTransitionalTaxCode(cur, row.f.expense_date.value, row.f.amount.value);
    if (suggested && suggested !== cur) {
      row.f.tax_code.value = suggested;
      if (notify) toast(`適格請求書なしのため、経過措置の税区分「${store.taxCodeName(suggested)}」を設定しました`, 'info');
    }
  }

  function validateInvoice(row) {
    const v = String(row.f.invoice_no.value ?? '').trim();
    if (v && !INVOICE_RE.test(v)) { row.f.invoice_no.setError('T + 13 桁の数字で入力してください'); return false; }
    row.f.invoice_no.clearError();
    return true;
  }

  function recalcTotals() {
    let gross = 0;
    let tax = 0;
    for (const row of state.rows) {
      const a = row.f.amount.value;
      const t = row.f.tax_amount.value;
      if (a !== null && !Number.isNaN(a) && a > 0) gross += a;
      if (t !== null && !Number.isNaN(t) && t > 0) tax += t;
    }
    grossEl.textContent = fmtMoney(gross);
    taxEl.textContent = fmtMoney(tax);
    netEl.textContent = fmtMoney(gross - tax);
    countEl.textContent = `${state.rows.length} 行`;
  }

  /**
   * 行の入力値を API の明細形にする（select の現在値をそのまま送る。無効マスタのままならサーバが 422 で止める）。
   * @param {object} row
   */
  function collectLine(row) {
    const f = row.f;
    const num = (v) => (v === null || v === undefined || Number.isNaN(v) ? null : v);
    const str = (v) => { const s = String(v ?? '').trim(); return s || null; };
    return {
      expense_date: f.expense_date.value || null,
      category_id: f.category_id.value,
      payment_method_id: f.payment_method_id.value,
      tax_code: f.tax_code.value || null,
      department_id: f.department_id.value,
      amount: num(f.amount.value),
      tax_amount: row.manualTax ? num(f.tax_amount.value) : null,
      has_qualified_invoice: f.has_qualified_invoice.value ? 1 : 0,
      payee: str(f.payee.value),
      description: str(f.description.value),
      invoice_no: str(f.invoice_no.value),
    };
  }

  function buildPayload() {
    return {
      title: titleF.value.trim(),
      purpose: purposeF.value.trim() || null,
      lines: state.rows.map(collectLine),
    };
  }

  /* ---------------- 検証・エラー表示 ---------------- */

  /** 全エラーを消し、無効マスタの項目エラーだけは付け直す（変更されるまで消さない） */
  function clearErrors() {
    headerForm.clearErrors();
    linesErr.hidden = true;
    linesErr.textContent = '';
    for (const row of state.rows) {
      for (const f of Object.values(row.f)) f.clearError();
      row.periodWarn = false;
      markInactive(row);
    }
  }

  /** 最小限の事前検証（必須・数値・形式）。業務検証はサーバの 422 に任せる */
  function preValidate() {
    let ok = true;
    let first = null;
    const mark = (f, msg) => { f.setError(msg); ok = false; if (!first) first = f; };
    if (!titleF.value.trim()) mark(titleF, '件名を入力してください');
    if (state.rows.length === 0) {
      linesErr.textContent = '明細を 1 件以上入力してください';
      linesErr.hidden = false;
      ok = false;
    }
    for (const row of state.rows) {
      const f = row.f;
      if (!f.expense_date.value) mark(f.expense_date, '日付を入力してください');
      if (f.category_id.value === null) mark(f.category_id, '経費区分を選択してください');
      if (f.payment_method_id.value === null) mark(f.payment_method_id, '支払方法を選択してください');
      if (!f.tax_code.value) mark(f.tax_code, '税区分を選択してください');
      // 元の明細に負担部門があったのに空になった場合は送らない（null はサーバで申請者の所属部門に置き換わるため）
      if (f.department_id.value === null && row.origDeptId !== null && row.origDeptId !== undefined) mark(f.department_id, '負担部門を選択してください');
      if (!f.amount.validate()) { ok = false; if (!first) first = f.amount; }
      const tv = f.tax_amount.value;
      if (tv !== null && Number.isNaN(tv)) mark(f.tax_amount, '数値を入力してください');
      if (!validateInvoice(row)) { ok = false; if (!first) first = f.invoice_no; }
    }
    if (!ok) {
      toast('入力内容を確認してください', 'error');
      if (first) first.focus();
    }
    return ok;
  }

  /**
   * 422 の details を行・項目へ紐付けて表示する。
   * @param {import('../core/api.js').ApiError} err
   */
  function showApiErrors(err) {
    clearErrors();
    const rest = [];
    let first = null;
    for (const [path, msgs] of err.fieldErrors()) {
      const msg = msgs.join(' / ');
      const m = /^lines\.(\d+)\.(\w+)$/.exec(path);
      if (m) {
        const row = state.rows[Number(m[1])];
        const f = row && row.f[m[2]];
        if (f) { f.setError(msg); if (!first) first = f; continue; }
        rest.push(`明細 ${Number(m[1]) + 1} 行目 ${m[2]}: ${msg}`);
        continue;
      }
      if (path === 'lines') { linesErr.textContent = msg; linesErr.hidden = false; continue; }
      if (headerForm.fields[path]) { headerForm.fields[path].setError(msg); if (!first) first = headerForm.fields[path]; continue; }
      rest.push(path ? `${path}: ${msg}` : msg);
    }
    if (rest.length) headerForm.setSummary(rest);
    toast(err.message || '入力内容に誤りがあります', 'error');
    if (first) first.focus();
    err.handled = true;
  }

  /** API エラーの共通処理（409 は再読込、422 は項目へ、他はトースト） */
  function handleError(e) {
    if (e && e.isStale) { reload(); return; }
    if (e && e.name === 'ApiError' && e.status === 422 && typeof e.fieldErrors === 'function') { showApiErrors(e); return; }
    handleApiError(e, { form: headerForm });
  }

  function reload() {
    if (state.id) app.navigate(`#/reports/${state.id}/edit`, { replace: true });
    else app.navigate('#/reports/new', { replace: true });
  }

  /* ---------------- 保存・提出 ---------------- */

  /** 進行中の保存（多重送信ガード）。null なら保存中でない */
  let inflight = null;

  /**
   * 保存（新規は POST、既存は PUT）。保存中の再呼び出しは同じ Promise を返して合流させる（POST の重複作成を防ぐ）。
   * 保存中は保存 / 提出ボタンを無効化する。
   * @param {{ silent?: boolean }} [opts]
   * @returns {Promise<object|null>} 保存後の詳細（事前検証で止まったら null）
   */
  function save(opts = {}) {
    if (inflight) return inflight;
    setBusy(saveBtn, true);
    setBusy(submitBtn, true);
    inflight = doSave(opts).finally(() => {
      inflight = null;
      setBusy(saveBtn, false);
      setBusy(submitBtn, false);
    });
    return inflight;
  }

  async function doSave({ silent = false } = {}) {
    clearErrors();
    if (!preValidate()) return null;
    const payload = buildPayload();
    const d = state.id
      ? await api.put(`/reports/${state.id}`, { ...payload, version: state.version })
      : await api.post('/reports', payload);
    applyServerDetail(d);
    if (!silent) toast('保存しました', 'success');
    return d;
  }

  /** サーバの詳細で version / 自動税額 / 合計を同期する */
  function applyServerDetail(d) {
    state.id = d.id;
    state.version = d.version;
    state.status = d.status;
    state.round = Number(d.round ?? 0);
    const lines = Array.isArray(d.lines) ? d.lines : [];
    state.rows.forEach((row, i) => {
      const l = lines[i];
      if (!l) return;
      row.autoTax = Number(l.auto_tax_amount ?? row.autoTax);
      row.manualTax = Number(l.tax_amount_is_manual) === 1;
      row.f.tax_amount.value = l.tax_amount;
      updateDiff(row);
    });
    recalcTotals();
  }

  async function onSave() {
    try {
      const wasNew = !state.id;
      const d = await save();
      if (!d) return;
      if (wasNew) app.navigate(`#/reports/${d.id}/edit`, { replace: true });
    } catch (e) {
      handleError(e);
    }
  }

  async function onSubmit() {
    let d;
    try {
      const wasNew = !state.id;
      d = await save({ silent: true });
      if (!d) return;
      const res = await runSubmitFlow({ app, report: d, initialComment: commentF ? commentF.value : '' });
      if (res && res.ok) {
        toast(isResubmit ? '再提出しました' : '提出しました', 'success');
        app.navigate(`#/reports/${d.id}`);
        return;
      }
      if (res && res.stale) { reload(); return; }
      // キャンセル: 新規の場合は作成済みの下書きの編集画面へ
      if (wasNew) {
        toast('下書きとして保存しました', 'info');
        app.navigate(`#/reports/${d.id}/edit`, { replace: true });
      }
    } catch (e) {
      handleError(e);
    }
  }

  async function onDelete() {
    if (!state.id) return;
    if (!(await confirm('この下書きを削除します。よろしいですか？', { title: '削除', okLabel: '削除', danger: true }))) return;
    try {
      await api.del(`/reports/${state.id}`);
      toast('削除しました', 'success');
      app.navigate('#/reports');
    } catch (e) {
      handleError(e);
    }
  }

  /* ---------------- 操作ボタン ---------------- */
  const saveBtn = button('保存', { kind: 'primary', onClick: onSave });
  const submitBtn = button(isResubmit ? '再提出' : '提出', { kind: 'primary', onClick: onSubmit });
  const cancelLink = link('キャンセル', state.id ? `#/reports/${state.id}` : '#/reports', { className: 'btn btn-ghost' });
  const actions = el('div', { class: 'form-actions' }, saveBtn, submitBtn, cancelLink,
    el('span', { class: 'hint' }, `${isResubmit ? '再提出' : '提出'}は保存してから承認ルートを確認します`), el('span', { class: 'spacer' }));
  if (report && report.can && Number(report.can.delete) === 1) {
    actions.appendChild(button('削除', { kind: 'danger-outline', onClick: onDelete }));
  }
  if (!deptName) {
    submitBtn.disabled = true;
    submitBtn.dataset.keepDisabled = '1';
  }

  /* ---------------- 初期行 ---------------- */
  const initialLines = report && Array.isArray(report.lines) && report.lines.length ? report.lines : (isNew ? [defaultLine()] : []);
  for (const l of initialLines) addRow(l);

  const header = pageHeader(isNew ? '申請作成' : '申請編集', {
    subtitle: report ? report.title : undefined,
    actions: [link('申請一覧へ', '#/reports', { className: 'btn btn-ghost btn-sm' })],
  });
  // 無効化されたマスタ（経費区分・支払方法・税区分・負担部門）を選択中の明細があれば注意を出す
  const inactiveWarn = report && state.rows.some((row) => row.inactive)
    ? banner({ kind: 'warn', title: '無効化されたマスタを含みます', body: el('div', '無効化された経費区分・支払方法・税区分・負担部門を含む明細があります。「（無効）」と表示されている項目を変更してから保存・提出してください。') })
    : null;
  const nodes = [header, statusBanner(report), inactiveWarn, headerCard.el, linesCard.el, totals, commentCard && commentCard.el, actions].filter(Boolean);
  return { nodes };
}
