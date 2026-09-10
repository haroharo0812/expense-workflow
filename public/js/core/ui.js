/**
 * 共通 UI 部品（F0 所有）
 *
 * - DOM 生成: el() / append() / clear() / esc()（textContent ベース。innerHTML は使わない）
 * - 書式: fmtMoney（3 桁区切り）/ fmtDate（YYYY/MM/DD）/ fmtDateTime / parseMoney / toInputDate
 * - 表示名辞書: REPORT_STATUS / JOURNAL_STATUS / TASK_STATUS / SKIP_REASON / HISTORY_ACTION ほか（SPEC 5 章・7.3・6 章）
 * - 部品: table / field.* / createForm / modal / confirm / promptText / alertDialog / toast / badge /
 *         stepper / emptyState / loading / tabs / pagination / button / link / card / pageHeader / banner / kv / errorBlock
 *         closeAllModals()（画面遷移時に app.js が呼び、開いているモーダルをすべて閉じる）
 * - エラー表示: handleApiError(err, { form })（422 details をフォーム項目へ、残りはトースト）
 *
 * 規約: style 属性は書かない（CSP）。動的スタイルは classList のみ。
 *       モジュールのトップレベルでは document / window に触らない（各関数内でのみ触る）。
 */

/* ============================================================
   表示名辞書（SPEC 5 章 / 6 章 / 7 章）
   ============================================================ */

/** 申請状態 → 表示名（申請者視点。承認者画面のタブ名は「承認待ち」） */
export const REPORT_STATUS = Object.freeze({
  DRAFT: '下書き', PENDING: '承認中', RETURNED: '差戻し', WITHDRAWN: '取下げ', REJECTED: '却下',
  CANCELLED: '取消', APPROVED: '承認済', JOURNALIZED: '仕訳済', PAID: '支払済',
});
/** ダッシュボード等で並べる順 */
export const REPORT_STATUS_ORDER = Object.freeze(['DRAFT', 'PENDING', 'RETURNED', 'WITHDRAWN', 'REJECTED', 'CANCELLED', 'APPROVED', 'JOURNALIZED', 'PAID']);
/** 仕訳状態 → 表示名 */
export const JOURNAL_STATUS = Object.freeze({ DRAFT: '下書き', CONFIRMED: '確定', EXPORTED: '出力済', CANCELLED: '取消', REVERSED: '反対仕訳済' });
export const JOURNAL_STATUS_ORDER = Object.freeze(['DRAFT', 'CONFIRMED', 'EXPORTED', 'CANCELLED', 'REVERSED']);
/** 承認タスク状態 → 表示名 */
export const TASK_STATUS = Object.freeze({ PENDING: '承認待ち', APPROVED: '承認', REJECTED: '却下', RETURNED: '差戻し', SKIPPED: 'スキップ', CANCELLED: '取消' });
/** スキップ理由 */
export const SKIP_REASON = Object.freeze({ AMOUNT_BELOW: '金額基準未満', SELF: '申請者本人のため', NO_CANDIDATE: '候補者なし', SAME_APPROVER: '前ステップと同一承認者' });
/** 承認履歴 action */
export const HISTORY_ACTION = Object.freeze({
  SUBMIT: '提出', RESUBMIT: '再提出', APPROVE: '承認', REJECT: '却下', RETURN: '差戻し', WITHDRAW: '取下げ', CANCEL: '取消',
  SKIP: 'スキップ', AUTO_APPROVE: '自動承認', COPY_FROM: '複製', JOURNALIZE: '仕訳確定', PAY: '支払仕訳確定', AUTO_PAID: '支払不要',
  CANCEL_JOURNAL: '仕訳確定取消', REVERSE_JOURNAL: '反対仕訳',
});
/** 仕訳イベント */
export const JOURNAL_EVENT = Object.freeze({ APPROVAL: '承認仕訳', PAYMENT: '支払仕訳' });
/** CSV の伝票種別 */
export const JOURNAL_KIND = Object.freeze({ APPROVAL: '承認', PAYMENT: '支払', REVERSAL: '反対仕訳' });
/** 承認者種別 */
export const APPROVER_TYPE = Object.freeze({ DEPT_MANAGER: '申請部門の部門長', DEPT_MANAGER_OF: '指定部門の部門長', USER: '指定ユーザー', ROLE: '指定ロール保持者' });
export const STEP_MODE = Object.freeze({ ANY: 'いずれか1人', ALL: '全員' });
export const SELF_ACTION = Object.freeze({ SKIP: '本人を除外（空ならスキップ）', ALLOW: '本人承認を許可', ESCALATE: '本人を除外し上位部門長へ' });
export const ON_EMPTY = Object.freeze({ SKIP: 'スキップ', ERROR: '提出エラー' });
export const SETTLEMENT_TYPE = Object.freeze({ REIMBURSE: '立替払い（本人へ振込）', EXTERNAL: '外部決済（法人カード等）', NONE: '支払不要' });
export const ACCOUNT_KIND = Object.freeze({ ASSET: '資産', LIABILITY: '負債', EXPENSE: '費用', REVENUE: '収益', EQUITY: '純資産' });
export const TAX_MODE = Object.freeze({ EXCLUSIVE: '税抜経理', INCLUSIVE: '税込経理' });
export const ENTRY_DATE_SOURCE = Object.freeze({ APPROVED_AT: '承認日', LINE_DATE_MAX: '明細日付の最大', SUBMITTED_AT: '提出日', TODAY: '本日（生成時に指定）' });
export const ACCOUNT_SOURCE = Object.freeze({ FIXED: '固定科目', CATEGORY: '経費区分の科目', PAYMENT_METHOD: '支払方法の貸方科目', TAX: '税区分の仮払消費税科目' });
export const AMOUNT_SOURCE = Object.freeze({ GROSS: '税込', NET: '税抜', TAX: '消費税額' });
export const GROUP_BY = Object.freeze({ LINE: '明細', CATEGORY: '経費区分', PAYMENT_METHOD: '支払方法', TAX_CODE: '税区分', DEPARTMENT: '負担部門', REPORT: '申請' });
export const DEPARTMENT_SOURCE = Object.freeze({ APPLICANT: '申請部門', LINE: '明細の負担部門', FIXED: '固定', NONE: 'なし' });
export const TAX_CODE_SOURCE = Object.freeze({ LINE: '明細の税区分', NONE: 'なし（対象外）', FIXED: '固定' });
export const PARTNER_SOURCE = Object.freeze({ APPLICANT: '申請者', PAYEE: '明細の支払先', NONE: 'なし' });
export const TAX_CALC_KIND = Object.freeze({ SEPARATE: '別記', INCLUDED: '内税', NA: '対象外' });
export const SIDE = Object.freeze({ DR: '借方', CR: '貸方' });
export const TAX_ROUNDING = Object.freeze({ FLOOR: '切り捨て', ROUND: '四捨五入' });
/** 既定ロールの表示名（追加ロールは masters.roles を参照） */
export const ROLE_NAMES = Object.freeze({ ADMIN: '管理者', ACCOUNTING: '経理', EXECUTIVE: '役員' });
/** 監査ログ action */
export const AUDIT_ACTION = Object.freeze({
  LOGIN_OK: 'ログイン成功', LOGIN_FAIL: 'ログイン失敗', LOGIN_LOCKED: 'ログインロック', LOGOUT: 'ログアウト',
  PASSWORD_CHANGE: 'パスワード変更', PASSWORD_RESET: 'パスワード初期化',
  REPORT_CREATE: '申請作成', REPORT_UPDATE: '申請更新', REPORT_DELETE: '申請削除', REPORT_SUBMIT: '申請提出',
  REPORT_WITHDRAW: '申請取下げ', REPORT_CANCEL: '申請取消', REPORT_COPY: '申請複製',
  APPROVE: '承認', REJECT: '却下', RETURN: '差戻し',
  JOURNAL_GENERATE: '仕訳生成', JOURNAL_UPDATE: '仕訳更新', JOURNAL_CONFIRM: '仕訳確定', JOURNAL_CANCEL: '仕訳確定取消',
  JOURNAL_REVERSE: '反対仕訳', JOURNAL_DELETE: '仕訳破棄', JOURNAL_EXPORT: 'CSV出力',
  MASTER_CREATE: 'マスタ登録', MASTER_UPDATE: 'マスタ更新', MASTER_DISABLE: 'マスタ無効化',
  SETTINGS_UPDATE: '設定変更', BACKUP: 'バックアップ', ACCESS_DENIED: 'アクセス拒否',
});

