/**
 * ユーザー管理画面（F3 所有） #/admin/users
 *
 *   一覧: GET /api/admin/users?q=&department_id=&role=&is_active=&limit=&offset= → { items, total }
 *         列: ログインID / 氏名 / メール / 部門 / ロール / 部門長 / 委任 / 状態（無効は打消し・行を薄く）
 *   作成: POST /api/admin/users { login_id, name, email, department_id, roles[], delegate_user_id, delegate_from, delegate_to, is_active, password? }
 *         → 201 詳細 + initial_password（この応答でのみ返る）→ 1 回だけ表示するモーダル（コピー用の選択可能テキスト）
 *   編集: PUT /api/admin/users/:id（同じ許可フィールド。password 系は送らない）→ 詳細 + affected_tasks + warnings
 *   無効化: PUT {is_active:0} → affected_tasks[{report_no, step_name, remaining_active_candidates}] を警告表示。
 *         remaining_active_candidates=0 の行は「代理承認（#/admin/approval-tasks）で処理してください」と案内
 *         409 LAST_ADMIN（最後の有効 ADMIN / 自分自身）はメッセージを表示、409 IN_USE（有効ルートの USER ステップ等）は参照一覧を表示
 *   パスワード初期化: POST /api/admin/users/:id/reset-password {} → { new_password, password_generated } を 1 回だけ表示
 *
 * 応答形は docs/dev/API_SHAPES.md の B3 節（実測値）に従う。モジュールのトップレベルで document / window に触らない。
 */
import {
  el, button, field, createForm, modal, confirm, alertDialog, toast, badge, badgeText, banner, kv, link, table, fmtDate, handleApiError,
} from '../core/ui.js';
import { listPage, showWarnings, showInUse, ensureOption, activeFilterField, qFilterField, dash } from './admin-common.js';

export const routes = [
  { path: '#/admin/users', title: 'ユーザー管理', auth: 'ADMIN', render },
];

/**
 * ロールの複数チェック（createForm に渡せる複合フィールド）。value はロールコード配列。
 * @param {Array<{code:string,name:string}>} roles マスタのロール一覧
 * @param {string[]} selected 選択済みコード
 * @param {object} store 表示名の解決に使う
 */
function rolesField(roles, selected, store) {
  const boxes = (roles || []).map((r) => field.checkbox({ name: `role__${r.code}`, label: `${store.roleName(r.code) || r.name}（${r.code}）`, checked: selected.includes(r.code) }));
  const errEl = el('div', { class: 'field-error' });
  const wrap = el('div', { class: 'field', dataset: { field: 'roles' } },
    el('div', { class: 'field-label' }, 'ロール'),
    el('div', { class: 'row' }, boxes.map((b) => b.el)),
    el('div', { class: 'field-help' }, '複数選択可。承認ステップの ROLE 指定・経理（ACCOUNTING）・管理者（ADMIN）の権限になります'),
    errEl);
  const f = {
    el: wrap, name: 'roles', hasError: false,
    get value() { return boxes.filter((b) => b.value).map((b) => b.name.replace(/^role__/, '')); },
    set value(v) { const set = new Set(v || []); for (const b of boxes) b.value = set.has(b.name.replace(/^role__/, '')); },
    setError(msg) { errEl.textContent = msg ? String(msg) : ''; wrap.classList.toggle('has-error', !!msg); f.hasError = !!msg; },
    clearError() { f.setError(null); },
    focus() { if (boxes[0]) boxes[0].focus(); },
    setDisabled(b) { for (const x of boxes) x.setDisabled(b); },
    setHidden(b) { wrap.hidden = !!b; },
  };
  for (const b of boxes) b.input.addEventListener('change', () => { if (f.hasError) f.clearError(); });
  return f;
}

/**
 * 生成されたパスワードを 1 回だけ表示するモーダル。
 * @param {{ title: string, login_id: string, name: string, password: string, generated?: boolean|number, note?: string }} o
 * @returns {Promise<void>}
 */
