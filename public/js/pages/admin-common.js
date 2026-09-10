/**
 * 管理画面の共通部品（F3 所有）。admin-users.js / admin-masters.js / admin-audit.js / admin-tasks.js から import する。
 *
 * - listPage(): 「ページヘッダ + フィルタフォーム + テーブル + ページング」の一覧画面の骨組み。
 *               フィルタ・ページ位置は hash のクエリに反映し（buildHash → app.navigate）、戻る操作で再現できる。
 *               reload() で同じ条件を再取得して行だけ差し替える（保存・削除後に使う）。
 * - showWarnings(): POST / PUT 応答の warnings[{path,message}] をトーストで表示
 * - showInUse(): 409 IN_USE の details（FK 参照 / JSON 参照）を「参照している定義」としてモーダル表示。無効化の導線付き
 * - ensureOption(): select の options に現在値（無効化済みなど一覧に無い値）を補う
 * - activeFilterField() / qFilterField(): 共通のフィルタ項目
 *
 * 規約: style 属性は書かない。モジュールのトップレベルで document / window に触らない。
 */
import {
  el, button, field, createForm, table, pagination, pageHeader, card, modal, toast, loading, replace, fmtNumber, link,
} from '../core/ui.js';
import { buildHash } from '../core/router.js';

/** 一覧の 1 ページ件数 */
export const PAGE_LIMIT = 50;

/** 監査ログ・IN_USE 表示で使うテーブル名 → 日本語 */
export const TABLE_LABELS = Object.freeze({
  users: 'ユーザー', departments: '部門', accounts: '勘定科目', tax_codes: '税区分', expense_categories: '経費区分',
  payment_methods: '支払方法', roles: 'ロール', approval_routes: '承認ルート', journal_templates: '仕訳テンプレート',
  expense_reports: '申請', expense_lines: '申請明細', approval_tasks: '承認タスク', approval_task_candidates: '承認候補者',
  approval_history: '承認履歴', journal_entries: '仕訳', journal_lines: '仕訳行', app_settings: '設定', database: 'データベース',
  sessions: 'セッション', user_roles: 'ユーザーロール',
});

/**
 * クエリの offset を非負整数に正規化する。
 * @param {string|number|undefined} v
 * @returns {number}
 */