const STATUS_DICTS = { report: REPORT_STATUS, journal: JOURNAL_STATUS, task: TASK_STATUS };

/**
 * 状態コードの表示名。
 * @param {'report'|'journal'|'task'} kind
 * @param {string} code
 */
export function statusLabel(kind, code) {
  const d = STATUS_DICTS[kind] || {};
  return d[code] ?? String(code ?? '');
}

/**
 * 任意の辞書から表示名を引く（無ければコードのまま）。
 * @param {Record<string,string>} dict
 * @param {string} code
 */
export function labelOf(dict, code) {
  if (code === null || code === undefined || code === '') return '';
  return (dict && dict[code]) ?? String(code);
}

/**
 * 辞書を select 用 options に変換する。
 * @param {Record<string,string>} dict
 * @param {{ withCode?: boolean }} [opts] withCode=true で「CODE 表示名」
 * @returns {{ value: string, label: string }[]}
 */
export function dictOptions(dict, { withCode = false } = {}) {
  return Object.entries(dict).map(([value, label]) => ({ value, label: withCode ? `${value} ${label}` : label }));
}

/* ============================================================
   DOM ユーティリティ
   ============================================================ */

const PROP_KEYS = new Set(['value', 'checked', 'disabled', 'hidden', 'selected', 'readOnly', 'required', 'indeterminate', 'multiple', 'htmlFor', 'tabIndex', 'defaultValue', 'open']);

function isAttrs(x) {
  return x !== null && typeof x === 'object' && !Array.isArray(x) && !(typeof Node !== 'undefined' && x instanceof Node);
}

/**
 * 要素を生成する（textContent ベース。文字列はテキストノードとして追加され HTML 解釈されない）。
 * @param {string} tag
 * @param {object} [attrs] class（文字列 or 配列）/ dataset / on: { click: fn } / text / その他は属性。value 等はプロパティ
 * @param {...any} children 文字列・数値・Node・配列（入れ子可）。null / undefined / false は無視
 * @returns {HTMLElement}
 * @example el('button', { class: ['btn', 'btn-primary'], on: { click: save } }, '保存')
 */
export function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  if (attrs !== undefined && !isAttrs(attrs)) {
    children.unshift(attrs);
    attrs = null;
  }
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class' || k === 'className') {
        const cls = Array.isArray(v) ? v.filter(Boolean).join(' ') : String(v);
        if (cls) node.className = cls;
      } else if (k === 'dataset') {
        for (const [dk, dv] of Object.entries(v)) if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
      } else if (k === 'on') {
        for (const [ev, fn] of Object.entries(v)) if (typeof fn === 'function') node.addEventListener(ev, fn);
      } else if (k === 'text') {
        node.textContent = String(v);
      } else if (k === 'style') {
        // CSP により style 属性は使えない。誤用を早期に検出する
        throw new Error('el(): style 属性は使用禁止です（classList または el.style.prop を使う）');
      } else if (PROP_KEYS.has(k)) {
        node[k] = v;
      } else if (v === true) {
        node.setAttribute(k, '');
      } else {
        node.setAttribute(k, String(v));
      }
    }
  }
  append(node, ...children);
  return node;
}

/**
 * 子要素を追加する（配列は再帰的に展開。文字列・数値はテキストノード）。
 * @param {Node} parent
 * @param {...any} children
 * @returns {Node} parent
 */
export function append(parent, ...children) {
  for (const c of children) {
    if (c === null || c === undefined || c === false || c === true) continue;
    if (Array.isArray(c)) { append(parent, ...c); continue; }
    if (typeof c === 'string' || typeof c === 'number') { parent.appendChild(document.createTextNode(String(c))); continue; }
    if (c instanceof Node) { parent.appendChild(c); continue; }
    parent.appendChild(document.createTextNode(String(c)));
  }
  return parent;
}

/**
 * 子要素をすべて削除する。
 * @param {Node} node
 */
export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

/**
 * 子要素を差し替える（clear + append）。
 * @param {Node} node
 * @param {...any} children
 */
export function replace(node, ...children) {
  clear(node);
  return append(node, ...children);
}

/**
 * HTML エスケープ（innerHTML へ渡す文字列は必ずこれを通す。原則 el() を使い innerHTML は避ける）。
 * @param {any} s
 * @returns {string}
 */
export function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * デバウンス。
 * @param {Function} fn
 * @param {number} ms
 */
export function debounce(fn, ms = 300) {
  let t = null;
  return (...args) => {
    if (t) clearTimeout(t);
    t = setTimeout(() => { t = null; fn(...args); }, ms);
  };
}

/* ============================================================
   書式
   ============================================================ */

/**
 * 金額を 3 桁区切りにする（整数円）。null / '' は blank。
 * @param {number|string|null|undefined} v
 * @param {{ blank?: string }} [opts]
 * @returns {string} 例: 1234567 → '1,234,567'、-500 → '-500'
 */
export function fmtMoney(v, { blank = '' } = {}) {
  if (v === null || v === undefined || v === '') return blank;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/,/g, ''));
  if (!Number.isFinite(n)) return String(v);
  const neg = n < 0;
  const abs = Math.abs(Math.trunc(n));
  const s = String(abs).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (neg ? '-' : '') + s;
}

/** fmtMoney の別名（件数など金額以外の整数にも使う） */
export const fmtNumber = fmtMoney;

/**
 * 金額入力文字列を整数に変換する（カンマ・全角数字・空白を許容）。変換不能は NaN。
 * @param {string|number|null|undefined} s
 * @returns {number}
 */
export function parseMoney(s) {
  if (typeof s === 'number') return Number.isFinite(s) ? Math.trunc(s) : NaN;
  if (s === null || s === undefined) return NaN;
  let t = String(s).trim();
  if (t === '') return NaN;
  t = t.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[，,]/g, '')
    .replace(/[－ー−]/g, '-')
    .replace(/円|￥|¥|\s/g, '');
  if (!/^-?\d+$/.test(t)) return NaN;
  return Number(t);
}

/**
 * 日付を YYYY/MM/DD で表示する。'2026-09-05' / ISO 日時 / Date を受け付ける。
 * @param {string|Date|null|undefined} v
 * @returns {string}
 */
