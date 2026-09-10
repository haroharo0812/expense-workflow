/**
 * 汎用マスタ CRUD 画面（F3 所有）
 *   #/admin/departments  部門        GET/POST/PUT/DELETE /api/admin/departments(/:id)
 *   #/admin/accounts     勘定科目    /api/admin/accounts(/:code)
 *   #/admin/tax-codes    税区分      /api/admin/tax-codes(/:code)
 *   #/admin/categories   経費区分    /api/admin/categories(/:id)
 *   #/admin/payment-methods 支払方法 /api/admin/payment-methods(/:id)
 *   #/admin/roles        ロール      /api/admin/roles(/:code)（is_active なし。削除のみ）
 *
 * 設定オブジェクト（MASTERS）の 列定義・フォーム項目定義・PK から、
 *   一覧（is_active フィルタ・検索・ページング）+ 作成/編集モーダル + 無効化/有効化 + 削除
 * を生成する。応答形は docs/dev/API_SHAPES.md の B3 節（実測値）に従う:
 *   - 一覧 { items, total }（非有効も含む。?is_active=1 で有効のみ）
 *   - POST 201 / PUT 200 → 行 + warnings[{path,message}]（トーストで表示）
 *   - DELETE → 参照なし { deleted:1 } / 参照あり 409 IN_USE（details を「参照している定義」として表示し、無効化を案内）
 *   - PUT {is_active:0} も有効ルート／テンプレートの JSON 参照があれば 409 IN_USE
 *
 * モジュールのトップレベルで document / window に触らない。
 */
import {
  el, button, field, createForm, modal, confirm, toast, badgeText, handleApiError, fmtPercent, fmtDate, labelOf, dictOptions,
  ACCOUNT_KIND, SETTLEMENT_TYPE,
} from '../core/ui.js';
import { listPage, showWarnings, showInUse, ensureOption, activeFilterField, qFilterField, dash, codeNameCell } from './admin-common.js';

/** 控除割合の選択肢（SPEC 4.1 deductible_rate CHECK） */
const DEDUCTIBLE_OPTIONS = [100, 80, 50, 0].map((v) => ({ value: String(v), label: `${v}%` }));

/**
 * 表示順フィールド（共通）。
 * @param {object|null} row
 */
function sortOrderField(row) {
  return field.number({ name: 'sort_order', label: '表示順', value: row ? row.sort_order : 0, size: 'xs', min: -999999, max: 999999, help: '小さい順に並びます' });
}

/**
 * 有効フラグのチェックボックス（共通）。
 * @param {object|null} row
 */
function activeField(row) {
  return field.checkbox({ name: 'is_active', label: '有効', checked: row ? Number(row.is_active) === 1 : true });
}

/**
 * 数値入力の値を送信用に整える（空・不正は既定値）。
 * @param {number|null} v
 * @param {number} def
 */
function intOr(v, def) {
  return v === null || v === undefined || Number.isNaN(v) ? def : v;
}

/**
 * 期間セル（valid_from〜valid_to）。
 * @param {{ valid_from?: string|null, valid_to?: string|null }} r
 */
function periodCell(r) {
  if (!r.valid_from && !r.valid_to) return dash();
  return el('span', { class: 'nowrap' }, `${fmtDate(r.valid_from) || '…'}〜${fmtDate(r.valid_to) || '…'}`);
}

/**
 * マスタごとの設定。
 * @typedef {object} MasterConfig
 * @property {string} path       API パスのセグメント（/api/admin/<path>）
 * @property {string} hashPath   画面 hash（'/admin/<...>'）
 * @property {string} title      画面タイトル
 * @property {string} label      1 件の呼び名（確認メッセージ用）
 * @property {'id'|'code'} pk    主キー
 * @property {boolean} hasActive is_active 列があるか
 * @property {string} [searchPlaceholder]
 * @property {(query: object, store: object) => object[]} [extraFilters] 追加のフィルタ項目
 * @property {(store: object) => object[]} columns 表示列（操作列は自動で末尾に付く）
 * @property {(row: object|null, store: object) => object[]} formFields 作成(null)/編集(row) のフォーム項目
 * @property {(values: object, row: object|null) => object} toBody 送信ボディ
 * @property {(row: object) => boolean} [canDelete] 削除ボタンを出すか（既定 true）
 * @property {(row: object) => string} [rowLabel] 確認メッセージ用の表示名（既定 name）
 */