export function toOffset(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/**
 * テーブル名の表示名（無ければそのまま）。
 * @param {string|null|undefined} t
 */
export function tableLabel(t) {
  if (t === null || t === undefined || t === '') return '';
  return TABLE_LABELS[t] ?? String(t);
}

/**
 * warnings をトーストで表示する（保存自体は成功しているので warn 種別）。
 * @param {Array<{path?: string, message: string}|string>|null|undefined} warnings
 * @param {{ prefix?: string }} [opts]
 */
export function showWarnings(warnings, { prefix } = {}) {
  const list = (Array.isArray(warnings) ? warnings : []).map((w) => (typeof w === 'string' ? w : w && w.message)).filter(Boolean);
  if (!list.length) return;
  toast((prefix ? `${prefix}\n` : '') + list.join('\n'), 'warn', { duration: 8000 });
}

/**
 * 409 IN_USE の details を「参照している定義」の一覧要素にする。
 * FK 参照 `{table, column, label, count}`、JSON 参照 `{table, id, code, name, path}`、システムロール `{reason:'SYSTEM_ROLE'}` を判別する。
 * @param {any} details
 * @returns {HTMLElement}
 */
export function inUseList(details) {
  const items = Array.isArray(details) ? details : [];
  const ul = el('ul', { class: 'help-list' });
  if (!items.length) {
    ul.appendChild(el('li', '（参照の内訳はありません）'));
    return ul;
  }
  for (const d of items) {
    if (!d || typeof d !== 'object') { ul.appendChild(el('li', String(d))); continue; }
    if (d.reason === 'SYSTEM_ROLE') {
      ul.appendChild(el('li', `システムロール「${d.code ?? ''}」は削除できません（本体の権限判定で使用）`));
    } else if (d.count !== undefined) {
      ul.appendChild(el('li', `${d.label ?? tableLabel(d.table)}: ${fmtNumber(d.count)} 件`));
    } else if (d.table === 'approval_routes' || d.table === 'journal_templates') {
      const hash = buildHash(d.table === 'approval_routes' ? '/admin/routes' : '/admin/templates', { id: d.id });
      ul.appendChild(el('li',
        `${tableLabel(d.table)} `,
        link(`${d.code ?? ''} ${d.name ?? ''}`.trim() || `#${d.id}`, hash),
        d.path ? el('span', { class: 'muted' }, `（${d.path}）`) : null));
    } else {
      ul.appendChild(el('li', `${tableLabel(d.table)} ${d.code ?? ''} ${d.name ?? ''}`.trim(), d.path ? el('span', { class: 'muted' }, `（${d.path}）`) : null));
    }
  }
  return ul;
}

/**
 * 409 IN_USE をモーダルで表示する。onDisable を渡すと「無効化する」ボタンを出す（削除できないときの代替導線）。
 * @param {import('../core/api.js').ApiError} err
 * @param {{ title?: string, onDisable?: () => Promise<any>|any, disableLabel?: string }} [opts]
 * @returns {Promise<any>} モーダルが閉じたら解決（無効化を実行したら true）
 */
export function showInUse(err, { title = '使用中のため実行できません', onDisable, disableLabel = '無効化する' } = {}) {
  err.handled = true;
  const actions = [{ label: '閉じる' }];
  if (onDisable) {
    actions.push({
      label: disableLabel, kind: 'danger',
      onClick: async ({ close }) => { await onDisable(); close(true); },
    });
  }
  const m = modal({
    title,
    size: 'md',
    body: el('div', { class: 'stack' },
      el('div', { class: 'modal-message' }, err.message),
      el('div', { class: 'text-strong' }, '参照している定義'),
      inUseList(err.details),
      el('div', { class: 'hint' }, onDisable
        ? '参照がある間は削除できません。使用を止める場合は無効化してください（有効な承認ルート／仕訳テンプレートが参照している場合は、先にそちらを無効化または修正します）。'
        : '有効な承認ルート／仕訳テンプレートが参照している場合は、先にそちらを無効化または修正してから再実行してください。')),
    actions,
  });
  return m.closed;
}

/**
 * select の options に現在値が無ければ補う（無効化済みマスタなど一覧に含まれない値を編集時に落とさない）。
 * @param {Array<{value:any,label:string}>} options
 * @param {any} value 現在値（null / undefined / '' は何もしない）
 * @param {string} [label] 表示名（無ければ '#値'）
 * @returns {Array<{value:any,label:string}>}
 */
export function ensureOption(options, value, label) {
  const list = Array.isArray(options) ? [...options] : [];
  if (value === null || value === undefined || value === '') return list;
  if (list.some((o) => String(o.value) === String(value))) return list;
  list.push({ value, label: label ? `${label}（無効）` : `#${value}（無効）` });
  return list;
}

/**
 * 有効 / 無効のフィルタ select（'' すべて / '1' 有効 / '0' 無効）。
 * @param {Record<string,string>} query
 * @param {{ label?: string, name?: string }} [opts]
 */
export function activeFilterField(query, { label = '状態', name = 'is_active' } = {}) {
  return field.select({
    name, label, small: true, size: 'sm', placeholder: 'すべて',
    options: [{ value: '1', label: '有効のみ' }, { value: '0', label: '無効のみ' }],
    value: query[name] ?? '',
  });
}

/**
 * キーワード検索のフィルタ input。
 * @param {Record<string,string>} query
 * @param {{ placeholder?: string, label?: string, name?: string }} [opts]
 */
export function qFilterField(query, { placeholder = 'コード・名称', label = '検索', name = 'q' } = {}) {
  return field.text({ name, label, small: true, size: 'md', placeholder, value: query[name] ?? '', type: 'search' });
}

/**
 * 一覧画面の骨組みを描画する。
 *
 * @param {HTMLElement} container ページのコンテナ
 * @param {{
 *   app: object, title: string, subtitle?: any, hashPath: string, query: Record<string,string>,
 *   headerActions?: any[], before?: any, filterFields?: object[], limit?: number,
 *   load: (paging: { limit: number, offset: number }) => Promise<{ items: any[], total: number }>,
 *   columns: (helpers: { reload: () => Promise<any> }) => Array<object>,
 *   empty?: string, rowClass?: (row: any) => any, onRowClick?: (row: any) => void, compact?: boolean,
 *   afterTable?: (result: any) => any,
 * }} o
 * @returns {Promise<{ reload: () => Promise<any>, state: { items: any[], total: number, offset: number }, filterForm: object|null, body: HTMLElement }>}
 */
export async function listPage(container, o) {
  const { app, title, subtitle, hashPath, query = {}, headerActions = [], before, filterFields = [], limit = PAGE_LIMIT, load, columns, empty, rowClass, onRowClick, compact = false } = o;
  container.appendChild(pageHeader(title, { subtitle, actions: headerActions }));
  if (before) container.appendChild(before);

  let filterForm = null;
  if (filterFields.length) {
    filterForm = createForm({
      fields: filterFields,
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
    container.appendChild(card({ body: filterForm.el }).el);
  }

  const body = el('div', { class: 'stack-sm' }, loading());
  container.appendChild(body);
  const state = { items: [], total: 0, offset: toOffset(query.offset) };
  const helpers = { reload: async () => null };
  let wrap = null;
  let pager = null;

  const reload = async () => {
    const r = await load({ limit, offset: state.offset });
    state.items = Array.isArray(r && r.items) ? r.items : [];
    state.total = Number(r && r.total) || 0;
    if (!wrap) {
      wrap = table({ columns: columns(helpers), rows: state.items, empty, rowClass, onRowClick, compact });
      pager = pagination({
        total: state.total, limit, offset: state.offset,
        onChange: (off) => app.navigate(buildHash(hashPath, { ...query, offset: off > 0 ? off : undefined })),
      });
      replace(body, wrap, pager);
    } else {
      wrap.update(state.items);
      pager.update({ total: state.total, limit, offset: state.offset });
    }
    if (o.afterTable) o.afterTable(r);
    return r;
  };
  helpers.reload = reload;
  await reload();
  return { reload, state, filterForm, body };
}

/**
 * 「—」プレースホルダ（空値のセル用）。
 */
export function dash() {
  return el('span', { class: 'muted' }, '—');
}

/**
 * コード + 名称のセル（例: 「6110 旅費交通費」）。
 * @param {string|null|undefined} code
 * @param {string|null|undefined} name
 */
export function codeNameCell(code, name) {
  if (!code && !name) return dash();
  return el('span', { class: 'nowrap' }, code ? el('span', { class: 'mono' }, String(code)) : null, code && name ? ' ' : '', name ?? '');
}