export function fmtDate(v) {
  if (v === null || v === undefined || v === '') return '';
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return '';
    return `${v.getFullYear()}/${pad2(v.getMonth() + 1)}/${pad2(v.getDate())}`;
  }
  const s = String(v);
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}/${m[2]}/${m[3]}`;
  const m2 = /^(\d{4})\/(\d{1,2})\/(\d{1,2})/.exec(s);
  if (m2) return `${m2[1]}/${pad2(m2[2])}/${pad2(m2[3])}`;
  return s;
}

/**
 * 日時を YYYY/MM/DD HH:mm で表示する（サーバの +09:00 文字列はタイムゾーン変換せず文字列のまま整形）。
 * @param {string|Date|null|undefined} v
 * @param {{ seconds?: boolean }} [opts]
 * @returns {string}
 */
export function fmtDateTime(v, { seconds = false } = {}) {
  if (v === null || v === undefined || v === '') return '';
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return '';
    const base = `${fmtDate(v)} ${pad2(v.getHours())}:${pad2(v.getMinutes())}`;
    return seconds ? `${base}:${pad2(v.getSeconds())}` : base;
  }
  const s = String(v);
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/.exec(s);
  if (m) {
    const base = `${m[1]}/${m[2]}/${m[3]} ${m[4]}:${m[5]}`;
    return seconds ? `${base}:${m[6] ?? '00'}` : base;
  }
  return fmtDate(s);
}

/**
 * <input type="date"> 用の YYYY-MM-DD へ変換する。
 * @param {string|Date|null|undefined} v
 * @returns {string}
 */
export function toInputDate(v) {
  if (v === null || v === undefined || v === '') return '';
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return '';
    return `${v.getFullYear()}-${pad2(v.getMonth() + 1)}-${pad2(v.getDate())}`;
  }
  const s = String(v);
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(s);
  if (m) return `${m[1]}-${pad2(m[2])}-${pad2(m[3])}`;
  return '';
}

/** 今日の日付（YYYY-MM-DD、ローカル） */
export function todayInputDate() {
  return toInputDate(new Date());
}

/**
 * 百分率表示。
 * @param {number|null|undefined} rate
 */
export function fmtPercent(rate) {
  if (rate === null || rate === undefined || rate === '') return '';
  return `${rate}%`;
}

function pad2(n) { return String(n).padStart(2, '0'); }

/* ============================================================
   基本部品: ボタン・リンク・バッジ・ローディング・空状態
   ============================================================ */

/**
 * ボタン。onClick が Promise を返す間は is-busy で二重押下を防ぐ。例外はトースト表示（err.handled=true なら出さない）。
 * @param {string} label
 * @param {{ kind?: 'primary'|'secondary'|'danger'|'danger-outline'|'ghost'|'link', size?: 'sm'|'xs', onClick?: (ev: MouseEvent) => any, type?: string, disabled?: boolean, title?: string, className?: string }} [opts]
 * @returns {HTMLButtonElement}
 */
export function button(label, { kind = 'secondary', size, onClick, type = 'button', disabled = false, title, className } = {}) {
  const cls = kind === 'link' ? ['btn-link'] : ['btn', `btn-${kind}`, size && `btn-${size}`];
  if (className) cls.push(className);
  const b = el('button', { type, class: cls, disabled, title }, label);
  if (onClick) {
    b.addEventListener('click', async (ev) => {
      if (b.disabled || b.classList.contains('is-busy')) return;
      let r;
      try {
        r = onClick(ev);
        if (r && typeof r.then === 'function') {
          setBusy(b, true);
          await r;
        }
      } catch (e) {
        reportError(e);
      } finally {
        if (r && typeof r.then === 'function') setBusy(b, false);
      }
    });
  }
  return b;
}

/**
 * ボタンの処理中表示を切り替える。
 * @param {HTMLButtonElement} b
 * @param {boolean} busy
 */
export function setBusy(b, busy) {
  if (!b) return;
  b.classList.toggle('is-busy', !!busy);
  b.disabled = !!busy || b.dataset.keepDisabled === '1';
}

/**
 * hash リンク。
 * @param {string} label
 * @param {string} hash 例: '#/reports/3'
 * @param {{ className?: string, title?: string }} [opts]
 */
export function link(label, hash, { className, title } = {}) {
  return el('a', { href: hash, class: className, title }, label);
}

/**
 * 状態バッジ。
 * @param {string} code 状態コード
 * @param {'report'|'journal'|'task'|'bool'|'info'|'ok'|'warn'|'danger'|'muted'} [kind]
 *   report / journal / task は辞書から表示名を引く。bool は 1/true→有効、0/false→無効。それ以外は code をそのまま表示
 * @returns {HTMLSpanElement}
 */
export function badge(code, kind = 'report') {
  if (kind === 'bool') {
    const on = code === 1 || code === true || code === '1';
    return el('span', { class: ['badge', on ? 'badge-ok' : 'badge-muted'] }, on ? '有効' : '無効');
  }
  if (STATUS_DICTS[kind]) {
    const label = STATUS_DICTS[kind][code];
    if (label === undefined) return el('span', { class: 'badge badge-muted' }, String(code ?? ''));
    return el('span', { class: ['badge', `badge-${kind}-${code}`], dataset: { status: code } }, label);
  }
  return el('span', { class: ['badge', `badge-${kind}`] }, String(code ?? ''));
}

/**
 * 汎用テキストバッジ（例: badgeText('再提出', 'resubmit')）。
 * @param {string} text
 * @param {'info'|'ok'|'warn'|'danger'|'muted'|'resubmit'|'draft-exists'} [kind]
 */
export function badgeText(text, kind = 'info') {
  return el('span', { class: ['badge', `badge-${kind}`] }, text);
}

/**
 * 件数バッジ（ナビやタブの赤丸）。
 * @param {number} n
 */
export function countBadge(n) {
  const v = Number(n) || 0;
  return el('span', { class: ['badge-count', v === 0 && 'is-zero'] }, String(v));
}

/**
 * ローディング表示。
 * @param {string} [text]
 */
export function loading(text = '読み込み中…') {
  return el('div', { class: 'loading', role: 'status' }, el('span', { class: 'spinner' }), el('span', text));
}

/**
 * 空状態。
 * @param {string} text 例: '申請はありません'
 * @param {{ action?: HTMLElement }} [opts] 下に置くボタン等
 */
export function emptyState(text, { action } = {}) {
  return el('div', { class: 'empty-state' }, el('div', text), action && el('div', { class: 'mt-3' }, action));
}

/**
 * エラーブロック（ページ描画失敗時など）。
 * @param {string} message
 * @param {{ retry?: () => any, retryLabel?: string }} [opts]
 */
export function errorBlock(message, { retry, retryLabel = '再読込' } = {}) {
  return el('div', { class: 'error-block' }, el('div', message), retry && button(retryLabel, { kind: 'secondary', onClick: retry }));
}

/* ============================================================
   トースト
   ============================================================ */

let toastContainer = null;

/**
 * トースト通知。
 * @param {string} message
 * @param {'info'|'success'|'error'|'warn'} [kind]
 * @param {{ duration?: number }} [opts] ミリ秒。既定 error 6000 / warn 5000 / それ以外 3500
 * @returns {HTMLElement}
 */
export function toast(message, kind = 'info', { duration } = {}) {
  if (!toastContainer || !toastContainer.isConnected) {
    toastContainer = el('div', { class: 'toast-container', 'aria-live': 'polite' });
    document.body.appendChild(toastContainer);
  }
  const t = el('div', { class: ['toast', `toast-${kind}`], role: kind === 'error' ? 'alert' : 'status' }, String(message ?? ''));
  const ms = duration ?? (kind === 'error' ? 6000 : kind === 'warn' ? 5000 : 3500);
  const remove = () => {
    t.classList.add('is-leaving');
    setTimeout(() => t.remove(), 260);
  };
  t.addEventListener('click', remove);
  toastContainer.appendChild(t);
  setTimeout(remove, ms);
  return t;
}

/**
 * 例外を利用者向けに通知する（ApiError は message、handled=true は無視）。
 * @param {any} e
 */
export function reportError(e) {
  if (!e) return;
  if (e.handled) return;
  if (e.name === 'AbortError') return;
  const msg = e && e.message ? e.message : String(e);
  if (e.name === 'ApiError' && e.status === 422 && Array.isArray(e.details) && e.details.length) {
    const lines = e.details.slice(0, 5).map((d) => (typeof d === 'string' ? d : d.message ?? '')).filter(Boolean);
    toast([msg, ...lines].join('\n'), 'error');
  } else {
    toast(msg, 'error');
  }
  if (!(e.name === 'ApiError')) console.error(e);
}

/**
 * API エラーの標準処理。422 かつ form があれば項目へ紐付け、紐付かない残りとその他はトースト。
 * @param {any} err
 * @param {{ form?: { setErrors: (details: any) => any[] } , silent?: boolean }} [opts]
 * @returns {boolean} 表示処理を行ったら true
 */
export function handleApiError(err, { form, silent = false } = {}) {
  if (!err) return false;
  if (err.handled) return true;
  if (err.name === 'ApiError' && err.status === 422 && form && typeof form.setErrors === 'function') {
    const rest = form.setErrors(err.details) || [];
    if (rest.length && !silent) {
      toast([err.message, ...rest.map((d) => d.message ?? String(d))].join('\n'), 'error');
    } else if (!rest.length && !silent && (!Array.isArray(err.details) || err.details.length === 0)) {
      toast(err.message, 'error');
    }
    err.handled = true;
    return true;
  }
  if (!silent) reportError(err);
  err.handled = true;
  return true;
}

/* ============================================================
   テーブル
   ============================================================ */

/**
 * テーブルを生成する。
 * @param {{
 *   columns: Array<{ key?: string, label: string, num?: boolean, center?: boolean, className?: string, title?: string,
 *                    render?: (row: any, index: number) => any, money?: boolean, date?: boolean, datetime?: boolean, badge?: 'report'|'journal'|'task'|'bool' }>,
 *   rows?: any[], empty?: string, onRowClick?: (row: any, ev: MouseEvent) => void, rowClass?: (row: any) => string|string[]|null,
 *   footer?: Array<{ label?: any, num?: boolean, colspan?: number, className?: string }>, compact?: boolean, sticky?: boolean, className?: string
 * }} opts
 * @returns {HTMLElement & { update: (rows: any[]) => void, tbody: HTMLElement }} .table-wrap 要素（update(rows) で行を差し替え）
 */
export function table({ columns, rows = [], empty = 'データはありません', onRowClick, rowClass, footer, compact = false, sticky = false, className } = {}) {
  const cols = columns || [];
  const thead = el('thead', el('tr', cols.map((c) => el('th', { class: [c.num && 'num', c.center && 'center', c.className], title: c.title, scope: 'col' }, c.label))));
  const tbody = el('tbody');
  const tableEl = el('table', { class: ['table', compact && 'table-compact'] }, thead, tbody);
  if (footer && footer.length) {
    tableEl.appendChild(el('tfoot', el('tr', footer.map((f) => el('td', { class: [f.num && 'num', f.className], colSpan: f.colspan }, f.label)))));
  }
  const wrap = el('div', { class: ['table-wrap', sticky && 'table-sticky-wrap', className] }, tableEl);

  const cellValue = (c, row, i) => {
    if (c.render) return c.render(row, i);
    const v = c.key ? getPath(row, c.key) : '';
    if (c.money) return fmtMoney(v);
    if (c.date) return fmtDate(v);
    if (c.datetime) return fmtDateTime(v);
    if (c.badge) return badge(v, c.badge);
    return v === null || v === undefined ? '' : v;
  };

  const update = (list) => {
    clear(tbody);
    const arr = Array.isArray(list) ? list : [];
    if (arr.length === 0) {
      tbody.appendChild(el('tr', { class: 'table-empty' }, el('td', { colSpan: Math.max(1, cols.length) }, empty)));
      return;
    }
    arr.forEach((row, i) => {
      const extra = rowClass ? rowClass(row) : null;
      const tr = el('tr', { class: [onRowClick && 'clickable', ...(Array.isArray(extra) ? extra : [extra])] });
      for (const c of cols) {
        tr.appendChild(el('td', { class: [c.num && 'num', c.center && 'center', c.className] }, cellValue(c, row, i)));
      }
      if (onRowClick) {
        tr.addEventListener('click', (ev) => {
          // 行内のボタン・リンク・入力はクリックスルーしない
          if (ev.target.closest('button, a, input, select, textarea, label')) return;
          onRowClick(row, ev);
        });
      }
      tbody.appendChild(tr);
    });
  };
  update(rows);
  wrap.update = update;
  wrap.tbody = tbody;
  wrap.table = tableEl;
  return wrap;
}

function getPath(obj, key) {
  if (!obj) return undefined;
  if (!key.includes('.')) return obj[key];
  return key.split('.').reduce((o, k) => (o === null || o === undefined ? undefined : o[k]), obj);
}

/* ============================================================
   フォーム部品
   ============================================================ */

let fieldSeq = 0;
function nextId(name) {
  fieldSeq += 1;
  return `f_${String(name || 'x').replace(/[^\w-]/g, '_')}_${fieldSeq}`;
}

/**
 * フィールドの共通ラッパを作る（内部用）。
 * @returns {{ el: HTMLElement, input: HTMLElement, name: string, id: string, setError(msg: string|null): void, clearError(): void, focus(): void, setDisabled(b: boolean): void, setLabel(s: string): void, hasError: boolean }}
 */
function wrapField({ name, label, required, help, className, inline, id }, control, inputEl) {
  const errEl = el('div', { class: 'field-error', id: `${id}_err` });
  const helpEl = help ? el('div', { class: 'field-help' }, help) : null;
  const labelEl = label !== undefined && label !== null
    ? el('label', { class: 'field-label', htmlFor: id }, label, required && el('span', { class: 'required', 'aria-hidden': 'true' }, '*'))
    : null;
  const wrap = el('div', { class: ['field', inline && 'field-inline', className], dataset: { field: name || '' } }, labelEl, control, helpEl, errEl);
  const f = {
    el: wrap,
    input: inputEl,
    name,
    id,
    hasError: false,
    setError(msg) {
      const m = msg ? String(msg) : '';
      errEl.textContent = m;
      wrap.classList.toggle('has-error', !!m);
      f.hasError = !!m;
      if (inputEl && inputEl.setAttribute) {
        if (m) inputEl.setAttribute('aria-invalid', 'true'); else inputEl.removeAttribute('aria-invalid');
      }
    },
    clearError() { f.setError(null); },
    focus() { if (inputEl && inputEl.focus) inputEl.focus(); },
    setDisabled(b) { if (inputEl) inputEl.disabled = !!b; },
    setLabel(s) { if (labelEl) { labelEl.textContent = ''; append(labelEl, s, required && el('span', { class: 'required', 'aria-hidden': 'true' }, '*')); } },
    setHidden(b) { wrap.hidden = !!b; },
  };
  return f;
}

function sizeClass(size) {
  return size ? `input-w-${size}` : null;
}

/**
 * テキスト入力。
 * @param {{ name: string, label?: string, value?: any, type?: 'text'|'password'|'email'|'search', placeholder?: string, maxlength?: number,
 *   required?: boolean, help?: string, onChange?: (v: string, f: object) => void, onInput?: (v: string, f: object) => void, onEnter?: (f: object) => void,
 *   autocomplete?: string, readonly?: boolean, disabled?: boolean, size?: 'xs'|'sm'|'md'|'lg', small?: boolean, className?: string, inline?: boolean, autofocus?: boolean, mono?: boolean, pattern?: string, inputmode?: string }} o
 * @returns {object} フィールド（.el / .input / .value get/set / setError / clearError / focus）
 */
function textField(o) {
  const id = nextId(o.name);
  const input = el('input', {
    type: o.type || 'text', id, name: o.name, class: ['input', o.small && 'input-sm', sizeClass(o.size), o.mono && 'mono'],
    placeholder: o.placeholder, maxlength: o.maxlength, autocomplete: o.autocomplete, readOnly: !!o.readonly, disabled: !!o.disabled,
    required: !!o.required, autofocus: !!o.autofocus, pattern: o.pattern, inputmode: o.inputmode, 'aria-describedby': `${id}_err`,
  });
  input.value = o.value === null || o.value === undefined ? '' : String(o.value);
  const f = wrapField({ ...o, id }, input, input);
  Object.defineProperty(f, 'value', {
    get() { return input.value; },
    set(v) { input.value = v === null || v === undefined ? '' : String(v); },
  });
  input.addEventListener('input', () => { if (f.hasError) f.clearError(); if (o.onInput) o.onInput(input.value, f); });
  input.addEventListener('change', () => { if (o.onChange) o.onChange(input.value, f); });
  if (o.onEnter) input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); o.onEnter(f); } });
  return f;
}

/**
 * 数値入力（整数）。money=true で blur 時に 3 桁区切り表示、focus 時に生数値へ戻す。
 * value getter は Number（空は null、不正は NaN）。
 * @param {{ name: string, label?: string, value?: number|null, min?: number, max?: number, money?: boolean, required?: boolean, help?: string,
 *   onChange?: (v: number|null, f: object) => void, onInput?: (v: number|null, f: object) => void, placeholder?: string, disabled?: boolean, readonly?: boolean,
 *   size?: 'xs'|'sm'|'md'|'lg', small?: boolean, className?: string, inline?: boolean }} o
 */
function numberField(o) {
  const id = nextId(o.name);
  const input = el('input', {
    type: 'text', id, name: o.name, inputmode: 'numeric', class: ['input', 'input-num', o.small && 'input-sm', sizeClass(o.size)],
    placeholder: o.placeholder, disabled: !!o.disabled, readOnly: !!o.readonly, required: !!o.required, 'aria-describedby': `${id}_err`,
  });
  const f = wrapField({ ...o, id }, input, input);
  const fmt = (n) => (o.money ? fmtMoney(n) : String(n));
  const current = () => {
    const t = input.value.trim();
    if (t === '') return null;
    return parseMoney(t);
  };
  const show = () => {
    const n = current();
    if (n !== null && !Number.isNaN(n)) input.value = fmt(n);
  };
  Object.defineProperty(f, 'value', {
    get() { return current(); },
    set(v) { input.value = v === null || v === undefined || v === '' ? '' : fmt(Number(v)); },
  });
  f.value = o.value;
  input.addEventListener('focus', () => {
    const n = current();
    if (n !== null && !Number.isNaN(n)) input.value = String(n);
    input.select();
  });
  input.addEventListener('blur', show);
  input.addEventListener('input', () => { if (f.hasError) f.clearError(); if (o.onInput) o.onInput(current(), f); });
  input.addEventListener('change', () => {
    const n = current();
    if (n !== null && Number.isNaN(n)) f.setError('数値を入力してください');
    else if (n !== null && o.min !== undefined && n < o.min) f.setError(`${fmtMoney(o.min)} 以上を入力してください`);
    else if (n !== null && o.max !== undefined && n > o.max) f.setError(`${fmtMoney(o.max)} 以下を入力してください`);
    if (o.onChange) o.onChange(n, f);
  });
  /** 検証（true=OK）。required と範囲を見る */
  f.validate = () => {
    const n = current();
    if (n === null) { if (o.required) { f.setError('必須項目です'); return false; } return true; }
    if (Number.isNaN(n)) { f.setError('数値を入力してください'); return false; }
    if (o.min !== undefined && n < o.min) { f.setError(`${fmtMoney(o.min)} 以上を入力してください`); return false; }
    if (o.max !== undefined && n > o.max) { f.setError(`${fmtMoney(o.max)} 以下を入力してください`); return false; }
    return true;
  };
  return f;
}

/**
 * 日付入力（value は 'YYYY-MM-DD'。空は ''）。
 * @param {{ name: string, label?: string, value?: string, min?: string, max?: string, required?: boolean, help?: string,
 *   onChange?: (v: string, f: object) => void, disabled?: boolean, readonly?: boolean, small?: boolean, size?: string, className?: string, inline?: boolean }} o
 */
function dateField(o) {
  const id = nextId(o.name);
  const input = el('input', {
    type: 'date', id, name: o.name, class: ['input', o.small && 'input-sm', sizeClass(o.size)], min: o.min, max: o.max,
    disabled: !!o.disabled, readOnly: !!o.readonly, required: !!o.required, 'aria-describedby': `${id}_err`,
  });
  input.value = toInputDate(o.value);
  const f = wrapField({ ...o, id }, input, input);
  Object.defineProperty(f, 'value', {
    get() { return input.value || ''; },
    set(v) { input.value = toInputDate(v); },
  });
  input.addEventListener('input', () => { if (f.hasError) f.clearError(); });
  input.addEventListener('change', () => { if (o.onChange) o.onChange(input.value, f); });
  return f;
}

/**
 * セレクト。options は [{ value, label, disabled? }]。placeholder 指定で先頭に空選択肢。
 * value getter は文字列（空は null）。number=true で Number を返す。
 * @param {{ name: string, label?: string, options: Array<{value:any,label:string,disabled?:boolean}>, value?: any, placeholder?: string|false, number?: boolean,
 *   required?: boolean, help?: string, onChange?: (v: any, f: object) => void, disabled?: boolean, small?: boolean, size?: string, className?: string, inline?: boolean }} o
 */
function selectField(o) {
  const id = nextId(o.name);
  const select = el('select', { id, name: o.name, class: ['select', o.small && 'select-sm input-sm', sizeClass(o.size)], disabled: !!o.disabled, required: !!o.required, 'aria-describedby': `${id}_err` });
  const f = wrapField({ ...o, id }, select, select);
  const placeholder = o.placeholder === undefined ? '選択してください' : o.placeholder;
  const setOptions = (options, keep = true) => {
    const prev = select.value;
    clear(select);
    if (placeholder !== false) select.appendChild(el('option', { value: '' }, placeholder));
    for (const opt of options || []) {
      select.appendChild(el('option', { value: String(opt.value), disabled: !!opt.disabled }, opt.label));
    }
    if (keep) select.value = prev;
  };
  setOptions(o.options, false);
  const conv = (v) => {
    if (v === '' || v === null || v === undefined) return null;
    return o.number ? Number(v) : v;
  };
  Object.defineProperty(f, 'value', {
    get() { return conv(select.value); },
    set(v) { select.value = v === null || v === undefined ? '' : String(v); },
  });
  f.setOptions = setOptions;
  f.value = o.value;
  /** 選択中の option オブジェクト */
  f.selectedOption = () => (o.options || []).find((x) => String(x.value) === select.value) || null;
  select.addEventListener('change', () => { if (f.hasError) f.clearError(); if (o.onChange) o.onChange(conv(select.value), f); });
  return f;
}

/**
 * 複数行テキスト。
 * @param {{ name: string, label?: string, value?: string, rows?: number, placeholder?: string, maxlength?: number, required?: boolean, help?: string,
 *   onChange?: (v: string, f: object) => void, onInput?: (v: string, f: object) => void, disabled?: boolean, readonly?: boolean, className?: string, mono?: boolean }} o
 */
function textareaField(o) {
  const id = nextId(o.name);
  const ta = el('textarea', {
    id, name: o.name, class: ['textarea', o.mono && 'json-area'], rows: o.rows || 3, placeholder: o.placeholder, maxlength: o.maxlength,
    disabled: !!o.disabled, readOnly: !!o.readonly, required: !!o.required, 'aria-describedby': `${id}_err`,
  });
  ta.value = o.value === null || o.value === undefined ? '' : String(o.value);
  const f = wrapField({ ...o, id }, ta, ta);
  Object.defineProperty(f, 'value', {
    get() { return ta.value; },
    set(v) { ta.value = v === null || v === undefined ? '' : String(v); },
  });
  ta.addEventListener('input', () => { if (f.hasError) f.clearError(); if (o.onInput) o.onInput(ta.value, f); });
  ta.addEventListener('change', () => { if (o.onChange) o.onChange(ta.value, f); });
  return f;
}

/**
 * チェックボックス（value getter は boolean）。
 * @param {{ name: string, label: string, checked?: boolean, help?: string, onChange?: (v: boolean, f: object) => void, disabled?: boolean, className?: string }} o
 */
function checkboxField(o) {
  const id = nextId(o.name);
  const input = el('input', { type: 'checkbox', id, name: o.name, disabled: !!o.disabled });
  input.checked = !!o.checked;
  const control = el('label', { class: 'checkbox', htmlFor: id }, input, el('span', o.label));
  const f = wrapField({ ...o, label: undefined, id }, control, input);
  Object.defineProperty(f, 'value', {
    get() { return !!input.checked; },
    set(v) { input.checked = !!v; },
  });
  Object.defineProperty(f, 'checked', { get() { return !!input.checked; }, set(v) { input.checked = !!v; } });
  input.addEventListener('change', () => { if (f.hasError) f.clearError(); if (o.onChange) o.onChange(!!input.checked, f); });
  return f;
}

/**
 * ラジオボタン群。
 * @param {{ name: string, label?: string, options: Array<{value:any,label:string}>, value?: any, onChange?: (v: string, f: object) => void, help?: string, required?: boolean, className?: string, disabled?: boolean }} o
 */
function radioField(o) {
  const id = nextId(o.name);
  const group = el('div', { class: 'row', role: 'radiogroup', id });
  const inputs = [];
  for (const opt of o.options || []) {
    const rid = nextId(`${o.name}_${opt.value}`);
    const input = el('input', { type: 'radio', name: id, id: rid, value: String(opt.value), disabled: !!o.disabled });
    if (o.value !== undefined && o.value !== null && String(o.value) === String(opt.value)) input.checked = true;
    inputs.push(input);
    group.appendChild(el('label', { class: 'checkbox', htmlFor: rid }, input, el('span', opt.label)));
  }
  const f = wrapField({ ...o, id }, group, inputs[0] || group);
  Object.defineProperty(f, 'value', {
    get() { const c = inputs.find((i) => i.checked); return c ? c.value : null; },
    set(v) { for (const i of inputs) i.checked = String(v) === i.value; },
  });
  for (const i of inputs) i.addEventListener('change', () => { if (f.hasError) f.clearError(); if (o.onChange) o.onChange(f.value, f); });
  return f;
}

/**
 * 表示のみの値（申請部門など編集不可の項目）。
 * @param {{ name?: string, label: string, value: any, help?: string, className?: string }} o
 */
function readonlyField(o) {
  const id = nextId(o.name || 'ro');
  const box = el('div', { class: 'readonly-value', id }, o.value === null || o.value === undefined || o.value === '' ? '—' : String(o.value));
  const f = wrapField({ ...o, id }, box, box);
  Object.defineProperty(f, 'value', {
    get() { return o.value; },
    set(v) { o.value = v; box.textContent = v === null || v === undefined || v === '' ? '—' : String(v); },
  });
  return f;
}

/** フォーム部品ファクトリ */
export const field = {
  text: textField,
  /** パスワード入力（text の type='password'） */
  password: (o) => textField({ autocomplete: 'current-password', ...o, type: 'password' }),
  number: numberField,
  date: dateField,
  select: selectField,
  textarea: textareaField,
  checkbox: checkboxField,
  radio: radioField,
  readonly: readonlyField,
};

/**
 * フォームを組み立てる。Enter による submit は onSubmit に集約（既定の送信は抑止）。
 * @param {{ fields: Array<object>, onSubmit?: (values: object, form: object) => any, className?: string, layout?: 'stack'|'row'|'row-2'|'row-3', actions?: HTMLElement[] }} o
 * @returns {{ el: HTMLFormElement, fields: Record<string, object>, list: object[], values(): object, setValues(v: object): void,
 *   setErrors(details: any): any[], clearErrors(): void, setDisabled(b: boolean): void, summary: HTMLElement, setSummary(msgs: string[]|string|null): void, focusFirstError(): void }}
 */
export function createForm({ fields = [], onSubmit, className, layout = 'stack', actions } = {}) {
  const map = {};
  for (const f of fields) if (f && f.name) map[f.name] = f;
  const summary = el('div', { class: 'form-error', hidden: true, role: 'alert' });
  const body = layout === 'stack'
    ? fields.map((f) => f.el)
    : el('div', { class: ['form-row', layout !== 'row' && `form-${layout}`] }, fields.map((f) => f.el));
  const actionsEl = actions && actions.length ? el('div', { class: 'form-actions' }, actions) : null;
  const formEl = el('form', { class: ['form', className], novalidate: true }, summary, body, actionsEl);

  const form = {
    el: formEl,
    fields: map,
    list: fields,
    summary,
    values() {
      const v = {};
      for (const [k, f] of Object.entries(map)) v[k] = f.value;
      return v;
    },
    setValues(obj) {
      if (!obj) return;
      for (const [k, v] of Object.entries(obj)) if (map[k]) map[k].value = v;
    },
    setSummary(msgs) {
      const list = msgs === null || msgs === undefined ? [] : (Array.isArray(msgs) ? msgs : [msgs]).filter(Boolean);
      clear(summary);
      if (list.length === 0) { summary.hidden = true; return; }
      if (list.length === 1) summary.textContent = list[0];
      else summary.appendChild(el('ul', list.map((m) => el('li', m))));
      summary.hidden = false;
    },
    clearErrors() {
      for (const f of fields) if (f.clearError) f.clearError();
      form.setSummary(null);
    },
    /**
     * 422 の details（[{path|field, message}]）をフィールドへ紐付ける。
     * @returns {any[]} フィールドに紐付かなかった details（summary に表示済み）
     */
    setErrors(details) {
      form.clearErrors();
      const rest = [];
      const grouped = groupDetailsLocal(details);
      for (const [path, msgs] of grouped) {
        const target = map[path] || map[path.split('.')[0]];
        if (target && path !== '') {
          target.setError(msgs.join(' / '));
        } else {
          for (const m of msgs) rest.push({ path, message: m });
        }
      }
      if (rest.length) form.setSummary(rest.map((r) => (r.path ? `${r.path}: ${r.message}` : r.message)));
      return rest;
    },
    setDisabled(b) {
      for (const f of fields) if (f.setDisabled) f.setDisabled(b);
      formEl.querySelectorAll('button').forEach((btn) => { btn.disabled = !!b; });
    },
    focusFirstError() {
      const f = fields.find((x) => x.hasError);
      if (f) f.focus();
    },
  };
  formEl.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!onSubmit) return;
    const submitBtn = formEl.querySelector('button[type="submit"]');
    try {
      const r = onSubmit(form.values(), form);
      if (r && typeof r.then === 'function') {
        setBusy(submitBtn, true);
        await r;
      }
    } catch (e) {
      handleApiError(e, { form });
      form.focusFirstError();
    } finally {
      setBusy(submitBtn, false);
    }
  });
  return form;
}

// api.js を import すると循環になるため、同等の正規化をここでも持つ
function groupDetailsLocal(details) {
  const map = new Map();
  const push = (k, v) => { if (!map.has(k)) map.set(k, []); map.get(k).push(v); };
  if (!Array.isArray(details)) {
    if (details && typeof details === 'object') {
      for (const [k, v] of Object.entries(details)) push(String(k).replace(/\[(\d+)\]/g, '.$1'), Array.isArray(v) ? v.join(' / ') : String(v));
    }
    return map;
  }
  for (const d of details) {
    if (!d) continue;
    if (typeof d === 'string') { push('', d); continue; }
    const path = String(d.path ?? d.field ?? d.name ?? '').replace(/\[(\d+)\]/g, '.$1').replace(/\//g, '.').replace(/^\./, '');
    push(path, d.message ?? d.msg ?? JSON.stringify(d));
  }
  return map;
}

/* ============================================================
   モーダル・確認・入力ダイアログ
   ============================================================ */

let modalCount = 0;
/** 開いているモーダル（開いた順）。closeAllModals() が画面遷移時にまとめて閉じるための台帳 */
const openModals = [];

/**
 * 開いているモーダルをすべて閉じる（app.js がルート遷移ごとに呼ぶ。戻る / 進む・hash 変更で前画面のモーダルが新画面の上に残らないようにする）。
 * confirm() は false、promptText() は null、modal().closed は result で解決される。
 * @param {any} [result] 各モーダルの close に渡す値
 * @returns {number} 閉じたモーダルの数
 */
export function closeAllModals(result) {
  const list = openModals.slice().reverse();
  for (const m of list) m.close(result);
  return list.length;
}

/**
 * モーダルを開く。
 * @param {{
 *   title: string,
 *   body: any,                         // Node / 文字列 / 配列 / (modalApi) => Node
 *   actions?: Array<{ label: string, kind?: string, onClick?: (ctx: { close: (r?: any) => void, button: HTMLButtonElement, modal: object }) => any, close?: boolean, disabled?: boolean, type?: string }>,
 *   size?: 'sm'|'md'|'lg'|'xl', closable?: boolean, onClose?: (result: any) => void, className?: string, focus?: boolean
 * }} o
 *   action.onClick の戻り値が Promise なら完了まで全ボタンを無効化。close=true（onClick 無しの既定）はクリック後に閉じる。
 *   onClick を持つアクションは自分で ctx.close() を呼ぶ（エラー時に開いたままにできる）。
 * @returns {{ el: HTMLElement, body: HTMLElement, close: (result?: any) => void, setActionsDisabled: (b: boolean) => void, buttons: HTMLButtonElement[], closed: Promise<any> }}
 */
export function modal({ title, body, actions = [], size, closable = true, onClose, className, focus = true } = {}) {
  let resolveClosed;
  const closed = new Promise((r) => { resolveClosed = r; });
  const bodyEl = el('div', { class: 'modal-body' });
  const footer = el('div', { class: 'modal-footer' });
  const box = el('div', { class: ['modal', size && size !== 'sm' && `modal-${size}`, className], role: 'dialog', 'aria-modal': 'true', 'aria-label': title });
  const backdrop = el('div', { class: 'modal-backdrop' }, box);
  let isClosed = false;

  const api = {
    el: backdrop,
    body: bodyEl,
    buttons: [],
    close(result) {
      if (isClosed) return;
      isClosed = true;
      const idx = openModals.indexOf(api);
      if (idx >= 0) openModals.splice(idx, 1);
      document.removeEventListener('keydown', onKey, true);
      backdrop.remove();
      modalCount = Math.max(0, modalCount - 1);
      if (modalCount === 0) document.body.classList.remove('modal-open');
      if (onClose) { try { onClose(result); } catch (e) { console.error(e); } }
      resolveClosed(result);
    },
    setActionsDisabled(b) {
      for (const btn of api.buttons) btn.disabled = !!b || btn.dataset.keepDisabled === '1';
    },
    closed,
  };

  const onKey = (ev) => {
    if (ev.key === 'Escape' && closable) {
      // 最前面のモーダルだけ閉じる
      const all = document.querySelectorAll('.modal-backdrop');
      if (all[all.length - 1] === backdrop) { ev.stopPropagation(); api.close(undefined); }
    }
  };

  const header = el('div', { class: 'modal-header' },
    el('h2', { class: 'modal-title' }, title),
    closable && el('button', { type: 'button', class: 'modal-close', 'aria-label': '閉じる', on: { click: () => api.close(undefined) } }, '×'));

  const content = typeof body === 'function' ? body(api) : body;
  append(bodyEl, typeof content === 'string' ? el('div', { class: 'modal-message' }, content) : content);

  for (const a of actions) {
    const btn = el('button', { type: a.type || 'button', class: ['btn', `btn-${a.kind || 'secondary'}`], disabled: !!a.disabled }, a.label);
    if (a.disabled) btn.dataset.keepDisabled = '1';
    btn.addEventListener('click', async () => {
      if (!a.onClick) { api.close(a.result); return; }
      let r;
      try {
        r = a.onClick({ close: api.close, button: btn, modal: api });
        if (r && typeof r.then === 'function') {
          api.setActionsDisabled(true);
          setBusy(btn, true);
          await r;
        }
        if (a.close) api.close(a.result);
      } catch (e) {
        reportError(e);
      } finally {
        if (!isClosed) { setBusy(btn, false); api.setActionsDisabled(false); }
      }
    });
    api.buttons.push(btn);
    footer.appendChild(btn);
  }

  append(box, header, bodyEl, actions.length ? footer : null);
  backdrop.addEventListener('mousedown', (ev) => {
    if (ev.target === backdrop && closable) api.close(undefined);
  });
  document.addEventListener('keydown', onKey, true);
  document.body.appendChild(backdrop);
  modalCount += 1;
  openModals.push(api);
  document.body.classList.add('modal-open');
  if (focus) {
    const first = bodyEl.querySelector('input:not([type=hidden]), select, textarea, button') || api.buttons.find((b) => !b.disabled);
    if (first) setTimeout(() => first.focus(), 0);
  }
  return api;
}

/**
 * 確認ダイアログ。
 * @param {string} message
 * @param {{ title?: string, okLabel?: string, cancelLabel?: string, danger?: boolean }} [opts]
 * @returns {Promise<boolean>}
 */
export function confirm(message, { title = '確認', okLabel = 'OK', cancelLabel = 'キャンセル', danger = false } = {}) {
  return new Promise((resolve) => {
    const m = modal({
      title,
      body: el('div', { class: 'modal-message' }, message),
      actions: [
        { label: cancelLabel, kind: 'secondary', onClick: ({ close }) => close(false) },
        { label: okLabel, kind: danger ? 'danger' : 'primary', onClick: ({ close }) => close(true) },
      ],
      onClose: (r) => resolve(!!r),
      focus: false,
    });
    setTimeout(() => m.buttons[1] && m.buttons[1].focus(), 0);
  });
}

/**
 * 通知ダイアログ（OK のみ）。
 * @param {string} message
 * @param {{ title?: string, okLabel?: string }} [opts]
 * @returns {Promise<void>}
 */
export function alertDialog(message, { title = 'お知らせ', okLabel = 'OK' } = {}) {
  return new Promise((resolve) => {
    modal({
      title,
      body: el('div', { class: 'modal-message' }, message),
      actions: [{ label: okLabel, kind: 'primary', onClick: ({ close }) => close(true) }],
      onClose: () => resolve(),
    });
  });
}

/**
 * テキスト入力ダイアログ（却下・差戻しのコメント入力など）。キャンセルは null。
 * @param {{ title: string, label?: string, message?: string, required?: boolean, multiline?: boolean, okLabel?: string, cancelLabel?: string,
 *   placeholder?: string, initial?: string, danger?: boolean, maxlength?: number, help?: string }} o
 * @returns {Promise<string|null>}
 */
export function promptText({ title, label = 'コメント', message, required = false, multiline = true, okLabel = 'OK', cancelLabel = 'キャンセル', placeholder, initial = '', danger = false, maxlength = 1000, help } = {}) {
  return new Promise((resolve) => {
    const f = multiline
      ? field.textarea({ name: 'text', label, value: initial, rows: 4, placeholder, required, maxlength, help })
      : field.text({ name: 'text', label, value: initial, placeholder, required, maxlength, help });
    let result = null;
    const submit = (close) => {
      const v = String(f.value ?? '').trim();
      if (required && !v) { f.setError('入力してください'); f.focus(); return; }
      result = v;
      close(v);
    };
    const form = createForm({ fields: [f], onSubmit: () => submit(m.close) });
    const m = modal({
      title,
      body: el('div', { class: 'stack' }, message && el('div', { class: 'modal-message' }, message), form.el),
      actions: [
        { label: cancelLabel, kind: 'secondary', onClick: ({ close }) => close(null) },
        { label: okLabel, kind: danger ? 'danger' : 'primary', onClick: ({ close }) => submit(close) },
      ],
      onClose: () => resolve(result),
    });
  });
}

/* ============================================================
   ステッパー（承認ステップ表示）
   ============================================================ */

/**
 * タスクの表示状態を判定する。
 * @param {{ status: string, seq: number, round?: number }} task
 * @param {number|null|undefined} currentSeq 申請の current_step
 * @param {number|null|undefined} [currentRound] 申請の round（指定時は一致する round のみ「現在」になり得る）
 * @returns {'done'|'current'|'waiting'|'skipped'|'cancelled'|'rejected'|'returned'}
 */
export function stepState(task, currentSeq, currentRound) {
  const st = task.status;
  if (st === 'APPROVED') return 'done';
  if (st === 'SKIPPED') return 'skipped';
  if (st === 'CANCELLED') return 'cancelled';
  if (st === 'REJECTED') return 'rejected';
  if (st === 'RETURNED') return 'returned';
  const roundOk = currentRound === undefined || currentRound === null || task.round === undefined || task.round === null || Number(task.round) === Number(currentRound);
  if (st === 'PENDING' && roundOk && currentSeq !== null && currentSeq !== undefined && Number(task.seq) === Number(currentSeq)) return 'current';
  return 'waiting';
}

const STEP_STATE_LABEL = { done: '済', current: '現在', waiting: '待ち', skipped: 'スキップ', cancelled: '取消', rejected: '却下', returned: '差戻し' };
const STEP_STATE_CLASS = { done: 'step-done', current: 'step-current', waiting: 'step-waiting', skipped: 'step-skipped', cancelled: 'step-cancelled', rejected: 'step-stopped', returned: 'step-stopped step-returned' };

/**
 * 候補者名の表示要素を作る（無効ユーザーは打消し、委任先は「（代理人）」、行動済みは ✓）。
 * @param {{ name: string, is_active?: number|boolean, is_delegate?: number|boolean, acted_at?: string|null, action?: string|null }} c
 */
export function candidateName(c) {
  const inactive = c.is_active === 0 || c.is_active === false;
  const cls = [inactive && 'candidate-inactive', c.is_delegate && 'candidate-delegate', c.acted_at && 'candidate-acted'];
  const parts = [c.name ?? `#${c.user_id ?? ''}`];
  if (c.is_delegate) parts.push('（代理人）');
  if (inactive) parts.push('（無効）');
  return el('span', { class: cls, title: c.acted_at ? `${labelOf({ APPROVE: '承認', REJECT: '却下', RETURN: '差戻し' }, c.action)} ${fmtDateTime(c.acted_at)}` : undefined }, c.acted_at ? '✓ ' : '', parts.join(''));
}