function showPasswordModal({ title, login_id, name, password, generated, note }) {
  const pw = field.text({ name: 'password', label: generated ? '生成されたパスワード' : 'パスワード', value: password, readonly: true, mono: true, size: 'lg' });
  const copyBtn = button('コピー', {
    size: 'sm',
    onClick: async () => {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(password);
          toast('クリップボードにコピーしました', 'success');
          return;
        }
      } catch { /* 権限なし等はフォールバック */ }
      pw.input.focus();
      pw.input.select();
      toast('選択したテキストをコピーしてください（Ctrl+C）', 'info');
    },
  });
  const m = modal({
    title,
    size: 'md',
    body: el('div', { class: 'stack' },
      banner({ kind: 'warn', title: 'このパスワードはこの画面でのみ表示されます', body: el('div', '閉じると再表示できません（再発行はパスワード初期化で行います）。利用者には安全な方法で伝えてください。初回ログイン時にパスワードの変更が求められます。') }),
      kv([['ログインID', el('span', { class: 'mono' }, login_id ?? '')], ['氏名', name ?? '']]),
      pw.el,
      el('div', { class: 'row' }, copyBtn, el('span', { class: 'hint' }, '入力欄のテキストは選択してコピーできます')),
      note && el('div', { class: 'hint' }, note)),
    actions: [{ label: '閉じる', kind: 'primary' }],
    focus: false,
  });
  setTimeout(() => { try { pw.input.focus(); pw.input.select(); } catch { /* noop */ } }, 0);
  return m.closed.then(() => undefined);
}

/**
 * 無効化応答の affected_tasks を警告表示する（SPEC 6.6）。
 * @param {{ name?: string, login_id?: string, affected_tasks?: any[] }} res PUT /admin/users/:id の応答
 * @param {object} app
 * @returns {Promise<void>}
 */
function showAffectedTasks(res, app) {
  const tasks = Array.isArray(res.affected_tasks) ? res.affected_tasks : [];
  if (!tasks.length) return Promise.resolve();
  const stuck = tasks.filter((t) => Number(t.remaining_active_candidates) === 0);
  const tbl = table({
    columns: [
      { key: 'report_no', label: '申請番号', render: (t) => (t.report_id ? link(t.report_no ?? `#${t.report_id}`, `#/reports/${t.report_id}`, { className: 'mono' }) : el('span', { class: 'mono' }, t.report_no ?? '')) },
      { key: 'title', label: '件名', className: 'wrap' },
      { key: 'step_name', label: 'ステップ', render: (t) => el('span', { class: 'nowrap' }, `${t.seq ?? ''} ${t.step_name ?? ''}`, t.mode === 'ALL' ? el('span', { class: 'muted text-sm' }, '（全員）') : null, Number(t.is_current) === 1 ? [' ', badgeText('現在', 'info')] : null) },
      { key: 'remaining_active_candidates', label: '残りの有効候補者', num: true, render: (t) => (Number(t.remaining_active_candidates) === 0 ? el('span', { class: 'text-danger text-strong' }, '0') : String(t.remaining_active_candidates)) },
      { label: '対応', render: (t) => (Number(t.remaining_active_candidates) === 0 ? link('代理承認で処理', '#/admin/approval-tasks') : el('span', { class: 'muted' }, '他の候補者が処理できます')) },
    ],
    rows: tasks,
    compact: true,
  });
  const m = modal({
    title: '無効化しました — 承認待ちタスクへの影響',
    size: 'lg',
    body: el('div', { class: 'stack' },
      banner({
        kind: stuck.length ? 'warn' : 'info',
        title: `${res.name ?? ''}（${res.login_id ?? ''}）は ${tasks.length} 件の承認待ちタスクの候補者でした`,
        body: el('div', stuck.length
          ? `うち ${stuck.length} 件は他に有効な候補者がいません。代理承認（進行中タスク画面）で処理してください。候補者はスナップショット固定のため、自動では再解決されません。`
          : '他に有効な候補者がいるため、承認は継続できます。候補者はスナップショット固定のため、自動では再解決されません。'),
      }),
      tbl),
    actions: [
      { label: '閉じる' },
      stuck.length ? { label: '進行中タスクへ', kind: 'primary', onClick: ({ close }) => { close(true); app.navigate('#/admin/approval-tasks'); } } : null,
    ].filter(Boolean),
  });
  return m.closed.then(() => undefined);
}