/** @type {Record<string, MasterConfig>} */
const MASTERS = {
  departments: {
    path: 'departments', hashPath: '/admin/departments', title: '部門', label: '部門', pk: 'id', hasActive: true,
    searchPlaceholder: 'コード・部門名',
    columns: () => [
      { key: 'code', label: 'コード', render: (r) => el('span', { class: 'mono' }, r.code) },
      { key: 'name', label: '部門名', className: 'wrap' },
      { key: 'parent_name', label: '上位部門', render: (r) => (r.parent_id ? codeNameCell(r.parent_code, r.parent_name) : dash()) },
      {
        key: 'manager_name', label: '部門長',
        render: (r) => (r.manager_user_id
          ? el('span', { class: 'nowrap' }, r.manager_name ?? `#${r.manager_user_id}`, r.manager_login_id ? el('span', { class: 'muted text-sm' }, `（${r.manager_login_id}）`) : null,
            Number(r.manager_is_active) === 0 ? [' ', badgeText('無効ユーザー', 'warn')] : null)
          : el('span', { class: 'text-warn' }, '未設定')),
      },
      { key: 'user_count', label: '所属', num: true, title: '所属する有効ユーザー数' },
      { key: 'child_count', label: '配下', num: true, title: '有効な直下部門数' },
      { key: 'sort_order', label: '表示順', num: true },
      { key: 'is_active', label: '状態', badge: 'bool' },
    ],
    formFields: (row, store) => [
      field.text({ name: 'code', label: '部門コード', required: true, maxlength: 50, value: row?.code, mono: true, help: '英数字・_・-（50 文字以内）' }),
      field.text({ name: 'name', label: '部門名', required: true, maxlength: 100, value: row?.name }),
      field.select({
        name: 'parent_id', label: '上位部門', number: true, placeholder: 'なし（最上位）',
        options: ensureOption(store.departmentOptions().filter((o) => !row || Number(o.value) !== Number(row.id)), row?.parent_id, row?.parent_name),
        value: row?.parent_id,
        help: '自部門・配下の部門は指定できません（循環）',
      }),
      field.select({
        name: 'manager_user_id', label: '部門長', number: true, placeholder: '未設定',
        options: ensureOption(store.userOptions(), row?.manager_user_id, row?.manager_name),
        value: row?.manager_user_id,
        help: '未設定のときは上位部門の部門長に解決されます（DEPT_MANAGER ステップ）',
      }),
      sortOrderField(row),
      activeField(row),
    ],
    toBody: (v) => ({
      code: v.code, name: v.name, parent_id: v.parent_id ?? null, manager_user_id: v.manager_user_id ?? null,
      sort_order: intOr(v.sort_order, 0), is_active: v.is_active ? 1 : 0,
    }),
  },

  accounts: {
    path: 'accounts', hashPath: '/admin/accounts', title: '勘定科目', label: '勘定科目', pk: 'code', hasActive: true,
    searchPlaceholder: 'コード・科目名',
    extraFilters: (query) => [
      field.select({ name: 'kind', label: '区分', small: true, size: 'sm', placeholder: 'すべて', options: dictOptions(ACCOUNT_KIND), value: query.kind ?? '' }),
    ],
    columns: () => [
      { key: 'code', label: 'コード', render: (r) => el('span', { class: 'mono' }, r.code) },
      { key: 'name', label: '科目名', className: 'wrap' },
      { key: 'kind', label: '区分', render: (r) => labelOf(ACCOUNT_KIND, r.kind) },
      { key: 'sort_order', label: '表示順', num: true },
      { key: 'is_active', label: '状態', badge: 'bool' },
    ],
    formFields: (row) => [
      row
        ? field.readonly({ name: 'code', label: '科目コード', value: row.code })
        : field.text({ name: 'code', label: '科目コード', required: true, maxlength: 20, mono: true, help: '英数字・_・-（20 文字以内）。作成後は変更できません' }),
      field.text({ name: 'name', label: '科目名', required: true, maxlength: 100, value: row?.name }),
      field.select({ name: 'kind', label: '科目区分', required: true, options: dictOptions(ACCOUNT_KIND, { withCode: true }), value: row?.kind }),
      sortOrderField(row),
      activeField(row),
    ],
    toBody: (v, row) => ({
      ...(row ? {} : { code: v.code }),
      name: v.name, kind: v.kind, sort_order: intOr(v.sort_order, 0), is_active: v.is_active ? 1 : 0,
    }),
  },

  tax_codes: {
    path: 'tax-codes', hashPath: '/admin/tax-codes', title: '税区分', label: '税区分', pk: 'code', hasActive: true,
    searchPlaceholder: 'コード・税区分名',
    columns: () => [
      { key: 'code', label: 'コード', render: (r) => el('span', { class: 'mono' }, r.code) },
      { key: 'name', label: '税区分名', className: 'wrap' },
      { key: 'rate', label: '税率', num: true, render: (r) => fmtPercent(r.rate) },
      { key: 'deductible_rate', label: '控除', num: true, render: (r) => fmtPercent(r.deductible_rate), title: '仕入税額控除割合' },
      { key: 'tax_account_code', label: '仮払消費税科目', render: (r) => codeNameCell(r.tax_account_code, r.tax_account_name) },
      { key: 'valid_from', label: '有効期間', render: periodCell },
      { key: 'sort_order', label: '表示順', num: true },
      { key: 'is_active', label: '状態', badge: 'bool' },
    ],
    formFields: (row, store) => [
      row
        ? field.readonly({ name: 'code', label: '税区分コード', value: row.code })
        : field.text({ name: 'code', label: '税区分コード', required: true, maxlength: 20, mono: true, help: '英数字・_・-（20 文字以内）。作成後は変更できません' }),
      field.text({ name: 'name', label: '税区分名', required: true, maxlength: 100, value: row?.name }),
      field.number({ name: 'rate', label: '税率（%）', required: true, min: 0, max: 100, size: 'xs', value: row ? row.rate : 10, help: '百分率の整数（10 / 8 / 0）' }),
      field.select({ name: 'deductible_rate', label: '控除割合', required: true, placeholder: false, options: DEDUCTIBLE_OPTIONS, value: row ? String(row.deductible_rate) : '100', help: '適格請求書なしの経過措置は 80% / 50%' }),
      field.select({
        name: 'tax_account_code', label: '仮払消費税科目', placeholder: 'なし',
        options: ensureOption(store.accountOptions(), row?.tax_account_code, row?.tax_account_code ? `${row.tax_account_code} ${row.tax_account_name ?? ''}` : null),
        value: row?.tax_account_code, help: '税抜経理テンプレートの TAX 行で使う科目。課税の税区分では必須相当',
      }),
      field.date({ name: 'valid_from', label: '有効開始日', value: row?.valid_from }),
      field.date({ name: 'valid_to', label: '有効終了日', value: row?.valid_to, help: '明細日付が期間外の税区分は提出時に 422 になります' }),
      sortOrderField(row),
      activeField(row),
    ],
    toBody: (v, row) => ({
      ...(row ? {} : { code: v.code }),
      name: v.name, rate: intOr(v.rate, 0), deductible_rate: Number(v.deductible_rate ?? 100), tax_account_code: v.tax_account_code ?? null,
      valid_from: v.valid_from || null, valid_to: v.valid_to || null, sort_order: intOr(v.sort_order, 0), is_active: v.is_active ? 1 : 0,
    }),
  },

  categories: {
    path: 'categories', hashPath: '/admin/categories', title: '経費区分', label: '経費区分', pk: 'id', hasActive: true,
    searchPlaceholder: 'コード・区分名',
    columns: () => [
      { key: 'code', label: 'コード', render: (r) => el('span', { class: 'mono' }, r.code) },
      { key: 'name', label: '区分名', className: 'wrap' },
      { key: 'account_code', label: '勘定科目', render: (r) => codeNameCell(r.account_code, r.account_name) },
      { key: 'default_tax_code', label: '既定税区分', render: (r) => codeNameCell(r.default_tax_code, r.default_tax_code_name) },
      { key: 'sort_order', label: '表示順', num: true },
      { key: 'is_active', label: '状態', badge: 'bool' },
    ],
    formFields: (row, store) => [
      field.text({ name: 'code', label: '区分コード', required: true, maxlength: 50, value: row?.code, mono: true, help: '英数字・_・-（50 文字以内）' }),
      field.text({ name: 'name', label: '区分名', required: true, maxlength: 100, value: row?.name }),
      field.select({
        name: 'account_code', label: '勘定科目', required: true,
        options: ensureOption(store.accountOptions(), row?.account_code, row?.account_code ? `${row.account_code} ${row.account_name ?? ''}` : null),
        value: row?.account_code, help: '費用科目（EXPENSE）を推奨。他の区分を選ぶと警告が出ます',
      }),
      field.select({
        name: 'default_tax_code', label: '既定税区分', required: true,
        options: ensureOption(store.taxCodeOptions(), row?.default_tax_code, row?.default_tax_code_name),
        value: row?.default_tax_code, help: '明細で区分を選んだときに自動設定される税区分',
      }),
      sortOrderField(row),
      activeField(row),
    ],
    toBody: (v) => ({
      code: v.code, name: v.name, account_code: v.account_code ?? null, default_tax_code: v.default_tax_code ?? null,
      sort_order: intOr(v.sort_order, 0), is_active: v.is_active ? 1 : 0,
    }),
  },

  payment_methods: {
    path: 'payment-methods', hashPath: '/admin/payment-methods', title: '支払方法', label: '支払方法', pk: 'id', hasActive: true,
    searchPlaceholder: 'コード・支払方法名',
    columns: () => [
      { key: 'code', label: 'コード', render: (r) => el('span', { class: 'mono' }, r.code) },
      { key: 'name', label: '支払方法名', className: 'wrap' },
      { key: 'credit_account_code', label: '貸方科目', render: (r) => codeNameCell(r.credit_account_code, r.credit_account_name) },
      { key: 'settlement_type', label: '精算種別', render: (r) => labelOf(SETTLEMENT_TYPE, r.settlement_type) },
      { key: 'sort_order', label: '表示順', num: true },
      { key: 'is_active', label: '状態', badge: 'bool' },
    ],
    formFields: (row, store) => [
      field.text({ name: 'code', label: '支払方法コード', required: true, maxlength: 50, value: row?.code, mono: true, help: '英数字・_・-（50 文字以内）' }),
      field.text({ name: 'name', label: '支払方法名', required: true, maxlength: 100, value: row?.name }),
      field.select({
        name: 'credit_account_code', label: '貸方科目', required: true,
        options: ensureOption(store.accountOptions(), row?.credit_account_code, row?.credit_account_code ? `${row.credit_account_code} ${row.credit_account_name ?? ''}` : null),
        value: row?.credit_account_code, help: '承認仕訳の貸方（未払金・仮払金など）。負債・資産科目を推奨',
      }),
      field.select({
        name: 'settlement_type', label: '精算種別', required: true, options: dictOptions(SETTLEMENT_TYPE, { withCode: true }), value: row?.settlement_type,
        help: 'REIMBURSE の明細がある申請だけ支払仕訳の対象になります',
      }),
      sortOrderField(row),
      activeField(row),
    ],
    toBody: (v) => ({
      code: v.code, name: v.name, credit_account_code: v.credit_account_code ?? null, settlement_type: v.settlement_type ?? null,
      sort_order: intOr(v.sort_order, 0), is_active: v.is_active ? 1 : 0,
    }),
  },

  roles: {
    path: 'roles', hashPath: '/admin/roles', title: 'ロール', label: 'ロール', pk: 'code', hasActive: false,
    searchPlaceholder: 'コード・ロール名',
    columns: () => [
      { key: 'code', label: 'コード', render: (r) => el('span', { class: 'mono' }, r.code) },
      { key: 'name', label: 'ロール名', className: 'wrap' },
      { key: 'is_system', label: '種別', render: (r) => (Number(r.is_system) === 1 ? badgeText('システム', 'info') : badgeText('追加', 'muted')) },
      { key: 'user_count', label: '保持ユーザー', num: true, title: '有効ユーザーのみ' },
    ],
    formFields: (row) => [
      row
        ? field.readonly({ name: 'code', label: 'ロールコード', value: row.code })
        : field.text({ name: 'code', label: 'ロールコード', required: true, maxlength: 30, mono: true, help: '英大文字で始まり、英大文字・数字・_ のみ（30 文字以内）。承認ステップの ROLE 指定に使います。作成後は変更できません' }),
      field.text({ name: 'name', label: 'ロール名', required: true, maxlength: 100, value: row?.name }),
    ],
    toBody: (v, row) => ({ ...(row ? {} : { code: v.code }), name: v.name }),
    canDelete: (row) => Number(row.is_system) !== 1,
  },
};

