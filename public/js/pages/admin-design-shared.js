/**
 * 設計画面（承認ルート #/admin/routes / 仕訳テンプレート #/admin/templates）の共通部品（F4 所有）。
 * admin-routes.js / admin-templates.js から import する。F3 の admin-common.js には依存しない（F4 で閉じる）。
 *
 * - chipPicker()      複数選択（選択済みをチップで表示 + select で追加）。部門・経費区分・支払方法・ロール・申請者の条件に使う
 * - jsonPane()        現在定義の JSON 表示・編集 → フォームへ反映 / コピー
 * - checkPanel()      validateRoute / validateTemplate の結果（errors / warnings）を右ペイン上部に表示
 * - rowOps()          行の上へ / 下へ / 削除 ボタン群（seq の振り直しは呼び出し側）
 * - helpDetails()     「項目の説明」折り畳み（各項目のツールチップ的な説明文）
 * - listFilterBar()   一覧のフィルタ行（状態・検索）。条件は hash のクエリに反映する
 * - errorsFromApi()   422 details（[{path|field,message}]）→ [{path,message}]。prefix（'route.' / 'template.'）を外す
 * - assignErrors()    [{path,message}] を「path → フィールド」の解決関数で振り分け、紐付かなかったものを返す
 * - copyText()        クリップボードへコピー（navigator.clipboard → 失敗時は textarea 選択にフォールバック）
 * - inUseBlock()      409 IN_USE の details を一覧表示
 *
 * 規約: style 属性は書かない。モジュールのトップレベルで document / window に触らない。
 */
import { el, button, field, createForm, badge, badgeText, banner, toast, fmtNumber } from '../core/ui.js';
import { buildHash } from '../core/router.js';

/** 一覧取得の上限（ルート・テンプレートは少数なのでページングせず全件） */
export const LIST_LIMIT = 500;

/**
 * エラーパスの正規化。'steps_json[0].approver_ref' → 'steps_json.0.approver_ref'
 * @param {string} p
 * @returns {string}
 */