/**
 * 処理者の表示（代理は「山田（代理: 管理者）」）。
 * @param {{ acted_by_name?: string, acted_by?: number, on_behalf?: number|boolean, on_behalf_of_name?: string, acted_at?: string }} t
 * @returns {string}
 */
export function actorLabel(t) {
  const actor = t.acted_by_name ?? t.actor_name ?? (t.acted_by ? `#${t.acted_by}` : '');
  const behalf = t.on_behalf_of_name ?? t.on_behalf_of_user_name ?? null;
  if ((t.on_behalf === 1 || t.on_behalf === true) && behalf) return `${behalf}（代理: ${actor}）`;
  if (behalf && behalf !== actor) return `${behalf}（代理: ${actor}）`;
  return actor;
}

/**
 * 1 round 分のステッパーを描画する。
 * @param {Array<{ seq: number, step_name: string, status: string, skip_reason?: string|null, mode?: 'ANY'|'ALL',
 *   candidates?: Array<{ user_id?: number, name: string, is_active?: number, is_delegate?: number, acted_at?: string|null, action?: string|null }>,
 *   acted_by?: number|null, acted_by_name?: string|null, acted_at?: string|null, comment?: string|null, on_behalf?: number, on_behalf_of_name?: string|null, round?: number }>} tasks
 * @param {{ currentSeq?: number|null, currentRound?: number|null }} [opts]
 * @returns {HTMLElement}
 */