/**
 * 行の主キー値。
 * @param {MasterConfig} cfg @param {object} row
 */
function pkOf(cfg, row) {
  return cfg.pk === 'id' ? row.id : row.code;
}

/**
 * 確認メッセージ用の表示名。
 * @param {MasterConfig} cfg @param {object} row
 */
function rowLabel(cfg, row) {
  if (cfg.rowLabel) return cfg.rowLabel(row);
  return `${cfg.label}「${row.name ?? row.code ?? pkOf(cfg, row)}」`;
}

/**
 * 作成 / 編集モーダルを開く。保存に成功したら true を解決する。
 * @param {MasterConfig} cfg
 * @param {object|null} row 編集対象（null = 作成）
 * @param {object} app
 * @returns {Promise<boolean>}
 */
function openEditor(cfg, row, app) {
  const isCreate = !row;
  const fields = cfg.formFields(row, app.store);
  let saved = false;
  let closeModal = null;

  /**
   * 保存処理（Enter によるフォーム送信と「保存」ボタンの両方から呼ぶ）。例外は内部で表示し、外へ投げない。
   */
  const save = async () => {
    form.clearErrors();
    const body = cfg.toBody(form.values(), row);
    let res;
    try {
      res = isCreate
        ? await app.api.post(`/admin/${cfg.path}`, body)
        : await app.api.put(`/admin/${cfg.path}/${encodeURIComponent(pkOf(cfg, row))}`, body);
    } catch (e) {
      if (e.name === 'ApiError' && e.status === 409 && e.code === 'IN_USE') { await showInUse(e, { title: '使用中のため無効化できません' }); return; }
      if (e.name === 'ApiError' && e.status === 409) { form.setSummary(e.message); e.handled = true; return; }
      handleApiError(e, { form }); // 422 は項目へ紐付け、他はトースト
      form.focusFirstError();
      return;
    }
    saved = true;
    toast(isCreate ? '登録しました' : '保存しました', 'success');
    showWarnings(res && res.warnings);
    if (closeModal) closeModal(true);
  };
  const form = createForm({ fields, layout: 'row-2', onSubmit: () => save() });
  const m = modal({
    title: `${cfg.title}の${isCreate ? '新規作成' : '編集'}`,
    size: 'md',
    body: form.el,
    actions: [
      { label: 'キャンセル' },
      { label: '保存', kind: 'primary', onClick: () => save() },
    ],
  });
  closeModal = m.close;
  return m.closed.then(() => saved);
}

