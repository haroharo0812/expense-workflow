/**
 * アカウント画面（F0 所有） #/account
 *
 * - パスワード変更（PUT /api/auth/password { current_password, new_password }）。ポリシー説明、422 WRONG_PASSWORD / VALIDATION の表示
 * - 自分の情報（名前 / ログインID / メール / 部門 / ロール / 部門長である部門 / 委任設定）
 * - must_change_password=1 のときは注意バナーを表示し、変更成功後にダッシュボードへ
 */
import { el, field, createForm, card, kv, banner, pageHeader, toast, fmtDate, badgeText } from '../core/ui.js';

export const routes = [
  { path: '#/account', title: 'アカウント', auth: 'user', render },
];

/** パスワードポリシー（SPEC 11.2） */
export const PASSWORD_POLICY = [
  '8 文字以上 128 文字以内',
  '英字と数字をそれぞれ 1 文字以上含む',
  'ログインID と同じ文字列は不可',
  '前後に空白を含まない',
];

/**
 * クライアント側のポリシー検証（サーバでも同じ検証を行う）。
 * @param {string} pw
 * @param {string} loginId
 * @returns {string|null} エラーメッセージ（OK なら null）
 */
export function validatePassword(pw, loginId) {
  const s = String(pw ?? '');
  if (s !== s.trim()) return '前後に空白は使えません';
  if (s.length < 8 || s.length > 128) return '8 文字以上 128 文字以内で入力してください';
  if (!/[A-Za-z]/.test(s) || !/\d/.test(s)) return '英字と数字をそれぞれ 1 文字以上含めてください';
  if (loginId && s.toLowerCase() === String(loginId).toLowerCase()) return 'ログインID と同じパスワードは使えません';
  return null;
}

function departmentLabel(app, user) {
  if (user.department_name) return user.department_name;
  if (user.department && typeof user.department === 'object') return user.department.name ?? '';
  return app.store.departmentPath(user.department_id) || app.store.departmentName(user.department_id) || '';
}

function delegateInfo(app, user) {
  const did = user.delegate_user_id;
  if (!did) return el('span', { class: 'muted' }, '設定なし');
  const name = user.delegate_user_name ?? user.delegate_name ?? app.store.userName(did);
  const from = user.delegate_from ? fmtDate(user.delegate_from) : '';
  const to = user.delegate_to ? fmtDate(user.delegate_to) : '';
  const period = from || to ? `（${from || '…'} 〜 ${to || '…'}）` : '（期間指定なし）';
  return el('span', `${name} ${period}`);
}

/**
 * @param {HTMLElement} container
 * @param {{ params: object, query: object, app: object }} ctx
 */
async function render(container, { app }) {
  const user = app.user;
  const mustChange = !!user.must_change_password;

  container.appendChild(pageHeader('アカウント'));
  if (mustChange) {
    container.appendChild(banner({
      kind: 'warn',
      title: 'パスワードの変更が必要です',
      body: '管理者が設定した初期パスワードでログインしています。パスワードを変更するまで他の画面は利用できません。',
    }));
  }

  // ---- 自分の情報 ----
  const managed = app.store.managedDepartments(user);
  const roleChips = user.roles.length
    ? el('span', { class: 'row' }, user.roles.map((r) => badgeText(app.store.roleName(r), 'info')))
    : el('span', { class: 'muted' }, '一般（ロールなし）');
  const infoCard = card({
    title: '自分の情報',
    body: el('div', { class: 'stack' },
      kv([
        ['名前', user.name],
        ['ログインID', el('span', { class: 'mono' }, user.login_id ?? '')],
        ['メール', user.email],
        ['部門', departmentLabel(app, user)],
        ['ロール', roleChips],
        ['部門長である部門', managed.length ? managed.map((d) => d.name).join('、') : el('span', { class: 'muted' }, 'なし')],
        ['承認の委任先', delegateInfo(app, user)],
      ], { wide: true }),
      el('div', { class: 'hint' }, '所属・ロール・委任設定の変更は管理者に依頼してください。')),
  });

  // ---- パスワード変更 ----
  const cur = field.password({ name: 'current_password', label: '現在のパスワード', required: true, autocomplete: 'current-password', autofocus: mustChange });
  const nw = field.password({ name: 'new_password', label: '新しいパスワード', required: true, autocomplete: 'new-password' });
  const cf = field.password({ name: 'confirm_password', label: '新しいパスワード（確認）', required: true, autocomplete: 'new-password' });
  const submitBtn = el('button', { type: 'submit', class: 'btn btn-primary' }, '保存');
  const form = createForm({
    fields: [cur, nw, cf],
    actions: [submitBtn],
    onSubmit: async (v) => {
      form.clearErrors();
      let ok = true;
      if (!v.current_password) { cur.setError('現在のパスワードを入力してください'); ok = false; }
      const pe = validatePassword(v.new_password, user.login_id);
      if (pe) { nw.setError(pe); ok = false; }
      if (v.new_password !== v.confirm_password) { cf.setError('新しいパスワードが一致しません'); ok = false; }
      if (ok && v.current_password === v.new_password) { nw.setError('現在のパスワードと異なるものを入力してください'); ok = false; }
      if (!ok) { form.focusFirstError(); return; }
      try {
        await app.api.put('/auth/password', { current_password: v.current_password, new_password: v.new_password });
      } catch (e) {
        if (e && e.name === 'ApiError') {
          if (e.code === 'WRONG_PASSWORD') { cur.setError(e.message || '現在のパスワードが違います'); cur.value = ''; cur.focus(); e.handled = true; return; }
          if (e.status === 422) {
            const rest = form.setErrors(e.details);
            if (!rest.length && !form.list.some((f) => f.hasError)) form.setSummary(e.message);
            e.handled = true;
            return;
          }
          if (e.status === 429) { form.setSummary(e.message); e.handled = true; return; }
        }
        throw e;
      }
      toast('パスワードを変更しました', 'success');
      cur.value = ''; nw.value = ''; cf.value = '';
      try { await app.refreshUser(); } catch (e) { /* 401 なら api.js がログインへ遷移 */ }
      if (mustChange) app.navigate('#/', { replace: true });
    },
  });
  const pwCard = card({
    title: 'パスワード変更',
    body: el('div', { class: 'stack' },
      el('div', null,
        el('div', { class: 'field-label mb-2' }, 'パスワードの条件'),
        el('ul', { class: 'help-list' }, PASSWORD_POLICY.map((p) => el('li', p)))),
      form.el,
      el('div', { class: 'hint' }, '変更すると、この端末以外のログイン状態は解除されます。')),
  });

  container.appendChild(el('div', { class: 'grid grid-2' }, mustChange ? pwCard.el : infoCard.el, mustChange ? infoCard.el : pwCard.el));
}
