/**
 * 申請画面の共通ヘルパ（F1 所有）。reports-list / reports-edit / reports-detail から import する。
 *
 * - 税額の自動計算（サーバ src/util.js の calcTax と同じ規則: FLOOR / ROUND + 控除割合。SPEC 4.3）
 * - 経過措置税区分の提案（適格請求書なし × 課税 → deductible_rate 80/50・期間一致。SPEC 4.3）
 * - 承認ルートプレビュー → 提出 の共通フロー（POST /reports/:id/preview-route → モーダル → POST /reports/:id/submit）
 * - 状態バナー（差戻し / 取下げ / 却下）、履歴タイムライン、明細テーブル（詳細表示用）、支払要否の表示文言
 *
 * 規約: モジュールのトップレベルで document / window に触らない。style 属性は書かない。
 */
import {
  el, badge, badgeText, banner, field, fmtDateTime, fmtMoney, labelOf, modal, table,
  actorLabel, HISTORY_ACTION, SKIP_REASON, REPORT_STATUS,
} from '../core/ui.js';
import * as store from '../core/store.js';

/* ============================================================
   税額計算・税区分の提案
   ============================================================ */

/**
 * 税額の自動計算（サーバと同じ規則）。
 *   n = amount × rate, d = 100 + rate。FLOOR = trunc(n / d)、ROUND = trunc((2n + d) / (2d))。
 *   deductible_rate < 100 なら同じ丸めで × deductible_rate ÷ 100。
 * @param {number} amount 税込金額（整数）
 * @param {number} rate 税率（百分率整数）
 * @param {number} [deductibleRate] 仕入税額控除割合（100 / 80 / 50 / 0）
 * @param {'FLOOR'|'ROUND'} [rounding]
 * @returns {number}
 */
export function calcTaxClient(amount, rate, deductibleRate = 100, rounding = 'FLOOR') {
  if (!Number.isInteger(amount) || !Number.isInteger(rate) || rate <= 0) return 0;
  const useRound = rounding === 'ROUND';
  const div = (n, d) => (useRound ? Math.trunc((2 * n + d) / (2 * d)) : Math.trunc(n / d));
  let tax = div(amount * rate, 100 + rate);
  if (Number.isInteger(deductibleRate) && deductibleRate < 100) tax = div(tax * deductibleRate, 100);
  return tax;
}

/** 現在の設定の丸め方式（FLOOR 既定） */
export function taxRounding() {
  return store.settings().tax_rounding === 'ROUND' ? 'ROUND' : 'FLOOR';
}

/**
 * 税区分コードと金額から自動計算税額を求める（マスタに無い税区分は 0）。
 * @param {number|null} amount
 * @param {string|null} taxCode
 * @returns {number}
 */
export function autoTaxFor(amount, taxCode) {
  const tc = store.taxCode(taxCode);
  if (!tc || amount === null || amount === undefined || Number.isNaN(amount)) return 0;
  return calcTaxClient(Number(amount), Number(tc.rate), Number(tc.deductible_rate ?? 100), taxRounding());
}

/**
 * 税区分が日付に対して有効期間内か。
 * @param {{ valid_from?: string|null, valid_to?: string|null }} tc
 * @param {string} date 'YYYY-MM-DD'
 */
export function isTaxCodeValidOn(tc, date) {
  if (!tc || !date) return true;
  if (tc.valid_from && date < tc.valid_from) return false;
  if (tc.valid_to && date > tc.valid_to) return false;
  return true;
}

/**
 * 経過措置の税区分を提案する（適格請求書なしのとき）。
 * 現在の税区分と同じ税率で deductible_rate が 80 / 50 かつ日付が有効期間内のものを返す（複数なら控除割合の大きい順）。
 * app_settings.small_amount_special=1 かつ amount < 10000 のときは提案しない（控除 100% のまま）。
 * @param {string|null} currentCode
 * @param {string} expenseDate
 * @param {number|null} amount
 * @returns {string|null} 提案する税区分コード（無ければ null）
 */
export function suggestTransitionalTaxCode(currentCode, expenseDate, amount) {
  const cur = store.taxCode(currentCode);
  if (!cur || Number(cur.rate) <= 0) return null;
  const s = store.settings();
  if (Number(s.small_amount_special) === 1 && amount !== null && amount !== undefined && !Number.isNaN(amount) && Number(amount) < 10000) return null;
  const date = expenseDate || '';
  const list = (store.getMasters().tax_codes || [])
    .filter((t) => Number(t.rate) === Number(cur.rate) && [80, 50].includes(Number(t.deductible_rate)) && isTaxCodeValidOn(t, date))
    .sort((a, b) => Number(b.deductible_rate) - Number(a.deductible_rate) || Number(a.sort_order ?? 0) - Number(b.sort_order ?? 0));
  return list.length ? list[0].code : null;
}

