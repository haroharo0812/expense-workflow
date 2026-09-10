/**
 * 経理画面の共通部品（F2 所有）。accounting.js / accounting-journal.js から import する。
 *
 * - entryTitle(entry)            仕訳番号（DRAFT は「(下書き #id)」）
 * - journalLinesTable(lines)     仕訳行の表示テーブル（プレビュー・詳細で共用）
 * - totalsBlock(totals)          借方合計 / 貸方合計 / 差額 の表示（update(totals) で更新）
 * - unbalancedDetails(err)       422 JOURNAL_UNBALANCED / NO_TARGET_LINES / TAX_ACCOUNT_MISSING の details 表示
 * - isEngineError(err)           上記 3 コードの 422 か
 * - loadTemplates(app, event)    仕訳テンプレート一覧（event 一致・有効のみ。既定を先頭）
 *
 * B2 の応答形（docs/dev/API_SHAPES.md B2 節）に合わせる。トップレベルで document / window に触らない。
 */
import { el, table, banner, labelOf, fmtMoney, fmtPercent, SIDE, TAX_CALC_KIND } from '../core/ui.js';

/** プレビュー・生成で 422 として返る仕訳エンジンのエラーコード */
const ENGINE_ERROR_CODES = new Set(['JOURNAL_UNBALANCED', 'NO_TARGET_LINES', 'TAX_ACCOUNT_MISSING']);

/**
 * 数値化（null / 不正は 0）。
 * @param {any} v
 * @returns {number}
 */
