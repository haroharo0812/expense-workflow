/**
 * ログイン画面（F0 所有） #/login
 *
 * - ログインID / パスワード → POST /api/auth/login → app.login(応答, next)
 * - GET /api/auth/config（公開）で show_demo_hint=1 のときデモアカウント一覧をヒント表示。クリックで ID/パスワードを転記
 * - ?next=<hash> があればログイン後に復帰
 * - 401: メッセージ表示 / 429 LOCKED: retry_after を秒読み表示 / 422: 項目エラー
 */
import { el, field, createForm, badgeText } from '../core/ui.js';
import { ROLE_NAMES } from '../core/ui.js';

export const routes = [
  { path: '#/login', title: 'ログイン', auth: 'public', render },
];

/**
 * /auth/config の応答からデモアカウント配列を取り出す（キー名の揺れを吸収）。
 * @param {any} cfg
 * @returns {Array<{ login_id: string, password?: string, name?: string, description?: string, department_name?: string, roles?: string[] }>}
 */
function demoAccountsOf(cfg) {
  if (!cfg || typeof cfg !== 'object') return [];
  const list = cfg.demo_accounts ?? cfg.demoAccounts ?? cfg.accounts ?? [];
  return Array.isArray(list) ? list.filter((a) => a && a.login_id) : [];
}

function showDemoHint(cfg) {
  if (!cfg || typeof cfg !== 'object') return false;
  const v = cfg.show_demo_hint ?? cfg.showDemoHint ?? cfg.demo_mode ?? cfg.demoMode;
  return v === 1 || v === true || v === '1';
}

/**
 * @param {HTMLElement} container
 * @param {{ params: object, query: object, app: object }} ctx
 */
async function render(container, { query, app }) {
  const next = query.next && query.next.startsWith('#/') && !query.next.startsWith('#/login') ? query.next : '#/';
  const timers = [];

  const idField = field.text({ name: 'login_id', label: 'ログインID', required: true, autocomplete: 'username', autofocus: true, maxlength: 64 });
  const pwField = field.password({ name: 'password', label: 'パスワード', required: true, autocomplete: 'current-password', maxlength: 128 });
  const submitBtn = el('button', { type: 'submit', class: 'btn btn-primary btn-block' }, 'ログイン');
  const lockInfo = el('div', { class: 'field-help text-danger', hidden: true });

  let lockUntil = 0;
  const setLocked = (sec) => {
    const s = Math.max(1, Number(sec) || 60);
    lockUntil = Date.now() + s * 1000;
    submitBtn.disabled = true;
    lockInfo.hidden = false;
    const tick = () => {
      const remain = Math.ceil((lockUntil - Date.now()) / 1000);
      if (remain <= 0) {
        lockInfo.hidden = true;
        submitBtn.disabled = false;
        clearInterval(t);
        return;
      }
      lockInfo.textContent = `ログイン失敗が続いたため一時的にロックされています。あと ${remain} 秒後に再試行できます。`;
    };
    const t = setInterval(tick, 1000);
    timers.push(t);
    tick();
  };

  const form = createForm({
    fields: [idField, pwField],
    actions: [submitBtn, lockInfo],
    onSubmit: async (v) => {
      form.clearErrors();
      const loginId = String(v.login_id ?? '').trim();
      if (!loginId) { idField.setError('ログインIDを入力してください'); idField.focus(); return; }
      if (!v.password) { pwField.setError('パスワードを入力してください'); pwField.focus(); return; }
      try {
        const res = await app.api.post('/auth/login', { login_id: loginId, password: v.password }, { redirectOn401: false });
        await app.login(res, next);
      } catch (e) {
        if (!(e && e.name === 'ApiError')) throw e;
        if (e.status === 429) {
          setLocked(e.retryAfter ?? 300);
          form.setSummary(e.message || 'ログインが一時的にロックされています');
        } else if (e.status === 401) {
          form.setSummary(e.message || 'ログインIDまたはパスワードが違います');
          pwField.value = '';
          pwField.focus();
        } else if (e.status === 422) {
          const rest = form.setErrors(e.details);
          if (!rest.length && !form.list.some((f) => f.hasError)) form.setSummary(e.message);
        } else {
          form.setSummary(e.message);
        }
        e.handled = true;
      }
    },
  });
  form.el.classList.add('login-form');

  const companyEl = el('div', { class: 'login-company', hidden: true });
  const hintEl = el('div', { class: 'login-hint', hidden: true });
  const cardEl = el('div', { class: 'login-card' },
    el('h1', { class: 'login-title' }, app.name),
    companyEl,
    query.next && query.next !== '#/' ? el('div', { class: 'banner banner-info mb-3' }, el('div', { class: 'banner-body' }, 'ログインが必要です。ログイン後に元の画面へ戻ります。')) : null,
    form.el,
    hintEl);
  container.appendChild(el('div', { class: 'login-page' }, cardEl));
  const company = app.store.companyName();
  if (company) { companyEl.textContent = company; companyEl.hidden = false; }

  // デモアカウントのヒント（失敗しても画面は使える）
  app.api.get('/auth/config', undefined, { redirectOn401: false }).then((cfg) => {
    const cname = cfg && (cfg.company_name ?? cfg.companyName);
    if (cname && !company) { companyEl.textContent = cname; companyEl.hidden = false; }
    if (!showDemoHint(cfg)) return;
    const accounts = demoAccountsOf(cfg);
    if (accounts.length === 0) return;
    const list = el('div', { class: 'demo-accounts', role: 'list' });
    for (const a of accounts) {
      const roles = Array.isArray(a.roles) ? a.roles : [];
      // B0 実装は { login_id, password, label }。name / department_name / description 形式も受ける
      const desc = a.label ?? [a.name, a.department_name ?? a.department, a.description ?? a.note].filter(Boolean).join(' / ');
      const btn = el('button', { type: 'button', class: 'demo-account', role: 'listitem', title: 'クリックで入力欄に転記' },
        el('span', { class: 'demo-account-id' }, a.login_id),
        el('span', { class: 'demo-account-desc' }, desc || ''),
        el('span', { class: 'demo-account-roles' }, roles.map((r) => badgeText(ROLE_NAMES[r] ?? (r && r.name) ?? String(r), 'muted'))));
      btn.addEventListener('click', () => {
        idField.value = a.login_id;
        pwField.value = a.password ?? '';
        form.clearErrors();
        if (a.password) submitBtn.focus(); else pwField.focus();
      });
      list.appendChild(btn);
    }
    hintEl.appendChild(el('div', { class: 'login-hint-title' }, 'デモアカウント（クリックで転記）'));
    hintEl.appendChild(list);
    if (cfg.hint_note ?? cfg.note) hintEl.appendChild(el('div', { class: 'hint mt-2' }, String(cfg.hint_note ?? cfg.note)));
    hintEl.hidden = false;
  }).catch(() => { /* ヒントは任意 */ });

  return () => { for (const t of timers) clearInterval(t); };
}