export function stepper(tasks, { currentSeq = null, currentRound = null } = {}) {
  const list = [...(tasks || [])].sort((a, b) => Number(a.seq) - Number(b.seq));
  const wrap = el('div', { class: 'stepper' });
  for (const t of list) {
    const state = stepState(t, currentSeq, currentRound);
    const marker = state === 'done' ? '✓' : state === 'skipped' ? '–' : state === 'cancelled' ? '×' : state === 'rejected' || state === 'returned' ? '!' : String(t.seq);
    const stateText = state === 'skipped' && t.skip_reason ? `スキップ（${labelOf(SKIP_REASON, t.skip_reason)}）` : STEP_STATE_LABEL[state];
    const step = el('div', { class: ['step', STEP_STATE_CLASS[state]], dataset: { seq: t.seq, status: t.status } },
      el('div', { class: 'step-marker', 'aria-hidden': 'true' }, marker),
      el('div', { class: 'step-name' }, t.step_name ?? t.name ?? `ステップ ${t.seq}`),
      el('div', { class: 'step-state' }, stateText));
    const cands = Array.isArray(t.candidates) ? t.candidates : [];
    if (cands.length) {
      const row = el('div', { class: 'step-candidates' });
      if (t.mode === 'ALL') {
        const targets = cands.filter((c) => !(c.is_active === 0 || c.is_active === false) && !c.is_delegate);
        const acted = targets.filter((c) => c.acted_at).length;
        row.appendChild(el('span', { class: 'text-strong' }, `全員承認 済 ${acted}/${targets.length}　`));
      }
      cands.forEach((c, i) => {
        if (i > 0) row.appendChild(document.createTextNode('、'));
        row.appendChild(candidateName(c));
      });
      step.appendChild(row);
    }
    if (t.acted_at && (t.acted_by || t.acted_by_name)) {
      step.appendChild(el('div', { class: 'step-meta' }, `${actorLabel(t)} ${fmtDateTime(t.acted_at)}`));
    }
    if (t.comment) step.appendChild(el('div', { class: 'step-comment' }, t.comment));
    wrap.appendChild(step);
  }
  return wrap;
}