/**
 * 有効 / 無効を切り替える（PUT {is_active}）。
 * @param {MasterConfig} cfg @param {object} row @param {object} app
 * @returns {Promise<boolean>} 変更したら true
 */
async function toggleActive(cfg, row, app) {
  const toActive = Number(row.is_active) !== 1;
  const label = rowLabel(cfg, row);
  const msg = toActive
    ? `${label}を有効にします。よろしいですか？`
    : `${label}を無効化します。新しい申請・設定では選択できなくなります（過去のデータは保持されます）。よろしいですか？`;
  if (!(await confirm(msg, { okLabel: toActive ? '有効化' : '無効化', danger: !toActive }))) return false;
  try {
    const res = await app.api.put(`/admin/${cfg.path}/${encodeURIComponent(pkOf(cfg, row))}`, { is_active: toActive ? 1 : 0 });
    toast(toActive ? '有効にしました' : '無効化しました', 'success');
    showWarnings(res && res.warnings);
    return true;
  } catch (e) {
    if (e.name === 'ApiError' && e.status === 409 && e.code === 'IN_USE') { await showInUse(e, { title: '使用中のため無効化できません' }); return false; }
    handleApiError(e);
    return false;
  }
}

/**
 * 削除する（DELETE）。参照ありの 409 IN_USE は内訳を表示し、無効化の導線を出す。
 * @param {MasterConfig} cfg @param {object} row @param {object} app
 * @returns {Promise<boolean>} 削除または無効化したら true
 */
