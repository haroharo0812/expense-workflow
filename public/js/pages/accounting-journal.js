/**
 * 仕訳詳細（F2 所有） #/accounting/journals/:id
 *
 * - ヘッダ: 仕訳番号（DRAFT は「(下書き #id)」）・状態・計上日・摘要・申請番号リンク・伝票種別・関連仕訳（元仕訳 / 反対仕訳）
 * - 行テーブル。DRAFT のときは行編集グリッド
 *     科目 select・部門 select・税区分 select・税計算区分・税額・相手先（ユーザー select または自由入力 partner_name）・金額・摘要、
 *     行の追加 / 削除、借方 / 貸方切替。貸借合計と差額をリアルタイム表示
 * - 操作（状態で出し分け。ボタン文言は SPEC 9 章固定）
 *     DRAFT:     保存（PUT /journals/:id）/ 確定（POST confirm。差額ゼロでないと無効）/ 破棄（DELETE）
 *     CONFIRMED: 確定取消（POST cancel。理由必須）
 *     EXPORTED:  反対仕訳（POST reverse。計上日 + 理由）
 *     REVERSED / CANCELLED: 表示のみ（関連仕訳へのリンク）
 *
 * 応答形は docs/dev/API_SHAPES.md の B2 節。トップレベルで document / window に触らない。
 */
import {
  el, badge, button, link, field, createForm, modal, confirm, promptText, toast, handleApiError,
  fmtMoney, fmtDate, fmtDateTime, todayInputDate, loading, replace, clear, pageHeader, card, banner, kv, labelOf, dictOptions,
  errorBlock, JOURNAL_EVENT, JOURNAL_STATUS, REPORT_STATUS, SIDE, TAX_CALC_KIND,
} from '../core/ui.js';
import { buildHash } from '../core/router.js';
import { entryTitle, journalLinesTable, totalsBlock, num } from './accounting-shared.js';

export const routes = [
  { path: '#/accounting/journals/:id', title: '仕訳詳細', auth: 'ACCOUNTING', render },
];

/**
 * 編集用に行をコピーする（API の行 → 画面の行）。
 * @param {object} l
 */
function copyLine(l) {
  return {
    side: l.side === 'CR' ? 'CR' : 'DR',
    account_code: l.account_code ?? null,
    department_id: l.department_id ?? null,
    partner_user_id: l.partner_user_id ?? null,
    partner_name: l.partner_name ?? '',
    tax_code: l.tax_code ?? null,
    tax_calc_kind: l.tax_calc_kind || (l.tax_code ? 'SEPARATE' : 'NA'),
    tax_amount: l.tax_amount ?? 0,
    amount: l.amount ?? null,
    description: l.description ?? '',
    source_line_ids: Array.isArray(l.source_line_ids) ? l.source_line_ids : [],
  };
}

/**
 * 画面の行 → PUT /journals/:id の lines 要素。
 * @param {object} l
 */
function toPayload(l) {
  return {
    side: l.side,
    account_code: l.account_code || null,
    department_id: l.department_id === '' || l.department_id === undefined ? null : l.department_id,
    partner_user_id: l.partner_user_id === '' || l.partner_user_id === undefined ? null : l.partner_user_id,
    partner_name: l.partner_name && String(l.partner_name).trim() ? String(l.partner_name).trim() : null,
    tax_code: l.tax_code || null,
    tax_calc_kind: l.tax_code ? (l.tax_calc_kind || 'SEPARATE') : 'NA',
    tax_amount: l.tax_code ? (Number.isFinite(Number(l.tax_amount)) && l.tax_amount !== null ? Number(l.tax_amount) : 0) : 0,
    amount: l.amount === null || l.amount === undefined || Number.isNaN(l.amount) ? null : l.amount,
    description: l.description ? String(l.description) : null,
    source_line_ids: l.source_line_ids || [],
  };
}

/**
 * 行の貸借合計。
 * @param {object[]} lines
 * @returns {{ debit: number, credit: number, difference: number }}
 */