/**
 * 複数 round のタスクをまとめて描画する（最新 round を展開、前 round は折り畳み）。
 * @param {Array<object>} tasks 全 round のタスク
 * @param {{ currentSeq?: number|null, currentRound?: number|null }} [opts]
 * @returns {HTMLElement}
 */
export function stepperByRound(tasks, { currentSeq = null, currentRound = null } = {}) {
  const byRound = new Map();
  for (const t of tasks || []) {
    const r = Number(t.round ?? 1);
    if (!byRound.has(r)) byRound.set(r, []);
    byRound.get(r).push(t);
  }
  const rounds = [...byRound.keys()].sort((a, b) => b - a);
  const latest = currentRound ?? rounds[0];
  const wrap = el('div', { class: 'stack-sm' });
  for (const r of rounds) {
    const body = stepper(byRound.get(r), { currentSeq: r === latest ? currentSeq : null, currentRound: r });
    if (r === latest) {
      wrap.appendChild(el('div', { class: 'stepper-round' }, rounds.length > 1 && el('div', { class: 'stepper-round-title' }, `第 ${r} 回（現在）`), body));
    } else {
      wrap.appendChild(el('details', { class: 'stepper-prev' }, el('summary', `第 ${r} 回の承認経過を表示`), body));
    }
  }
  return wrap;
}