async function removeRow(cfg, row, app) {
  const label = rowLabel(cfg, row);
  if (!(await confirm(`${label}を削除します。この操作は取り消せません。よろしいですか？\n（申請・仕訳・ルート等から参照されている場合は削除できません）`, { okLabel: '削除', danger: true }))) return false;
  try {
    await app.api.del(`/admin/${cfg.path}/${encodeURIComponent(pkOf(cfg, row))}`);
    toast('削除しました', 'success');
    return true;
  } catch (e) {
    if (e.name === 'ApiError' && e.status === 409 && e.code === 'IN_USE') {
      const canDisable = cfg.hasActive && Number(row.is_active) === 1;
      const r = await showInUse(e, {
        title: '使用中のため削除できません',
        onDisable: canDisable ? async () => {
          const res = await app.api.put(`/admin/${cfg.path}/${encodeURIComponent(pkOf(cfg, row))}`, { is_active: 0 });
          toast('無効化しました', 'success');
          showWarnings(res && res.warnings);
        } : undefined,
      });
      return r === true;
    }
    handleApiError(e);
    return false;
  }
}

/**
 * 操作列（編集 / 無効化・有効化 / 削除）。
 * @param {MasterConfig} cfg @param {object} app @param {() => Promise<any>} reload
 */
function actionsColumn(cfg, app, reload) {
  const after = async (changed) => {
    if (!changed) return;
    await Promise.all([reload(), app.refreshMasters().catch(() => null)]);
  };
  return {
    label: '', className: 'cell-actions',
    render: (row) => el('div', { class: 'row' },
      button('編集', { size: 'sm', onClick: async () => after(await openEditor(cfg, row, app)) }),
      cfg.hasActive && button(Number(row.is_active) === 1 ? '無効化' : '有効化', {
        size: 'sm', kind: Number(row.is_active) === 1 ? 'danger-outline' : 'secondary', onClick: async () => after(await toggleActive(cfg, row, app)),
      }),
      (!cfg.canDelete || cfg.canDelete(row)) && button('削除', { size: 'sm', kind: 'danger-outline', onClick: async () => after(await removeRow(cfg, row, app)) })),
  };
}