/* ============================================================
   表示部品
   ============================================================ */

/**
 * 申請番号の表示（未採番は muted）。
 * @param {{ report_no?: string|null }} report
 */
export function reportNoEl(report) {
  return report && report.report_no ? el('span', { class: 'mono' }, report.report_no) : el('span', { class: 'muted' }, '未採番');
}

/**
 * 支払要否の表示文言。
 * @param {{ requires_payment?: number, reimburse_amount?: number }} report
 */
export function paymentLabel(report) {
  if (!report) return '';
  return Number(report.requires_payment) === 1 ? `あり（立替払い ${fmtMoney(report.reimburse_amount)} 円）` : 'なし';
}

/**
 * 状態に応じた上部バナー（差戻し / 取下げ / 却下）。該当しなければ null。
 * @param {object} report GET /reports/:id の応答
 * @param {{ actions?: HTMLElement[] }} [opts]
 * @returns {HTMLElement|null}
 */
export function statusBanner(report, { actions } = {}) {
  if (!report) return null;
  const lastOf = (action) => {
    const list = (report.history || []).filter((h) => h.action === action);
    return list.length ? list[list.length - 1] : null;
  };
  const meta = (h, stepName) => [stepName, actorLabel(h) || 'システム', fmtDateTime(h.created_at)].filter(Boolean).join(' ・ ');
  if (report.status === 'RETURNED') {
    const h = report.latest_return || lastOf('RETURN');
    return banner({
      kind: 'return', title: '差戻し',
      meta: h ? meta(h, h.step_name ?? stepNameOf(report, h)) : undefined,
      body: el('div', '内容を修正して再提出するか、取消してください。'),
      comment: h && h.comment ? h.comment : undefined,
      actions,
    });
  }
  if (report.status === 'WITHDRAWN') {
    const h = lastOf('WITHDRAW');
    return banner({
      kind: 'warn', title: '取下げ',
      meta: h ? meta(h, null) : undefined,
      body: el('div', '取り下げた申請です。内容を修正して再提出するか、取消してください。'),
      comment: h && h.comment ? h.comment : undefined,
      actions,
    });
  }
  if (report.status === 'REJECTED') {
    const h = lastOf('REJECT');
    return banner({
      kind: 'error', title: '却下',
      meta: h ? meta(h, stepNameOf(report, h)) : undefined,
      body: el('div', '却下された申請です。再申請する場合は「複製」で新しい下書きを作成してください。'),
      comment: h && h.comment ? h.comment : undefined,
      actions,
    });
  }
  return null;
}

/**
 * 履歴行の round / seq に対応するステップ名。
 * @param {object} report
 * @param {{ round?: number, seq?: number|null }} h
 */
export function stepNameOf(report, h) {
  if (!report || !h || h.seq === null || h.seq === undefined) return null;
  const t = (report.tasks || []).find((x) => Number(x.round) === Number(h.round) && Number(x.seq) === Number(h.seq));
  return t ? t.step_name : null;
}

const TIMELINE_CLASS = Object.freeze({
  APPROVE: 'tl-approve', AUTO_APPROVE: 'tl-approve', REJECT: 'tl-reject', RETURN: 'tl-return', SUBMIT: 'tl-submit', RESUBMIT: 'tl-submit',
  JOURNALIZE: 'tl-journal', PAY: 'tl-journal', AUTO_PAID: 'tl-journal', CANCEL_JOURNAL: 'tl-journal', REVERSE_JOURNAL: 'tl-journal',
});

/**
 * 履歴タイムライン（時系列順。差戻し理由と再提出コメントが並んで見える）。
 * @param {object} report GET /reports/:id の応答（history / tasks を使う）
 * @returns {HTMLElement} ul.timeline（履歴が無ければ空状態の div）
 */