export function normPath(p) {
  return String(p ?? '').replace(/\[(\d+)\]/g, '.$1').replace(/\//g, '.').replace(/^\./, '');
}

/**
 * 空値セル。
 */
export function dash() {
  return el('span', { class: 'muted' }, '—');
}

/**
 * ApiError.details（配列）を [{path, message}] に変換する。prefix を指定するとその接頭辞を外す（'route.' / 'template.'）。
 * @param {any} details
 * @param {string} [prefix]
 * @returns {Array<{path: string, message: string}>}
 */
export function errorsFromApi(details, prefix) {
  if (!Array.isArray(details)) return [];
  const out = [];
  for (const d of details) {
    if (!d) continue;
    if (typeof d === 'string') { out.push({ path: '', message: d }); continue; }
    let path = String(d.path ?? d.field ?? d.name ?? '');
    if (prefix && path.startsWith(prefix)) path = path.slice(prefix.length);
    out.push({ path, message: String(d.message ?? d.msg ?? JSON.stringify(d)) });
  }
  return out;
}

/**
 * エラーをフィールドへ振り分ける。
 * @param {Array<{path: string, message: string}>} errors
 * @param {(path: string) => (object|null)} resolve 正規化済み path（'steps_json.0.name'）→ フィールド（setError を持つ）。無ければ null
 * @returns {Array<{path: string, message: string}>} 紐付かなかったもの
 */
export function assignErrors(errors, resolve) {
  const rest = [];
  const grouped = new Map();
  for (const e of errors || []) {
    const p = normPath(e.path);
    if (!grouped.has(p)) grouped.set(p, []);
    grouped.get(p).push(e.message);
  }
  for (const [p, msgs] of grouped) {
    const f = p ? resolve(p) : null;
    if (f && typeof f.setError === 'function') f.setError(msgs.join(' / '));
    else for (const m of msgs) rest.push({ path: p, message: m });
  }
  return rest;
}

/**
 * 「path: message」の一覧要素（紐付かなかったエラーの表示用）。
 * @param {Array<{path: string, message: string}>} list
 */
export function errorList(list) {
  return el('ul', { class: 'help-list' }, (list || []).map((e) => el('li', e.path ? `${e.path}: ${e.message}` : e.message)));
}

/* ============================================================
   chipPicker: 複数選択
   ============================================================ */

/**
 * 複数選択（チップ + 追加 select）。値は options の value をそのまま保持する（数値 ID / 文字列コード）。
 * @param {{ name: string, label?: string, options: Array<{value:any,label:string}>, values?: any[], onChange?: (values: any[]) => void,
 *   help?: string, placeholder?: string, small?: boolean, inline?: boolean, emptyText?: string }} o
 * @returns {{ el: HTMLElement, value: any[], setValue(v: any[]): void, setOptions(opts: any[]): void, setError(msg: string|null): void, clearError(): void, hasError: boolean, name: string, focus(): void }}
 */
export function chipPicker(o) {
  let options = Array.isArray(o.options) ? [...o.options] : [];
  let values = Array.isArray(o.values) ? [...o.values] : [];
  const chips = el('div', { class: 'row' });
  const select = el('select', { class: ['select', 'select-sm', 'input-sm', 'input-w-md'], 'aria-label': `${o.label ?? o.name} を追加` });
  const errEl = el('div', { class: 'field-error' });
  const helpEl = o.help ? el('div', { class: 'field-help' }, o.help) : null;
  const labelEl = o.label ? el('div', { class: 'field-label' }, o.label) : null;
  const wrap = el('div', { class: ['field', o.inline && 'field-inline'], dataset: { field: o.name } }, labelEl, el('div', { class: 'stack-sm' }, chips, select), helpEl, errEl);

  const api = {
    el: wrap,
    name: o.name,
    hasError: false,
    get value() { return [...values]; },
    set value(v) { values = Array.isArray(v) ? [...v] : []; render(); },
    setValue(v) { api.value = v; },
    setOptions(opts) { options = Array.isArray(opts) ? [...opts] : []; render(); },
    setError(msg) {
      const m = msg ? String(msg) : '';
      errEl.textContent = m;
      wrap.classList.toggle('has-error', !!m);
      api.hasError = !!m;
    },
    clearError() { api.setError(null); },
    focus() { select.focus(); },
  };

  const labelFor = (v) => {
    const opt = options.find((x) => String(x.value) === String(v));
    return opt ? opt.label : `#${v}（マスタに無い値）`;
  };
  const emit = () => { if (o.onChange) o.onChange([...values]); };

  function render() {
    // チップ
    while (chips.firstChild) chips.removeChild(chips.firstChild);
    if (values.length === 0) {
      chips.appendChild(el('span', { class: 'muted text-sm' }, o.emptyText ?? '（指定なし）'));
    }
    for (const v of values) {
      const known = options.some((x) => String(x.value) === String(v));
      chips.appendChild(el('span', { class: 'chip', title: known ? undefined : 'マスタに存在しない値です（保存前に外してください）' },
        el('span', { class: known ? undefined : 'text-danger' }, labelFor(v)),
        el('button', {
          type: 'button', class: 'btn-link', 'aria-label': `${labelFor(v)} を外す`, title: '外す',
          on: { click: () => { values = values.filter((x) => String(x) !== String(v)); api.clearError(); render(); emit(); } },
        }, '×')));
    }
    // 追加 select（選択済みは除く）
    while (select.firstChild) select.removeChild(select.firstChild);
    select.appendChild(el('option', { value: '' }, o.placeholder ?? '追加…'));
    const remaining = options.filter((x) => !values.some((v) => String(v) === String(x.value)));
    for (const opt of remaining) select.appendChild(el('option', { value: String(opt.value) }, opt.label));
    select.disabled = remaining.length === 0;
  }
  select.addEventListener('change', () => {
    const raw = select.value;
    if (raw === '') return;
    const opt = options.find((x) => String(x.value) === raw);
    if (opt && !values.some((v) => String(v) === raw)) values.push(opt.value);
    api.clearError();
    render();
    emit();
  });
  render();
  return api;
}

/* ============================================================
   jsonPane: JSON 入出力
   ============================================================ */

/**
 * JSON 入出力ペイン。textarea に現在定義を表示し、編集→「フォームへ反映」で apply() を呼ぶ。
 * 利用者が textarea を編集した後は、apply / 「現在の定義を表示」まで自動更新しない（編集を上書きしない）。
 * @param {{ get: () => any, apply: (obj: any) => (string|void), help?: string, rows?: number, name?: string }} o
 *   apply はエラー文字列を返すと失敗（textarea 下に表示）。何も返さなければ成功
 * @returns {{ el: HTMLElement, refresh(force?: boolean): void, dirty: boolean, textarea: HTMLTextAreaElement }}
 */
export function jsonPane(o) {
  const ta = el('textarea', { class: ['textarea', 'json-area'], rows: o.rows || 18, spellcheck: 'false', 'aria-label': 'JSON 定義' });
  const errEl = el('div', { class: 'field-error' });
  const status = el('span', { class: 'hint' });
  const api = { el: null, dirty: false, textarea: ta };

  const setErr = (m) => { errEl.textContent = m ? String(m) : ''; ta.classList.toggle('has-error', !!m); };
  api.refresh = (force = false) => {
    if (api.dirty && !force) return;
    try { ta.value = JSON.stringify(o.get(), null, 2); } catch (e) { ta.value = ''; }
    api.dirty = false;
    setErr('');
    status.textContent = '';
  };
  ta.addEventListener('input', () => { api.dirty = true; status.textContent = '編集中（「フォームへ反映」で取り込み）'; });

  const applyBtn = button('フォームへ反映', {
    kind: 'primary', size: 'sm',
    onClick: () => {
      let obj;
      try { obj = JSON.parse(ta.value); } catch (e) { setErr(`JSON の構文が不正です: ${e.message}`); return; }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) { setErr('JSON はオブジェクト（{ … }）で指定してください'); return; }
      const err = o.apply(obj);
      if (err) { setErr(err); return; }
      api.dirty = false;
      api.refresh(true);
      toast('JSON をフォームへ反映しました', 'success');
    },
  });
  const showBtn = button('現在の定義を表示', { size: 'sm', onClick: () => { api.refresh(true); } });
  const copyBtn = button('コピー', { size: 'sm', onClick: async () => { await copyText(ta.value, ta); } });

  api.el = el('div', { class: 'stack-sm' },
    el('div', { class: 'row' }, showBtn, applyBtn, copyBtn, status),
    ta, errEl,
    o.help ? el('div', { class: 'hint' }, o.help) : null);
  api.refresh(true);
  return api;
}