/**
 * 作成 / 編集モーダル。保存したら true。
 * @param {object|null} row 編集対象（null = 作成）
 * @param {object} app
 * @returns {Promise<boolean>}
 */
function openUserEditor(row, app) {
  const store = app.store;
  const isCreate = !row;
  const masters = app.masters;
  const fields = [
    field.text({ name: 'login_id', label: 'ログインID', required: true, maxlength: 50, value: row?.login_id, mono: true, autocomplete: 'off', help: '英数字と . _ @ -（大文字小文字は区別しません）' }),
    field.text({ name: 'name', label: '氏名', required: true, maxlength: 100, value: row?.name }),
    field.text({ name: 'email', label: 'メールアドレス', type: 'email', maxlength: 200, value: row?.email }),
    field.select({
      name: 'department_id', label: '所属部門', number: true, placeholder: '未設定',
      options: ensureOption(store.departmentOptions(), row?.department_id, row?.department_name),
      value: row?.department_id, help: '未設定のユーザーは申請を提出できません（NO_DEPARTMENT）',
    }),
    rolesField(masters.roles, row?.roles ?? [], store),
    field.checkbox({ name: 'is_active', label: '有効（ログイン可）', checked: row ? Number(row.is_active) === 1 : true }),
    field.select({
      name: 'delegate_user_id', label: '承認の委任先', number: true, placeholder: 'なし',
      options: ensureOption(store.userOptions().filter((o) => !row || Number(o.value) !== Number(row.id)), row?.delegate_user_id, row?.delegate_user_name),
      value: row?.delegate_user_id, help: '期間中に提出された申請では、委任先も候補者に加わります（本人も残ります）',
    }),
    field.date({ name: 'delegate_from', label: '委任開始日', value: row?.delegate_from }),
    field.date({ name: 'delegate_to', label: '委任終了日', value: row?.delegate_to, help: '空欄は無期限' }),
  ];
  if (isCreate) {
    fields.push(field.text({ name: 'password', label: '初期パスワード', type: 'text', maxlength: 128, autocomplete: 'new-password', mono: true, help: '省略時は 12 文字を自動生成し、作成後に 1 回だけ表示します（8〜128 文字、英字と数字を各 1 文字以上）' }));
  }
  let saved = false;
  let closeModal = null;

  /** 保存（Enter 送信と「保存」ボタンの両方から呼ぶ）。例外は内部で表示する */
  const save = async () => {
    form.clearErrors();
    const v = form.values();
    const body = {
      login_id: v.login_id, name: v.name, email: v.email || null, department_id: v.department_id ?? null, roles: v.roles,
      is_active: v.is_active ? 1 : 0, delegate_user_id: v.delegate_user_id ?? null, delegate_from: v.delegate_from || null, delegate_to: v.delegate_to || null,
    };
    if (isCreate && v.password) body.password = v.password;
    let res;
    try {
      res = isCreate ? await app.api.post('/admin/users', body) : await app.api.put(`/admin/users/${row.id}`, body);
    } catch (e) {
      if (e.name === 'ApiError' && e.status === 409 && e.code === 'IN_USE') { await showInUse(e, { title: '使用中のため無効化できません' }); return; }
      if (e.name === 'ApiError' && e.status === 409) { form.setSummary(e.message); e.handled = true; return; }
      handleApiError(e, { form });
      form.focusFirstError();
      return;
    }
    saved = true;
    toast(isCreate ? 'ユーザーを登録しました' : '保存しました', 'success');
    if (closeModal) closeModal(true);
    showWarnings(res && res.warnings);
    if (isCreate && res && res.initial_password) {
      await showPasswordModal({ title: 'ユーザーを登録しました', login_id: res.login_id, name: res.name, password: res.initial_password, generated: Number(res.password_generated) === 1 });
    }
    if (!isCreate) await showAffectedTasks(res || {}, app);
    if (!isCreate && app.user && Number(app.user.id) === Number(row.id)) {
      try { await app.refreshUser(); } catch { /* 表示更新のみ */ }
    }
  };
  const form = createForm({ fields, layout: 'row-2', onSubmit: () => save() });
  const m = modal({
    title: isCreate ? 'ユーザーの新規作成' : `ユーザーの編集: ${row.name}（${row.login_id}）`,
    size: 'lg',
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
 * 無効化 / 有効化。
 * @param {object} row @param {object} app
 * @returns {Promise<boolean>} 変更したら true
 */
async function toggleUserActive(row, app) {
  const toActive = Number(row.is_active) !== 1;
  const who = `${row.name}（${row.login_id}）`;
  const msg = toActive
    ? `ユーザー ${who} を有効にします。よろしいですか？`
    : `ユーザー ${who} を無効化します。ログイン中のセッションは切断され、以後ログインできません。\n承認待ちタスクの候補者になっている場合は、無効化後に影響を表示します。よろしいですか？`;
  if (!(await confirm(msg, { okLabel: toActive ? '有効化' : '無効化', danger: !toActive }))) return false;
  try {
    const res = await app.api.put(`/admin/users/${row.id}`, { is_active: toActive ? 1 : 0 });
    toast(toActive ? '有効にしました' : '無効化しました', 'success');
    showWarnings(res && res.warnings);
    if (!toActive) await showAffectedTasks(res || {}, app);
    return true;
  } catch (e) {
    if (e.name === 'ApiError' && e.status === 409 && e.code === 'LAST_ADMIN') {
      e.handled = true;
      await alertDialog(e.message, { title: '無効化できません' });
      return false;
    }
    if (e.name === 'ApiError' && e.status === 409 && e.code === 'IN_USE') { await showInUse(e, { title: '使用中のため無効化できません' }); return false; }
    handleApiError(e);
    return false;
  }
}

/**
 * パスワード初期化（サーバ生成の 12 文字を 1 回だけ表示）。
 * @param {object} row @param {object} app
 */
async function resetUserPassword(row, app) {
  const who = `${row.name}（${row.login_id}）`;
  if (!(await confirm(`ユーザー ${who} のパスワードを初期化します。新しいパスワードを自動生成し、この後 1 回だけ表示します。\n本人のログイン中セッションは切断され、次回ログイン時にパスワード変更が求められます。よろしいですか？`, { okLabel: 'パスワード初期化', danger: true }))) return false;
  try {
    const res = await app.api.post(`/admin/users/${row.id}/reset-password`, {});
    await showPasswordModal({ title: 'パスワードを初期化しました', login_id: res.login_id ?? row.login_id, name: res.name ?? row.name, password: res.new_password, generated: Number(res.password_generated) === 1 });
    return true;
  } catch (e) {
    handleApiError(e);
    return false;
  }
}

/**
 * ロールのチップ列。
 * @param {string[]} roles @param {object} store
 */
function roleChips(roles, store) {
  const list = Array.isArray(roles) ? roles : [];
  if (!list.length) return dash();
  return el('span', { class: 'row' }, list.map((r) => el('span', { class: 'role-chip', title: r }, store.roleName(r) || r)));
}

/**
 * 委任セル。
 * @param {object} u
 */
function delegateCell(u) {
  if (!u.delegate_user_id) return dash();
  const period = (u.delegate_from || u.delegate_to) ? `${fmtDate(u.delegate_from) || '…'}〜${fmtDate(u.delegate_to) || '…'}` : '無期限';
  return el('div', el('div', u.delegate_user_name ?? `#${u.delegate_user_id}`), el('div', { class: 'text-sm muted' }, period));
}

/**
 * @param {HTMLElement} container
 * @param {{ query: object, app: object }} ctx
 */
async function render(container, { query, app }) {
  const store = app.store;
  const filterFields = [
    qFilterField(query, { placeholder: 'ログインID・氏名・メール' }),
    field.select({ name: 'department_id', label: '部門', number: true, small: true, size: 'sm', placeholder: 'すべて', options: store.departmentOptions(), value: query.department_id ?? '' }),
    field.select({ name: 'role', label: 'ロール', small: true, size: 'sm', placeholder: 'すべて', options: store.roleOptions(), value: query.role ?? '' }),
    activeFilterField(query),
  ];
  const afterChange = async (changed, reload) => {
    if (!changed) return;
    await Promise.all([reload(), app.refreshMasters().catch(() => null)]);
  };
  const page = await listPage(container, {
    app,
    title: 'ユーザー管理',
    hashPath: '/admin/users',
    query,
    headerActions: [button('新規作成', { kind: 'primary', onClick: async () => afterChange(await openUserEditor(null, app), () => page.reload()) })],
    filterFields,
    load: ({ limit, offset }) => app.api.get('/admin/users', { q: query.q, department_id: query.department_id, role: query.role, is_active: query.is_active, limit, offset }),
    columns: ({ reload }) => [
      {
        key: 'login_id', label: 'ログインID',
        render: (u) => el('span', { class: 'nowrap' }, el('span', { class: ['mono', Number(u.is_active) === 0 && 'text-strike'] }, u.login_id),
          Number(u.must_change_password) === 1 ? [' ', badgeText('初期PW', 'warn')] : null,
          app.user && Number(app.user.id) === Number(u.id) ? [' ', badgeText('自分', 'info')] : null),
      },
      { key: 'name', label: '氏名', className: 'wrap', render: (u) => el('span', { class: Number(u.is_active) === 0 && 'text-strike' }, u.name ?? '') },
      { key: 'email', label: 'メール', className: 'wrap', render: (u) => (u.email ? el('span', { class: 'text-sm' }, u.email) : dash()) },
      { key: 'department_name', label: '部門', render: (u) => (u.department_id ? (u.department_name ?? store.departmentName(u.department_id)) : el('span', { class: 'text-warn' }, '未設定')) },
      { key: 'roles', label: 'ロール', render: (u) => roleChips(u.roles, store) },
      { key: 'is_manager_of', label: '部門長', render: (u) => (Array.isArray(u.is_manager_of) && u.is_manager_of.length ? u.is_manager_of.map((d) => (typeof d === 'object' ? d.name : store.departmentName(d))).join('、') : dash()) },
      { key: 'delegate_user_id', label: '委任', render: delegateCell },
      { key: 'is_active', label: '状態', render: (u) => badge(u.is_active, 'bool') },
      {
        label: '', className: 'cell-actions',
        render: (u) => el('div', { class: 'row' },
          button('編集', { size: 'sm', onClick: async () => afterChange(await openUserEditor(u, app), reload) }),
          button('パスワード初期化', { size: 'sm', onClick: async () => { await resetUserPassword(u, app); } }),
          button(Number(u.is_active) === 1 ? '無効化' : '有効化', {
            size: 'sm', kind: Number(u.is_active) === 1 ? 'danger-outline' : 'secondary',
            onClick: async () => afterChange(await toggleUserActive(u, app), reload),
          })),
      },
    ],
    empty: 'ユーザーはありません',
    rowClass: (u) => (Number(u.is_active) === 0 ? 'row-muted' : null),
  });
}