/* ============================================================
   タブ・ページング
   ============================================================ */

/**
 * タブ。
 * @param {{ items: Array<{ key: string, label: string, count?: number|null }>, active?: string, onChange?: (key: string) => void, className?: string }} o
 * @returns {{ el: HTMLElement, active: string, setActive: (key: string, opts?: { silent?: boolean }) => void, setCount: (key: string, n: number|null) => void }}
 */
export function tabs({ items, active, onChange, className } = {}) {
  const list = items || [];
  const wrap = el('div', { class: ['tabs', className], role: 'tablist' });
  const buttons = new Map();
  const counts = new Map();
  const api = { el: wrap, active: active ?? (list[0] && list[0].key) };
  for (const it of list) {
    const cnt = el('span', { class: 'tab-count', hidden: it.count === undefined || it.count === null }, it.count === undefined || it.count === null ? '' : String(it.count));
    const b = el('button', { type: 'button', class: ['tab', it.key === api.active && 'active'], role: 'tab', 'aria-selected': it.key === api.active ? 'true' : 'false', dataset: { tab: it.key } }, it.label, cnt);
    b.addEventListener('click', () => api.setActive(it.key));
    buttons.set(it.key, b);
    counts.set(it.key, cnt);
    wrap.appendChild(b);
  }
  api.setActive = (key, { silent = false } = {}) => {
    if (!buttons.has(key)) return;
    api.active = key;
    for (const [k, b] of buttons) {
      b.classList.toggle('active', k === key);
      b.setAttribute('aria-selected', k === key ? 'true' : 'false');
    }
    if (!silent && onChange) onChange(key);
  };
  api.setCount = (key, n) => {
    const c = counts.get(key);
    if (!c) return;
    if (n === null || n === undefined) { c.hidden = true; c.textContent = ''; } else { c.hidden = false; c.textContent = String(n); }
  };
  return api;
}