/**
 * テキストをクリップボードへコピーする。
 * @param {string} text
 * @param {HTMLTextAreaElement|HTMLInputElement} [fallbackEl] 失敗時に選択状態にする要素
 */
export async function copyText(text, fallbackEl) {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      toast('コピーしました', 'success');
      return true;
    }
  } catch (e) { /* フォールバックへ */ }
  if (fallbackEl && fallbackEl.select) {
    fallbackEl.focus();
    fallbackEl.select();
    toast('クリップボードにアクセスできません。選択したテキストを Ctrl+C でコピーしてください', 'warn');
  } else {
    toast('クリップボードにアクセスできません', 'warn');
  }
  return false;
}

/* ============================================================
   checkPanel: 定義チェック結果
   ============================================================ */

/**
 * validateRoute / validateTemplate の結果表示。update({ errors, warnings }) で更新する。
 * @param {{ title?: string }} [o]
 * @returns {{ el: HTMLElement, update(result: { errors?: any[], warnings?: any[] }, opts?: { extra?: any[] }): void }}
 */
export function checkPanel(o = {}) {
  const body = el('div', { class: 'stack-sm' });
  const root = el('div', { class: 'stack-sm', role: 'status', 'aria-label': o.title ?? '定義チェック' }, body);
  const api = { el: root };
  api.update = (result, { extra } = {}) => {
    const errors = Array.isArray(result && result.errors) ? result.errors : [];
    const warnings = Array.isArray(result && result.warnings) ? result.warnings : [];
    while (body.firstChild) body.removeChild(body.firstChild);
    if (errors.length === 0 && warnings.length === 0) {
      body.appendChild(banner({ kind: 'success', title: '定義チェック: 問題ありません', body: el('div', { class: 'text-sm' }, '保存できます（保存時にサーバでも同じ検証を行います）') }));
    }
    if (errors.length) {
      body.appendChild(banner({
        kind: 'error', title: `エラー ${fmtNumber(errors.length)} 件（保存できません）`,
        body: el('ul', { class: 'help-list' }, errors.map((e) => el('li', e.path ? [el('span', { class: 'mono' }, normPath(e.path)), `: ${e.message}`] : e.message))),
      }));
    }
    if (warnings.length) {
      body.appendChild(banner({
        kind: 'warn', title: `警告 ${fmtNumber(warnings.length)} 件（保存はできます）`,
        body: el('ul', { class: 'help-list' }, warnings.map((w) => el('li', w.path ? [el('span', { class: 'mono' }, normPath(w.path)), `: ${w.message}`] : w.message))),
      }));
    }
    if (Array.isArray(extra) && extra.length) for (const x of extra) body.appendChild(x);
  };
  api.update({ errors: [], warnings: [] });
  return api;
}