/**
 * 設定オブジェクトから render 関数を作る。
 * @param {MasterConfig} cfg
 */
function makeRender(cfg) {
  return async function render(container, { query, app }) {
    const store = app.store;
    const filterFields = [
      qFilterField(query, { placeholder: cfg.searchPlaceholder }),
      ...(cfg.extraFilters ? cfg.extraFilters(query, store) : []),
      ...(cfg.hasActive ? [activeFilterField(query)] : []),
    ];
    const page = await listPage(container, {
      app,
      title: cfg.title,
      hashPath: cfg.hashPath,
      query,
      headerActions: [button('新規作成', {
        kind: 'primary',
        onClick: async () => { if (await openEditor(cfg, null, app)) await Promise.all([page.reload(), app.refreshMasters().catch(() => null)]); },
      })],
      filterFields,
      load: ({ limit, offset }) => app.api.get(`/admin/${cfg.path}`, {
        q: query.q, is_active: cfg.hasActive ? query.is_active : undefined, kind: query.kind, limit, offset,
      }),
      columns: ({ reload }) => [...cfg.columns(store), actionsColumn(cfg, app, reload)],
      empty: `${cfg.title}はありません`,
      rowClass: (r) => (cfg.hasActive && Number(r.is_active) === 0 ? 'row-muted' : null),
    });
  };
}

/** 画面ルート（app.js には admin.js 経由で登録される） */
export const routes = Object.values(MASTERS).map((cfg) => ({
  path: `#${cfg.hashPath}`, title: `${cfg.title}管理`, auth: 'ADMIN', render: makeRender(cfg),
}));

/** テスト・他画面から設定を参照するために公開 */
export { MASTERS };