export function historyTimeline(report) {
  const history = Array.isArray(report && report.history) ? report.history : [];
  if (history.length === 0) return el('div', { class: 'muted text-sm' }, '履歴はありません');
  const ul = el('ul', { class: 'timeline' });
  for (const h of history) {
    const stepName = stepNameOf(report, h);
    const actionLabel = labelOf(HISTORY_ACTION, h.action) + (stepName ? `（${stepName}）` : '');
    const actor = actorLabel(h) || 'システム';
    const head = el('div', { class: 'timeline-head' },
      el('span', { class: 'timeline-action' }, actionLabel),
      el('span', actor),
      el('span', { class: 'timeline-time' }, fmtDateTime(h.created_at)),
      (h.action === 'RESUBMIT' || (h.action === 'SUBMIT' && Number(h.round) > 1)) && badgeText(`第 ${h.round} 回`, 'resubmit'));
    const li = el('li', { class: ['timeline-item', TIMELINE_CLASS[h.action]], dataset: { action: h.action } }, head);
    const d = h.detail && typeof h.detail === 'object' ? h.detail : null;
    if (d) {
      if (h.action === 'SKIP' && d.skip_reason) li.appendChild(el('div', { class: 'text-sm muted' }, `理由: ${labelOf(SKIP_REASON, d.skip_reason)}`));
      if (h.action === 'COPY_FROM') li.appendChild(el('div', { class: 'text-sm muted' }, `複製元: ${d.source_report_no || `#${d.source_report_id ?? ''}`}${d.source_status ? `（${labelOf(REPORT_STATUS, d.source_status)}）` : ''}`));
      if (h.action === 'RESUBMIT' && d.previous_status) li.appendChild(el('div', { class: 'text-sm muted' }, `再提出前の状態: ${labelOf(REPORT_STATUS, d.previous_status)}`));
      if ((h.action === 'SUBMIT' || h.action === 'RESUBMIT') && d.route_code) li.appendChild(el('div', { class: 'text-sm muted' }, `承認ルート: ${d.route_code}`));
    }
    if (h.comment) li.appendChild(el('div', { class: 'timeline-comment' }, h.comment));
    ul.appendChild(li);
  }
  return ul;
}

/**
 * 明細テーブル（詳細表示用。合計行付き）。無効化されたマスタは「（無効）」を付ける。
 * @param {object} report GET /reports/:id の応答
 * @returns {HTMLElement} .table-wrap
 */
export function linesTable(report) {
  const lines = Array.isArray(report && report.lines) ? report.lines : [];
  const inactive = (name, active) => (Number(active) === 0
    ? el('span', name, el('span', { class: 'text-danger text-sm' }, '（無効）'))
    : name);
  const gross = lines.reduce((s, l) => s + Number(l.amount || 0), 0);
  const tax = lines.reduce((s, l) => s + Number(l.tax_amount || 0), 0);
  return table({
    compact: true,
    columns: [
      { key: 'seq', label: '#', num: true, className: 'cell-muted' },
      { key: 'expense_date', label: '日付', date: true },
      { label: '経費区分', render: (l) => inactive(l.category_name ?? store.categoryName(l.category_id), l.category_is_active) },
      { label: '支払方法', render: (l) => inactive(l.payment_method_name ?? store.paymentMethodName(l.payment_method_id), l.payment_method_is_active) },
      { label: '税区分', render: (l) => el('span', inactive(l.tax_code_name ?? store.taxCodeName(l.tax_code), l.tax_code_is_active), Number(l.tax_amount_is_manual) === 1 && el('span', { class: 'text-sm muted' }, '（税額手入力）')) },
      { label: '負担部門', render: (l) => l.department_name ?? store.departmentName(l.department_id) ?? '' },
      { key: 'amount', label: '金額（税込）', num: true, money: true },
      { key: 'tax_amount', label: '税額', num: true, money: true },
      { label: '税抜', num: true, render: (l) => fmtMoney(l.net_amount ?? (Number(l.amount) - Number(l.tax_amount))) },
      { label: '適格', center: true, render: (l) => (Number(l.has_qualified_invoice) === 0 ? el('span', { class: 'muted' }, '—') : '○') },
      { key: 'payee', label: '支払先', className: 'wrap' },
      { key: 'description', label: '摘要', className: 'wrap' },
      { label: 'インボイス登録番号', render: (l) => (l.invoice_no ? el('span', { class: 'mono' }, l.invoice_no) : el('span', { class: 'muted' }, '—')) },
    ],
    rows: lines,
    empty: '明細はありません',
    footer: [
      { label: '合計', colspan: 6 },
      { label: fmtMoney(gross), num: true, className: 'table-total' },
      { label: fmtMoney(tax), num: true },
      { label: fmtMoney(gross - tax), num: true },
      { label: '', colspan: 4 },
    ],
  });
}

/**
 * 候補者名の表示（プレビュー用。委任先は「（代理人）」、無効ユーザーは打消し線）。
 * @param {{ name?: string, user_id?: number, is_delegate?: number, is_active?: number }} c
 */
function previewCandidate(c) {
  const inactive = Number(c.is_active) === 0;
  return el('span', { class: [inactive && 'candidate-inactive', c.is_delegate && 'candidate-delegate'] },
    `${c.name ?? `#${c.user_id ?? ''}`}${c.is_delegate ? '（代理人）' : ''}${inactive ? '（無効）' : ''}`);
}

/**
 * ルートプレビュー（POST /reports/:id/preview-route の応答）の表示本体。
 * @param {{ matched_route: object|null, by_default: boolean, steps: object[], warnings: object[], errors: object[] }} preview
 * @returns {HTMLElement}
 */
export function routePreviewBody(preview) {
  const p = preview || {};
  const errors = Array.isArray(p.errors) ? p.errors : [];
  const warnings = Array.isArray(p.warnings) ? p.warnings : [];
  const steps = Array.isArray(p.steps) ? p.steps : [];
  const r = p.matched_route;
  const wrap = el('div', { class: 'stack-sm' });
  wrap.appendChild(el('div', { class: 'row' },
    el('span', { class: 'text-strong' }, '承認ルート:'),
    r ? el('span', `${r.name}（${r.code}）`) : el('span', { class: 'text-danger' }, '適用できるルートがありません'),
    p.by_default && r ? badgeText('既定ルート', 'muted') : null));
  if (errors.length) {
    wrap.appendChild(banner({ kind: 'error', title: '提出できません', body: el('ul', { class: 'help-list' }, errors.map((e) => el('li', e.message))) }));
  }
  if (warnings.length) {
    wrap.appendChild(banner({ kind: 'warn', body: el('ul', { class: 'help-list' }, warnings.map((w) => el('li', w.message))) }));
  }
  if (steps.length) {
    wrap.appendChild(table({
      compact: true,
      columns: [
        { key: 'seq', label: '順', num: true },
        { label: 'ステップ', render: (s) => el('span', s.step_name, s.mode === 'ALL' && el('span', ' ', badgeText('全員承認', 'info'))) },
        {
          label: '承認者（予定）',
          className: 'wrap',
          render: (s) => {
            if (s.status === 'SKIPPED') return el('span', { class: 'muted' }, `スキップ予定（${labelOf(SKIP_REASON, s.skip_reason)}）`);
            if (s.status === 'ERROR') return el('span', { class: 'text-danger' }, '承認者なし（提出エラー）');
            const cands = Array.isArray(s.candidates) ? s.candidates : [];
            if (!cands.length) return el('span', { class: 'muted' }, '—');
            const span = el('span');
            cands.forEach((c, i) => { if (i > 0) span.appendChild(el('span', '、')); span.appendChild(previewCandidate(c)); });
            return span;
          },
        },
      ],
      rows: steps,
      rowClass: (s) => (s.status === 'SKIPPED' ? 'row-muted' : null),
    }));
  } else if (!errors.length) {
    wrap.appendChild(el('div', { class: 'muted text-sm' }, '承認ステップはありません（提出と同時に承認済になります）'));
  }
  return wrap;
}

/**
 * 承認ルートのプレビューを表示して提出（再提出）する共通フロー。
 * 1. POST /reports/:id/preview-route → 2. モーダルで ルート名・各ステップの候補者・スキップ予定 を確認 → 3. POST /reports/:id/submit
 *
 * @param {{ app: object, report: { id: number, version: number, round?: number }, initialComment?: string }} o
 * @returns {Promise<{ ok: true, report: object } | { ok: false, stale: boolean } | null>} null = キャンセル
 */
export async function runSubmitFlow({ app, report, initialComment = '' }) {
  const { api } = app;
  const preview = await api.post(`/reports/${report.id}/preview-route`);
  const isResubmit = Number(report.round ?? 0) >= 1;
  const label = isResubmit ? '再提出' : '提出';
  const canSubmit = !(Array.isArray(preview.errors) && preview.errors.length);
  const commentF = field.textarea({
    name: 'comment', label: isResubmit ? '再提出コメント（任意。履歴に記録されます）' : 'コメント（任意。履歴に記録されます）',
    value: initialComment, rows: 2, maxlength: 1000,
  });
  return new Promise((resolve) => {
    let result = null;
    modal({
      title: `承認ルートの確認（${label}）`,
      size: 'md',
      body: el('div', { class: 'stack' }, routePreviewBody(preview), commentF.el),
      actions: [
        { label: 'キャンセル', kind: 'secondary', onClick: ({ close }) => close(null) },
        {
          label, kind: 'primary', disabled: !canSubmit,
          onClick: async ({ close }) => {
            const comment = String(commentF.value ?? '').trim();
            try {
              const d = await api.post(`/reports/${report.id}/submit`, { version: report.version, comment: comment || undefined });
              result = { ok: true, report: d };
              close(result);
            } catch (e) {
              if (e && e.isStale) { result = { ok: false, stale: true }; close(result); return; }
              throw e; // 422 等はモーダルを開いたままトースト表示（modal が reportError する）
            }
          },
        },
      ],
      onClose: () => resolve(result),
    });
  });
}

/** 申請状態バッジ（report.status） */
export function statusBadge(report) {
  return badge(report.status, 'report');
}