/* ============================================================
   テーブル内フィールドのエラー集約
   ============================================================ */

/**
 * 表（ステップ表・行ルール表）の 1 行分のエラー受け皿。
 * セルは nowrap で長いメッセージが表を横に広げてしまうため、欄は赤枠だけにし、メッセージは行の全幅の欄（pre-wrap）にまとめて出す。
 * @returns {{ el: HTMLElement, setError(m: string|null): void, clearError(): void, field(fld: object, label?: string): object }}
 *   field(fld, label) は「fld を赤くし、メッセージを行の欄へ出す」フィールド互換オブジェクト（setError / clearError / focus / hasError）
 */
export function rowErrorSink() {
  const box = el('div', { class: 'field-error pre' });
  const msgs = [];
  const render = () => { box.textContent = msgs.join('\n'); };
  const sink = {
    el: box,
    setError(m) { if (m) { msgs.push(String(m)); render(); } },
    clearError() { msgs.length = 0; render(); },
    field(fld, label) {
      const target = fld && fld.el && fld.el.classList ? fld.el : null;
      return {
        el: fld ? fld.el : null,
        input: fld ? fld.input : null,
        get hasError() { return !!(target && target.classList.contains('has-error')); },
        setError(m) {
          if (target) target.classList.add('has-error');
          if (fld && fld.input && fld.input.setAttribute) fld.input.setAttribute('aria-invalid', 'true');
          sink.setError(label ? `${label}: ${m}` : m);
        },
        clearError() {
          if (target) target.classList.remove('has-error');
          if (fld && fld.input && fld.input.removeAttribute) fld.input.removeAttribute('aria-invalid');
        },
        focus() { if (fld && fld.focus) fld.focus(); },
      };
    },
  };
  return sink;
}

/* ============================================================
   行操作・説明
   ============================================================ */

/**
 * 行の 上へ / 下へ / 削除 ボタン群。
 * @param {{ index: number, count: number, onUp: () => void, onDown: () => void, onRemove: () => void, removeLabel?: string }} o
 */
export function rowOps({ index, count, onUp, onDown, onRemove, removeLabel = '削除' }) {
  return el('div', { class: 'btn-group' },
    button('↑', { size: 'xs', title: '上へ', disabled: index === 0, onClick: onUp }),
    button('↓', { size: 'xs', title: '下へ', disabled: index >= count - 1, onClick: onDown }),
    button(removeLabel, { kind: 'danger-outline', size: 'xs', title: 'この行を削除', onClick: onRemove }));
}

/**
 * 「項目の説明」折り畳み。
 * @param {string} summary
 * @param {Array<[string, string]>} items [項目名, 説明]
 */