export function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * 仕訳の表示名。確定済は entry_no、下書きは「(下書き #id)」。
 * @param {{ id: number, entry_no?: string|null }} e
 * @returns {string}
 */
export function entryTitle(e) {
  if (!e) return '';
  return e.entry_no ? String(e.entry_no) : `(下書き #${e.id})`;
}

function dash() {
  return el('span', { class: 'muted' }, '—');
}

/**
 * 仕訳行の表示テーブル（借方 / 貸方を別列に出す）。
 * @param {Array<object>} lines B2 の lines（seq, side, account_code, account_name, department_name, partner_name, tax_code, tax_rate, tax_amount, tax_calc_kind, amount, description）
 * @param {{ compact?: boolean, empty?: string }} [opts]
 * @returns {HTMLElement} .table-wrap（.update(rows) 可）
 */
export function journalLinesTable(lines, { compact = false, empty = '仕訳行はありません' } = {}) {
  return table({
    compact,
    columns: [
      { label: '行', num: true, render: (l, i) => String(l.seq ?? i + 1) },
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
    ],
    rows: Array.isArray(lines) ? lines : [],
    empty,
  });
}

/**
 * 借方合計 / 貸方合計 / 差額 の表示ブロック。
 * @param {{ debit?: number, credit?: number, difference?: number, total_debit?: number, total_credit?: number }} [totals]
 * @returns {HTMLElement & { update: (t: object) => void, balanced: boolean }}
 */
export function totalsBlock(totals) {
  const dv = el('span', { class: 'totals-value' });
  const cv = el('span', { class: 'totals-value' });
  const df = el('span', { class: 'totals-value' });
  const item = (label, valueEl) => el('div', { class: 'totals-item' }, el('span', { class: 'totals-label' }, label), valueEl);
  const root = el('div', { class: 'totals', role: 'status' }, item('借方合計', dv), item('貸方合計', cv), item('差額（借方 − 貸方）', df));
  root.balanced = true;
  root.update = (t) => {
    const d = num(t && (t.debit ?? t.total_debit));
    const c = num(t && (t.credit ?? t.total_credit));
    const diff = t && t.difference !== undefined && t.difference !== null ? num(t.difference) : d - c;
    dv.textContent = fmtMoney(d);
    cv.textContent = fmtMoney(c);
    df.textContent = diff === 0 ? '0（一致）' : `${fmtMoney(diff)}（不一致）`;
    df.classList.toggle('is-balanced', diff === 0);
    df.classList.toggle('is-unbalanced', diff !== 0);
    root.balanced = diff === 0;
    root.dataset.balanced = diff === 0 ? '1' : '0';
  };
  root.update(totals || {});
  return root;
}

/**
 * 仕訳エンジン由来の 422 か（JOURNAL_UNBALANCED / NO_TARGET_LINES / TAX_ACCOUNT_MISSING）。
 * @param {any} err
 * @returns {boolean}
 */
export function isEngineError(err) {
  return !!(err && err.name === 'ApiError' && err.status === 422 && ENGINE_ERROR_CODES.has(err.code));
}

/**
 * 仕訳エンジンの 422 details を表示する要素群（バナー + ヒント + 内訳 + 生成行 + 合計）。
 * @param {import('../core/api.js').ApiError} err
 * @returns {HTMLElement}
 */
export function unbalancedDetails(err) {
  const d = err && err.details && typeof err.details === 'object' && !Array.isArray(err.details) ? err.details : {};
  const title = err.code === 'JOURNAL_UNBALANCED' ? '貸借が一致しません'
    : err.code === 'NO_TARGET_LINES' ? '対象となる明細がありません'
      : err.code === 'TAX_ACCOUNT_MISSING' ? '仮払消費税科目が未設定です' : '仕訳を生成できません';
  const parts = [banner({ kind: 'error', title, body: el('div', err.message || '') })];

  if (Array.isArray(d.hints) && d.hints.length) {
    parts.push(el('div', el('div', { class: 'field-label' }, 'ヒント'), el('ul', { class: 'help-list' }, d.hints.map((h) => el('li', String(h))))));
  }
  const unc = d.uncovered_lines && typeof d.uncovered_lines === 'object' ? d.uncovered_lines : null;
  if (unc && ((Array.isArray(unc.DR) && unc.DR.length) || (Array.isArray(unc.CR) && unc.CR.length))) {
    const fmt = (a) => (Array.isArray(a) && a.length ? a.join(', ') : 'なし');
    parts.push(el('div', { class: 'text-sm' }, `採用された行ルールが 0 件だった明細 seq — 借方側: ${fmt(unc.DR)} / 貸方側: ${fmt(unc.CR)}`));
  }
  if (d.rule_seq !== undefined || d.tax_code !== undefined) {
    const seqs = Array.isArray(d.line_seqs) && d.line_seqs.length ? `、対象明細 seq: ${d.line_seqs.join(', ')}` : '';
    parts.push(el('div', { class: 'text-sm' }, `行ルール ${d.rule_seq ?? '—'} / 税区分 ${d.tax_code ?? '—'}${seqs}。管理 > 税区分 で仮払消費税科目を設定してください`));
  }
  if (Array.isArray(d.breakdown) && d.breakdown.length) {
    parts.push(el('div', el('div', { class: 'field-label' }, '科目 × 税区分別の差額内訳'),
      table({
        compact: true,
        columns: [
          { label: '科目', render: (b) => `${b.account_code ?? ''} ${b.account_name ?? ''}`.trim() },
          { label: '税区分', render: (b) => b.tax_code || dash() },
          { label: '借方', num: true, render: (b) => fmtMoney(b.debit ?? 0) },
          { label: '貸方', num: true, render: (b) => fmtMoney(b.credit ?? 0) },
          { label: '差額', num: true, render: (b) => el('span', { class: num(b.difference) === 0 ? '' : 'text-danger' }, fmtMoney(b.difference ?? 0)) },
        ],
        rows: d.breakdown,
      })));
  }
  if (Array.isArray(d.lines) && d.lines.length) {
    parts.push(el('div', el('div', { class: 'field-label' }, '生成された行（保存されていません）'), journalLinesTable(d.lines, { compact: true })));
  }
  if (d.total_debit !== undefined || d.total_credit !== undefined) {
    parts.push(totalsBlock({ debit: d.total_debit, credit: d.total_credit, difference: d.difference }));
  }
  return el('div', { class: 'stack' }, parts);
}

/**
 * 仕訳テンプレートの一覧を取得する（event 一致かつ有効のみ。既定（is_default=1）を先頭に並べる）。
 *
 * 取得元の優先順位（ACCOUNTING 権限で使える API が SPEC 8 章に無いため、順に試す。INTEGRATION_NOTES.md 参照）:
 *   1. app.masters.journal_templates（GET /masters に含まれていれば）
 *   2. GET /journals/templates?event=（B2 への追加依頼。未提供なら 404）
 *   3. GET /admin/journal-templates?event=&is_active=1（ADMIN ロールも持つユーザーのみ）
 * @param {object} app ctx.app
 * @param {'APPROVAL'|'PAYMENT'} event
 * @returns {Promise<Array<{ id: number, code: string, name: string, event: string, tax_mode: string, entry_date_source: string, is_default: number, is_active?: number }>>}
 * @throws {Error} いずれの取得元も使えないとき（メッセージは日本語）
 */
export async function loadTemplates(app, event) {
  const pickList = (r) => (Array.isArray(r) ? r : (r && Array.isArray(r.items) ? r.items : (r && Array.isArray(r.journal_templates) ? r.journal_templates : null)));
  const tryGet = async (path, query) => {
    try {
      return pickList(await app.api.get(path, query));
    } catch (e) {
      if (e && e.name === 'ApiError' && (e.status === 404 || e.status === 403 || e.status === 405)) { e.handled = true; return null; }
      throw e;
    }
  };
  let list = null;
  const m = app.masters;
  if (m && Array.isArray(m.journal_templates)) list = m.journal_templates;
  if (!list) list = await tryGet('/journals/templates', { event });
  if (!list && app.hasRole && app.hasRole('ADMIN')) list = await tryGet('/admin/journal-templates', { event, is_active: 1, limit: 500 });
  if (!list) {
    throw new Error('仕訳テンプレートの一覧を取得できません（経理権限で参照できる API が未提供です。管理者に連絡してください）');
  }
  const active = (t) => t.is_active === undefined || t.is_active === null || Number(t.is_active) === 1;
  return list
    .filter((t) => t && t.event === event && active(t))
    .sort((a, b) => (Number(b.is_default) || 0) - (Number(a.is_default) || 0) || String(a.code).localeCompare(String(b.code)));
}