function sumLines(lines) {
  let debit = 0; let credit = 0;
  for (const l of lines) {
    const a = num(l.amount);
    if (l.side === 'CR') credit += a; else debit += a;
  }
  return { debit, credit, difference: debit - credit };
}

/**
 * 申請状態の巻き戻し先（確定取消 / 反対仕訳の説明用）。
 * @param {'APPROVAL'|'PAYMENT'} event
 */
function rollbackTarget(event) {
  return event === 'PAYMENT' ? REPORT_STATUS.JOURNALIZED : REPORT_STATUS.APPROVED;
}

/**
 * @param {HTMLElement} container
 * @param {{ params: object, query: object, app: object }} ctx
 */
async function render(container, { params, app }) {
  const id = Number(params.id);
  if (!Number.isInteger(id) || id <= 0) {
    replace(container, errorBlock('仕訳 ID が不正です'));
    return;
  }
  const store = app.store;
  /** 画面状態（render 内クロージャ。画面再入で初期化される） */
  const state = { entry: null, lines: [], dirty: false, rows: [], header: {}, totals: null, confirmBtn: null };

  container.appendChild(loading());

  /** 最新を取得して描画 */
  async function load() {
    const e = await app.api.get(`/journals/${id}`);
    setEntry(e);
    draw();
  }
  function setEntry(e) {
    state.entry = e;
    state.lines = (Array.isArray(e.lines) ? e.lines : []).map(copyLine);
    state.dirty = false;
    state.rows = [];
  }
  function markDirty() {
    state.dirty = true;
  }

  /* ---------------- 描画 ---------------- */

  function draw() {
    const e = state.entry;
    const isDraft = e.status === 'DRAFT';
    clear(container);
    app.setTitle(`仕訳 ${entryTitle(e)}`);

    // 操作ボタン（状態で出し分け）
    const actions = [];
    if (isDraft) {
      state.confirmBtn = button('確定', { kind: 'primary', onClick: onConfirm });
      actions.push(button('保存', { kind: 'primary', onClick: onSave }), state.confirmBtn, button('破棄', { kind: 'danger-outline', onClick: onDiscard }));
    } else if (e.status === 'CONFIRMED') {
      actions.push(button('確定取消', { kind: 'danger-outline', onClick: onCancel }));
    } else if (e.status === 'EXPORTED') {
      actions.push(button('反対仕訳', { kind: 'danger-outline', onClick: onReverse }));
    }
    actions.push(link('仕訳一覧へ', buildHash('/accounting', { tab: 'journals' }), { className: 'btn btn-ghost' }));
    container.appendChild(pageHeader(entryTitle(e), {
      badge: badge(e.status, 'journal'),
      subtitle: `${labelOf(JOURNAL_EVENT, e.event)}（伝票種別: ${e.kind ?? '—'}）`,
      actions,
    }));

    // 状態バナー
    const notices = statusBanners(e);
    for (const n of notices) container.appendChild(n);

    // 上段: 伝票（DRAFT は 計上日・摘要 を編集）と 申請 の 2 カード。下段: 仕訳行（全幅）+ 合計
    let journalCard;
    if (isDraft) {
      state.header.entry_date = field.date({ name: 'entry_date', label: '計上日', value: e.entry_date, required: true, onChange: markDirty });
      state.header.description = field.text({ name: 'description', label: '摘要', value: e.description ?? '', maxlength: 200, onInput: markDirty });
      const headerForm = createForm({ fields: [state.header.entry_date, state.header.description] });
      journalCard = card({ title: '伝票（下書き）', body: el('div', { class: 'stack' }, headerForm.el, el('div', { class: 'divider' }), journalKv(e)) });
    } else {
      journalCard = card({ title: '伝票', body: journalKv(e) });
    }
    container.appendChild(el('div', { class: 'grid grid-2' }, journalCard.el, card({ title: '申請', body: reportKv(e) }).el));
    if (isDraft) {
      container.appendChild(card({ title: '仕訳行（編集）', body: buildEditGrid(), flush: true }).el);
    } else {
      container.appendChild(card({ title: '仕訳行', body: journalLinesTable(e.lines), flush: true }).el);
    }
    state.totals = totalsBlock(e.totals || sumLines(state.lines));
    container.appendChild(state.totals);
    if (isDraft) {
      container.appendChild(el('div', { class: 'hint' }, '確定は借方合計と貸方合計が一致しているときのみ行えます。未保存の変更がある場合は保存してから確定します。'));
    }
    recalc();
  }

  /**
   * 状態に応じた説明バナー。
   * @param {object} e
   */
  function statusBanners(e) {
    const out = [];
    if (e.reversal_of) {
      out.push(banner({
        kind: 'info', title: 'この仕訳は反対仕訳です',
        body: el('div', '元仕訳: ', link(`${e.reversal_of.entry_no ?? `#${e.reversal_of.id}`}（${labelOf(JOURNAL_STATUS, e.reversal_of.status)}）`, `#/accounting/journals/${e.reversal_of.id}`)),
      }));
    }
    if (e.status === 'REVERSED' && e.reversed_by) {
      out.push(banner({
        kind: 'warn', title: '反対仕訳で打ち消されています',
        body: el('div', '反対仕訳: ', link(`${e.reversed_by.entry_no ?? `#${e.reversed_by.id}`}（${labelOf(JOURNAL_STATUS, e.reversed_by.status)}）`, `#/accounting/journals/${e.reversed_by.id}`)),
      }));
    }
    if (e.status === 'CANCELLED') {
      out.push(banner({
        kind: 'warn', title: '確定取消された仕訳です（仕訳番号は保持）',
        meta: `${e.cancelled_by_name ?? ''} ${fmtDateTime(e.cancelled_at)}`.trim(),
        comment: e.cancel_reason || undefined,
      }));
    }
    if (e.status === 'EXPORTED') {
      out.push(banner({
        kind: 'info', title: 'CSV 出力済の仕訳です',
        body: el('div', `出力日時: ${fmtDateTime(e.exported_at)}。訂正が必要な場合は「反対仕訳」で打ち消します（確定取消はできません）。`),
      }));
    }
    if (e.status === 'DRAFT') {
      out.push(banner({
        kind: 'info', title: '下書きの仕訳です',
        body: el('div', `行を編集して保存し、貸借が一致したら「確定」してください。確定すると仕訳番号が採番され、申請は「${e.event === 'PAYMENT' ? REPORT_STATUS.PAID : REPORT_STATUS.JOURNALIZED}」になります。別のテンプレートで作り直す場合は「破棄」してから仕訳作成をやり直します。`),
      }));
    }
    return out;
  }

  /**
   * 伝票側の情報一覧（仕訳番号・状態・計上日・摘要・テンプレート・処理履歴・関連仕訳）。
   * @param {object} e
   */
  function journalKv(e) {
    const items = [
      ['仕訳番号', e.entry_no ? el('span', { class: 'mono' }, e.entry_no) : el('span', { class: 'muted' }, `未採番（下書き #${e.id}）`)],
      ['状態', badge(e.status, 'journal')],
      ['伝票種別', `${e.kind ?? '—'}（${labelOf(JOURNAL_EVENT, e.event)}）`],
    ];
    if (e.status !== 'DRAFT') {
      items.push(['計上日', fmtDate(e.entry_date)]);
      items.push(['摘要', e.description]);
    }
    items.push(['テンプレート', e.template ? `${e.template.code} ${e.template.name}` : (e.reversal_of ? '（反対仕訳）' : null)]);
    items.push(['作成', `${e.created_by_name ?? ''} ${fmtDateTime(e.created_at)}`.trim()]);
    if (e.confirmed_at) items.push(['確定', `${e.confirmed_by_name ?? ''} ${fmtDateTime(e.confirmed_at)}`.trim()]);
    if (e.exported_at) items.push(['CSV出力', fmtDateTime(e.exported_at)]);
    if (e.cancelled_at) items.push(['確定取消', `${e.cancelled_by_name ?? ''} ${fmtDateTime(e.cancelled_at)}`.trim()]);
    if (e.cancel_reason) items.push(['取消理由', e.cancel_reason]);
    if (e.reversal_of) items.push(['元仕訳', link(`${e.reversal_of.entry_no ?? `#${e.reversal_of.id}`}（${labelOf(JOURNAL_STATUS, e.reversal_of.status)}）`, `#/accounting/journals/${e.reversal_of.id}`)]);
    if (e.reversed_by) items.push(['反対仕訳', link(`${e.reversed_by.entry_no ?? `#${e.reversed_by.id}`}（${labelOf(JOURNAL_STATUS, e.reversed_by.status)}）`, `#/accounting/journals/${e.reversed_by.id}`)]);
    return kv(items, { wide: true });
  }

  /**
   * 申請側の情報一覧（申請番号リンク・件名・申請者・申請状態・支払要否）。
   * @param {object} e
   */
  function reportKv(e) {
    const r = e.report || {};
    const items = [
      ['申請番号', e.report_id ? link(r.report_no ?? `#${e.report_id}`, `#/reports/${e.report_id}`) : null],
      ['件名', r.title],
      ['申請者', r.applicant_name ? `${r.applicant_name}（${r.department_name ?? '—'}）` : null],
      ['申請状態', r.status ? badge(r.status, 'report') : null],
      ['金額（税込）', r.total_amount !== undefined ? `${fmtMoney(r.total_amount)} 円` : null],
    ];
    if (r.requires_payment !== undefined) {
      items.push(['支払要否', Number(r.requires_payment) === 1 ? `あり（立替 ${fmtMoney(r.reimburse_amount)} 円）` : 'なし']);
    }
    return kv(items, { wide: true });
  }

  /* ---------------- 行編集グリッド ---------------- */

  /**
   * 行編集グリッド（DRAFT）。行の追加 / 削除で tbody を再構築する。
   */
  function buildEditGrid() {
    // 列: 貸借 / 科目 / 部門 / 相手先（ユーザー + 自由入力） / 税（税区分・税計算・税額） / 金額 / 摘要（残り幅） / 操作
    const thead = el('thead', el('tr',
      ['貸借', '科目', '部門', '相手先', '税区分 / 税計算 / 税額', '金額', '摘要', ''].map((h, i) => el('th', { class: [i === 5 ? 'num' : null, i === 7 ? 'cell-actions' : null], scope: 'col' }, h))));
    const tbody = el('tbody');
    const tableEl = el('table', { class: 'table table-compact' }, thead, tbody);
    const wrap = el('div', { class: 'table-wrap' }, tableEl);
    const addRow = (side) => {
      state.lines.push(copyLine({ side, department_id: state.entry.report ? state.entry.report.department_id ?? null : null }));
      markDirty();
      rebuild();
      recalc();
    };
    const footer = el('div', { class: 'row card-footer' },
      button('行を追加（借方）', { size: 'sm', onClick: () => addRow('DR') }),
      button('行を追加（貸方）', { size: 'sm', onClick: () => addRow('CR') }),
      el('span', { class: 'hint' }, '科目・部門・税区分の名称はサーバが保存時に確定します（スナップショット）。相手先はユーザーを選ぶか自由入力できます。'));

    function rebuild() {
      clear(tbody);
      state.rows = [];
      if (!state.lines.length) {
        tbody.appendChild(el('tr', { class: 'table-empty' }, el('td', { colSpan: 8 }, '行がありません。「行を追加」で追加してください')));
        return;
      }
      state.lines.forEach((l, i) => tbody.appendChild(lineRow(l, i, rebuild)));
    }
    rebuild();
    return el('div', wrap, footer);
  }

  /**
   * 1 行分の編集セル。
   * @param {object} l 画面の行
   * @param {number} i 添字
   * @param {() => void} rebuild 行削除後の再構築
   */
  function lineRow(l, i, rebuild) {
    // セル内の select / input は幅 100% だと td に合わせて潰れるため、既存の幅クラス（size: xs=90 / sm=140 / md=220px）を明示する
    const sideF = field.select({ name: `side_${i}`, options: dictOptions(SIDE), value: l.side, placeholder: false, small: true, size: 'xs', onChange: (v) => { l.side = v; markDirty(); recalc(); } });
    const accF = field.select({ name: `account_code_${i}`, options: store.accountOptions({ includeValue: l.account_code }), value: l.account_code, placeholder: '科目を選択', small: true, size: 'md', required: true, onChange: (v) => { l.account_code = v; markDirty(); } });
    const deptF = field.select({ name: `department_id_${i}`, options: store.departmentOptions({ includeValue: l.department_id }), value: l.department_id, number: true, placeholder: 'なし', small: true, size: 'sm', onChange: (v) => { l.department_id = v; markDirty(); } });
    const partnerNameF = field.text({ name: `partner_name_${i}`, value: l.partner_name ?? '', placeholder: '相手先名（自由入力）', maxlength: 100, small: true, size: 'sm', onInput: (v) => { l.partner_name = v; markDirty(); } });
    const partnerUserF = field.select({
      name: `partner_user_id_${i}`, options: store.userOptions({ includeValue: l.partner_user_id }), value: l.partner_user_id, number: true, placeholder: '（ユーザー指定なし）', small: true, size: 'sm',
      onChange: (v) => {
        l.partner_user_id = v;
        if (v) { const u = store.userRef(v); if (u) { l.partner_name = u.name; partnerNameF.value = u.name; } }
        markDirty();
      },
    });
    const kindF = field.select({ name: `tax_calc_kind_${i}`, options: dictOptions(TAX_CALC_KIND), value: l.tax_calc_kind || 'NA', placeholder: false, small: true, size: 'xs', onChange: (v) => { l.tax_calc_kind = v; markDirty(); } });
    const taxAmtF = field.number({ name: `tax_amount_${i}`, value: l.tax_amount ?? 0, money: true, min: 0, max: 99999999, small: true, size: 'xs', placeholder: '税額', onInput: (v) => { l.tax_amount = v; markDirty(); } });
    const taxF = field.select({
      name: `tax_code_${i}`, options: store.taxCodeOptions({ includeValue: l.tax_code }), value: l.tax_code, placeholder: 'なし', small: true, size: 'sm',
      onChange: (v) => {
        // 税計算区分の自動昇格（NA → SEPARATE）は「税区分が空から新たに設定されたとき」だけ行う。
        // エンジンが生成した仮払消費税行（tax_code あり・tax_calc_kind=NA。SPEC 7.2）の税区分を別の税区分へ直しただけなら維持する
        const hadTax = !!l.tax_code;
        l.tax_code = v;
        if (!v) { l.tax_calc_kind = 'NA'; kindF.value = 'NA'; l.tax_amount = 0; taxAmtF.value = 0; }
        else if (!hadTax && l.tax_calc_kind === 'NA') { l.tax_calc_kind = 'SEPARATE'; kindF.value = 'SEPARATE'; }
        kindF.setDisabled(!v); taxAmtF.setDisabled(!v);
        markDirty();
      },
    });
    kindF.setDisabled(!l.tax_code);
    taxAmtF.setDisabled(!l.tax_code);
    const amtF = field.number({ name: `amount_${i}`, value: l.amount, money: true, min: 1, max: 99999999, required: true, small: true, size: 'sm', onInput: (v) => { l.amount = v; markDirty(); recalc(); } });
    // 摘要は幅クラスを付けず（width:100%）残り幅を使う。潰れないよう最小幅だけ el.style で与える（CSP 上 style 属性は不可だが style.prop は可）
    const descF = field.text({ name: `description_${i}`, value: l.description ?? '', maxlength: 200, small: true, placeholder: `行 ${i + 1} の摘要`, onInput: (v) => { l.description = v; markDirty(); } });
    descF.input.style.minWidth = '120px';
    const delBtn = button('削除', { kind: 'danger-outline', size: 'xs', title: `行 ${i + 1} を削除`, onClick: () => { state.lines.splice(i, 1); markDirty(); rebuild(); recalc(); } });

    state.rows[i] = { side: sideF, account_code: accF, department_id: deptF, partner_user_id: partnerUserF, partner_name: partnerNameF, tax_code: taxF, tax_calc_kind: kindF, tax_amount: taxAmtF, amount: amtF, description: descF };
    return el('tr', { dataset: { lineIndex: i } },
      el('td', sideF.el),
      el('td', accF.el),
      el('td', deptF.el),
      el('td', el('div', { class: 'stack-sm' }, partnerUserF.el, partnerNameF.el)),
      el('td', el('div', { class: 'stack-sm' }, taxF.el, kindF.el, taxAmtF.el)),
      el('td', { class: 'num' }, amtF.el),
      el('td', descF.el),
      el('td', { class: 'cell-actions' }, delBtn));
  }

  /** 貸借合計を再計算して表示・確定ボタンの活性を更新 */
  function recalc() {
    if (!state.totals) return;
    if (state.entry.status !== 'DRAFT') return;
    const t = sumLines(state.lines);
    state.totals.update(t);
    if (state.confirmBtn) {
      const disabled = t.difference !== 0 || t.debit === 0 || state.lines.length === 0;
      state.confirmBtn.disabled = disabled;
      state.confirmBtn.dataset.keepDisabled = disabled ? '1' : '0';
      state.confirmBtn.title = disabled ? '借方合計と貸方合計が一致し、行が 1 行以上あるときに確定できます' : '';
    }
  }

  /**
   * 422 details を行のセル / ヘッダ項目へ振り分ける。
   * @param {import('../core/api.js').ApiError} err
   * @returns {string[]} 紐付かなかったメッセージ
   */
  function applyErrors(err) {
    const rest = [];
    for (const [path, msgs] of err.fieldErrors()) {
      const m = /^lines\.(\d+)\.(\w+)$/.exec(path);
      const msg = msgs.join(' / ');
      if (m && state.rows[Number(m[1])] && state.rows[Number(m[1])][m[2]]) { state.rows[Number(m[1])][m[2]].setError(msg); continue; }
      if (path === 'entry_date' && state.header.entry_date) { state.header.entry_date.setError(msg); continue; }
      if (path === 'description' && state.header.description) { state.header.description.setError(msg); continue; }
      rest.push(path ? `${path}: ${msg}` : msg);
    }
    return rest;
  }

  /* ---------------- 操作 ---------------- */

  /** PUT /journals/:id（全行置換）。成功時は state を更新して応答を返す */
  async function save() {
    const body = {
      version: state.entry.version,
      entry_date: state.header.entry_date ? state.header.entry_date.value : state.entry.entry_date,
      description: state.header.description ? state.header.description.value : state.entry.description,
      lines: state.lines.map(toPayload),
    };
    const res = await app.api.put(`/journals/${id}`, body);
    setEntry(res);
    return res;
  }

  async function onSave() {
    try {
      await save();
      toast('保存しました', 'success');
      draw();
    } catch (e) {
      if (e && e.isStale) { await load(); return; }
      if (e && e.isValidation) {
        const rest = applyErrors(e);
        e.handled = true;
        toast([e.message, ...rest].join('\n'), 'error');
        return;
      }
      handleApiError(e);
    }
  }

  async function onConfirm() {
    const e = state.entry;
    const t = sumLines(state.lines);
    if (t.difference !== 0) { toast('借方合計と貸方合計が一致していません', 'warn'); return; }
    const after = e.event === 'PAYMENT' ? REPORT_STATUS.PAID : REPORT_STATUS.JOURNALIZED;
    const msg = state.dirty
      ? `未保存の変更があります。保存してから確定します。仕訳番号が採番され、申請は「${after}」になります。よろしいですか？`
      : `この仕訳を確定します。仕訳番号が採番され、申請は「${after}」になります。よろしいですか？`;
    if (!(await confirm(msg, { okLabel: state.dirty ? '保存して確定' : '確定' }))) return;
    try {
      if (state.dirty) await save();
      const res = await app.api.post(`/journals/${id}/confirm`, { version: state.entry.version });
      setEntry(res);
      let done = `確定しました（${res.entry_no ?? ''}）`;
      if (res.event === 'APPROVAL' && res.report && res.report.status === 'PAID') done += '。立替払いの明細が無いため、申請は支払済になりました';
      else if (res.report && res.report.status) done += `。申請は「${labelOf(REPORT_STATUS, res.report.status)}」になりました`;
      toast(done, 'success');
      draw();
    } catch (err) {
      if (err && err.isStale) { await load(); return; }
      if (err && err.isValidation) {
        const rest = applyErrors(err);
        err.handled = true;
        toast([err.message, ...rest].join('\n'), 'error');
        recalc();
        return;
      }
      handleApiError(err);
    }
  }

  async function onDiscard() {
    const e = state.entry;
    if (!(await confirm(`下書き（#${e.id}）を破棄します。この操作は取り消せません。よろしいですか？`, { okLabel: '破棄', danger: true }))) return;
    try {
      await app.api.del(`/journals/${id}`, { body: { version: e.version } });
      toast('仕訳を破棄しました', 'success');
      app.navigate(buildHash('/accounting', { tab: e.event === 'PAYMENT' ? 'payment' : 'pending' }));
    } catch (err) {
      if (err && err.isStale) { await load(); return; }
      handleApiError(err);
    }
  }

  async function onCancel() {
    const e = state.entry;
    const reason = await promptText({
      title: '確定取消',
      message: `${e.entry_no} を取り消します。仕訳番号は保持され（欠番になりません）、申請は「${rollbackTarget(e.event)}」に戻ります。${e.event === 'APPROVAL' ? '\n支払仕訳が確定済の場合は、先に支払仕訳を取り消してください。' : ''}`,
      label: '取消理由（必須）', required: true, okLabel: '確定取消', danger: true,
    });
    if (reason === null) return;
    try {
      const res = await app.api.post(`/journals/${id}/cancel`, { version: e.version, reason });
      setEntry(res);
      toast(`確定取消しました。申請は「${labelOf(REPORT_STATUS, res.report && res.report.status)}」に戻りました`, 'success');
      draw();
    } catch (err) {
      if (err && err.isStale) { await load(); return; }
      handleApiError(err);
    }
  }

  function onReverse() {
    const e = state.entry;
    const dF = field.date({ name: 'entry_date', label: '反対仕訳の計上日', value: todayInputDate(), required: true });
    const rF = field.textarea({ name: 'reason', label: '理由（必須）', required: true, rows: 3, maxlength: 500 });
    const form = createForm({ fields: [dF, rF] });
    modal({
      title: '反対仕訳',
      body: el('div', { class: 'stack' },
        el('div', { class: 'modal-message' }, `${e.entry_no} の全行の借方・貸方を反転した仕訳を確定済で作成し、元仕訳を「反対仕訳済」にします。申請は「${rollbackTarget(e.event)}」に戻ります。反対仕訳は CSV に通常行として出力されます（会計ソフト側で赤伝として取り込みます）。`),
        form.el),
      actions: [
        { label: 'キャンセル' },
        {
          label: '反対仕訳', kind: 'danger',
          onClick: async ({ close }) => {
            form.clearErrors();
            let ok = true;
            if (!dF.value) { dF.setError('計上日を入力してください'); ok = false; }
            if (!String(rF.value ?? '').trim()) { rF.setError('理由を入力してください'); ok = false; }
            if (!ok) return;
            try {
              const res = await app.api.post(`/journals/${id}/reverse`, { version: e.version, entry_date: dF.value, reason: String(rF.value).trim() });
              close(res);
              toast(`反対仕訳 ${res.entry_no ?? ''} を作成しました`, 'success');
              app.navigate(`#/accounting/journals/${res.id}`);
            } catch (err) {
              if (err && err.isStale) { close(); await load(); return; }
              handleApiError(err, { form });
            }
          },
        },
      ],
    });
  }

  await load();
}