/**
 * ページング（「1–50 / 123 件」+ 前へ/次へ）。
 * @param {{ total: number, limit: number, offset: number, onChange: (offset: number) => void }} o
 * @returns {HTMLElement & { update: (s: { total: number, limit: number, offset: number }) => void }}
 */
export function pagination({ total = 0, limit = 50, offset = 0, onChange } = {}) {
  const info = el('span', { class: 'pagination-info' });
  const prev = button('前へ', { kind: 'secondary', size: 'sm' });
  const next = button('次へ', { kind: 'secondary', size: 'sm' });
  const wrap = el('div', { class: 'pagination' }, info, prev, next);
  let s = { total, limit, offset };
  const render = () => {
    const from = s.total === 0 ? 0 : s.offset + 1;
    const to = Math.min(s.total, s.offset + s.limit);
    info.textContent = `${fmtNumber(from)}–${fmtNumber(to)} / ${fmtNumber(s.total)} 件`;
    prev.disabled = s.offset <= 0;
    next.disabled = s.offset + s.limit >= s.total;
  };
  prev.addEventListener('click', () => { if (onChange) onChange(Math.max(0, s.offset - s.limit)); });
  next.addEventListener('click', () => { if (onChange) onChange(s.offset + s.limit); });
  wrap.update = (ns) => { s = { ...s, ...ns }; render(); };
  render();
  return wrap;
}

/* ============================================================
   レイアウト部品
   ============================================================ */

/**
 * ページヘッダ（タイトル + 右寄せ操作）。
 * @param {string} title
 * @param {{ subtitle?: any, actions?: any[] , badge?: HTMLElement }} [opts]
 */
export function pageHeader(title, { subtitle, actions, badge: badgeEl } = {}) {
  return el('div', { class: 'page-header' },
    el('h1', { class: 'page-title' }, title),
    badgeEl,
    subtitle && el('span', { class: 'page-subtitle' }, subtitle),
    actions && actions.length ? el('div', { class: 'page-actions' }, actions) : null);
}

/**
 * カード。
 * @param {{ title?: string, body?: any, actions?: any[], footer?: any, flush?: boolean, className?: string }} o
 * @returns {{ el: HTMLElement, body: HTMLElement, header: HTMLElement|null }}
 */
export function card({ title, body, actions, footer, flush = false, className } = {}) {
  const header = title || (actions && actions.length)
    ? el('div', { class: 'card-header' }, title && el('h2', { class: 'card-title' }, title), actions && actions.length ? el('div', { class: 'card-actions' }, actions) : null)
    : null;
  const bodyEl = el('div', { class: ['card-body', flush && 'card-body-flush'] }, body);
  const root = el('div', { class: ['card', className] }, header, bodyEl, footer && el('div', { class: 'card-footer' }, footer));
  return { el: root, body: bodyEl, header };
}

/**
 * バナー（差戻し理由・注意・情報）。
 * @param {{ kind?: 'return'|'warn'|'info'|'error'|'success', title?: string, body?: any, meta?: string, comment?: string, actions?: any[] }} o
 */
export function banner({ kind = 'info', title, body, meta, comment, actions } = {}) {
  return el('div', { class: ['banner', `banner-${kind}`], role: kind === 'error' ? 'alert' : undefined },
    el('div', { class: 'banner-body' },
      title && el('div', { class: 'banner-title' }, title),
      meta && el('div', { class: 'banner-meta' }, meta),
      body,
      comment && el('div', { class: 'banner-comment' }, comment)),
    actions && actions.length ? el('div', { class: 'row' }, actions) : null);
}

/**
 * ラベル: 値 の一覧（dl.kv）。
 * @param {Array<[string, any]>} items 値が null/undefined/'' のときは「—」
 * @param {{ wide?: boolean, className?: string }} [opts]
 */
export function kv(items, { wide = false, className } = {}) {
  const dl = el('dl', { class: ['kv', wide && 'kv-wide', className] });
  for (const [k, v] of items || []) {
    dl.appendChild(el('dt', k));
    dl.appendChild(el('dd', v === null || v === undefined || v === '' ? el('span', { class: 'muted' }, '—') : v));
  }
  return dl;
}

/**
 * 経過日数の表示（例: 3日）。
 * @param {number|null|undefined} days
 */
export function fmtDays(days) {
  if (days === null || days === undefined || days === '') return '';
  const n = Number(days);
  if (!Number.isFinite(n)) return String(days);
  return `${n}日`;
}