export function helpDetails(summary, items) {
  const dl = el('dl', { class: 'kv' });
  for (const [k, v] of items) {
    dl.appendChild(el('dt', k));
    dl.appendChild(el('dd', { class: 'text-sm' }, v));
  }
  return el('details', { class: 'stepper-prev' }, el('summary', summary), el('div', { class: 'mt-2' }, dl));
}

/**
 * 一覧のフィルタ行（検索 / クリア）。値は hash のクエリへ反映して再描画する（戻る操作で条件が再現される）。
 * @param {{ app: object, hashPath: string, query: Record<string,string>, fields: object[] }} o
 * @returns {HTMLElement}
 */
export function listFilterBar({ app, hashPath, query, fields }) {
  const form = createForm({
    fields,
    layout: 'row',
    actions: [
      el('button', { type: 'submit', class: 'btn btn-secondary' }, '検索'),
      button('クリア', { kind: 'ghost', onClick: () => app.navigate(buildHash(hashPath)) }),
    ],
    onSubmit: (values) => {
      const next = {};
      for (const [k, v] of Object.entries(values)) if (v !== null && v !== undefined && v !== '' && v !== false) next[k] = v === true ? '1' : v;
      app.navigate(buildHash(hashPath, next));
    },
  });
  void query;
  return form.el;
}

/**
 * 有効 / 無効のフィルタ select。
 * @param {Record<string,string>} query
 */
export function activeFilter(query) {
  return field.select({
    name: 'is_active', label: '状態', small: true, size: 'sm', placeholder: 'すべて',
    options: [{ value: '1', label: '有効のみ' }, { value: '0', label: '無効のみ' }],
    value: query.is_active ?? '',
  });
}

/**
 * 検索 input。
 * @param {Record<string,string>} query
 * @param {string} [placeholder]
 */
export function qFilter(query, placeholder = 'コード・名称') {
  return field.text({ name: 'q', label: '検索', small: true, size: 'md', placeholder, value: query.q ?? '', type: 'search' });
}

/**
 * 既定バッジ（1 なら「既定」）。
 * @param {number|boolean} v
 */
export function defaultBadge(v) {
  return Number(v) === 1 || v === true ? badgeText('既定', 'ok') : dash();
}

/**
 * 有効バッジ。
 * @param {number|boolean} v
 */
export function activeBadge(v) {
  return badge(Number(v) === 1 || v === true ? 1 : 0, 'bool');
}

/**
 * POST / PUT 応答の warnings をトーストで表示する。
 * @param {Array<{path?: string, message: string}>} warnings
 */
export function showWarnings(warnings) {
  const list = (Array.isArray(warnings) ? warnings : []).map((w) => (typeof w === 'string' ? w : w && w.message)).filter(Boolean);
  if (list.length) toast(list.join('\n'), 'warn', { duration: 8000 });
}

/**
 * 409 IN_USE の details（FK 参照 {table,label,count} / JSON 参照 {table,code,name,path}）の一覧要素。
 * @param {any} details
 */
export function inUseBlock(details) {
  const items = Array.isArray(details) ? details : [];
  if (!items.length) return el('div', { class: 'hint' }, '（参照の内訳はありません）');
  return el('ul', { class: 'help-list' }, items.map((d) => {
    if (!d || typeof d !== 'object') return el('li', String(d));
    if (d.count !== undefined) return el('li', `${d.label ?? d.table}: ${fmtNumber(d.count)} 件`);
    return el('li', `${d.table ?? ''} ${d.code ?? ''} ${d.name ?? ''}`.trim(), d.path ? el('span', { class: 'muted' }, `（${d.path}）`) : null);
  }));
}

/**
 * 整数化（空・不正は null）。
 * @param {any} v
 * @returns {number|null}
 */
export function intOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isInteger(n) ? n : null;
}

/**
 * 更新日時セル用の短い文言。
 * @param {object|null} m マスタ配列の要素（無ければ '#id'）
 */
export function nameOf(m, id, fallback = '#') {
  return m ? m.name : `${fallback}${id}`;
}
