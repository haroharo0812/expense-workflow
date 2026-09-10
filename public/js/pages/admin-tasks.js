/**
 * 進行中タスク（代理承認の入口）（F3 所有） #/admin/approval-tasks
 *
 *   一覧: GET /api/admin/approval-tasks?status=PENDING&all=0|1&limit=&offset= → { items, total }
 *         項目: task_id, report_id, report_no, title, applicant_name, department_name, total_amount, submitted_at, days_elapsed,
 *               round, is_resubmit, seq, total_steps, step_name, mode, is_current,
 *               candidates[{user_id, name, login_id, is_active, is_delegate, acted_at, action}], candidate_count, acted_count,
 *               remaining_active_candidates, has_inactive_candidate, warnings[{code: INACTIVE_CANDIDATE | NO_ACTIVE_CANDIDATE, message}]
 *         既定は「申請が PENDING かつ現 round の現在ステップ」= 代理承認できるタスクのみ。all=1 で将来ステップも表示
 *   代理承認 / 却下 / 差戻し: POST /api/approvals/:taskId/approve|reject|return { comment, on_behalf_of_user_id }
 *         被代理者はタスクの候補者から選択（無効ユーザーは警告付き）、コメント必須（SPEC 6.4）。
 *         403 SELF_APPROVAL_FORBIDDEN（申請者本人を被代理者にした等）は項目エラーとして表示、409 STATE_CHANGED は再読込。
 *
 * 応答形は docs/dev/API_SHAPES.md の B1 節（実測値）に従う。モジュールのトップレベルで document / window に触らない。
 */
import {
  el, button, field, createForm, modal, toast, badgeText, banner, kv, link, candidateName, fmtMoney, fmtDateTime, fmtDays, handleApiError,
} from '../core/ui.js';
import { listPage, dash } from './admin-common.js';

export const routes = [
  { path: '#/admin/approval-tasks', title: '進行中タスク', auth: 'ADMIN', render },
];

/** 代理操作（SPEC 9 章のボタン文言に「代理」を冠する） */
const PROXY_ACTIONS = Object.freeze({
  approve: { path: 'approve', label: '承認', kind: 'primary', done: '代理承認しました' },
  reject: { path: 'reject', label: '却下', kind: 'danger', done: '代理で却下しました' },
  return: { path: 'return', label: '差戻し', kind: 'danger', done: '代理で差戻しました' },
});

/** 経過日数がこの値以上なら強調 */
const WARN_DAYS = 3;

/**
 * 候補者の select 用ラベル。
 * @param {{ name: string, login_id?: string, is_active?: number, is_delegate?: number, acted_at?: string|null }} c
 */
function candidateLabel(c) {
  const parts = [`${c.name ?? `#${c.user_id}`}${c.login_id ? `（${c.login_id}）` : ''}`];
  if (Number(c.is_delegate) === 1) parts.push('・代理人');
  if (Number(c.is_active) !== 1) parts.push('・無効ユーザー');
  if (c.acted_at) parts.push('・行動済');
  return parts.join('');
}

/**
 * 代理操作モーダル。実行したら true。
 * @param {object} task 一覧の 1 行
 * @param {'approve'|'reject'|'return'} action
 * @param {object} app
 * @returns {Promise<boolean>}
 */
function openProxyModal(task, action, app) {
  const def = PROXY_ACTIONS[action];
  const cands = Array.isArray(task.candidates) ? task.candidates : [];
  const pending = cands.filter((c) => !c.acted_at);
  const source = pending.length ? pending : cands;
  const preferred = source.find((c) => Number(c.is_active) === 1 && Number(c.is_delegate) === 0) || source[0] || null;
  const onBehalf = field.select({
    name: 'on_behalf_of_user_id', label: '被代理者（候補者）', required: true, number: true,
    options: source.map((c) => ({ value: c.user_id, label: candidateLabel(c) })),
    value: preferred ? preferred.user_id : null,
    help: '誰に代わって処理するかを選びます。履歴には「被代理者（代理: 管理者）」と記録されます',
  });
  const comment = field.textarea({ name: 'comment', label: 'コメント（必須）', required: true, rows: 3, maxlength: 1000, placeholder: `代理${def.label}の理由（例: 承認者が長期不在のため）` });
  let done = false;
  let closeModal = null;

  /** 実行（Enter 送信と実行ボタンの両方から呼ぶ）。例外は内部で表示する */
  const run = async () => {
    form.clearErrors();
    const v = form.values();
    let bad = false;
    if (v.on_behalf_of_user_id === null || v.on_behalf_of_user_id === undefined) { onBehalf.setError('被代理者を選択してください'); bad = true; }
    if (!String(v.comment ?? '').trim()) { comment.setError('コメントを入力してください'); bad = true; }
    if (bad) { form.focusFirstError(); return; }
    try {
      await app.api.post(`/approvals/${task.task_id}/${def.path}`, { comment: String(v.comment).trim(), on_behalf_of_user_id: v.on_behalf_of_user_id });
    } catch (e) {
      if (e.name === 'ApiError' && e.status === 403) { e.handled = true; onBehalf.setError(e.message); return; }
      if (e.name === 'ApiError' && e.isStale) { done = true; if (closeModal) closeModal(false); return; } // api.js がトースト済み → 一覧を再読込
      if (e.name === 'ApiError' && e.status === 409) { form.setSummary(e.message); e.handled = true; return; }
      handleApiError(e, { form });
      form.focusFirstError();
      return;
    }
    done = true;
    toast(def.done, 'success');
    if (closeModal) closeModal(true);
  };
  const form = createForm({ fields: [onBehalf, comment], onSubmit: () => run() });
  const inactive = cands.filter((c) => Number(c.is_active) !== 1);
  const m = modal({
    title: `代理${def.label}: ${task.report_no ?? '未採番'} ${task.step_name ?? ''}`,
    size: 'md',
    body: el('div', { class: 'stack' },
      kv([
        ['申請', `${task.report_no ?? '未採番'} ${task.title ?? ''}`],
        ['申請者', `${task.applicant_name ?? ''}${task.department_name ? `（${task.department_name}）` : ''}`],
        ['金額（税込）', fmtMoney(task.total_amount)],
        ['ステップ', `${task.seq}/${task.total_steps} ${task.step_name ?? ''}${task.mode === 'ALL' ? `（全員承認 済 ${task.acted_count}/${task.candidate_count}）` : ''}`],
      ]),
      inactive.length ? banner({ kind: 'warn', title: '無効化されたユーザーが候補者に含まれています', body: el('div', inactive.map((c) => c.name).join('、')) }) : null,
      action !== 'approve' ? banner({ kind: 'warn', body: el('div', action === 'reject' ? '却下すると申請は終了します（申請者は複製して再申請できます）。' : '差戻すと申請者が修正して再提出できます（再提出はステップ 1 から）。') }) : null,
      form.el),
    actions: [
      { label: 'キャンセル' },
      { label: `代理${def.label}`, kind: def.kind, onClick: () => run() },
    ],
  });
  closeModal = m.close;
  return m.closed.then(() => done);
}

/**
 * 候補者セル（名前一覧 + 警告バッジ）。
 * @param {object} t
 */
function candidatesCell(t) {
  const cands = Array.isArray(t.candidates) ? t.candidates : [];
  const warnings = Array.isArray(t.warnings) ? t.warnings : [];
  return el('div', { class: 'stack-sm' },
    cands.length ? el('div', cands.map((c, i) => [i > 0 ? '、' : null, candidateName(c)])) : el('span', { class: 'text-danger' }, '候補者なし'),
    warnings.map((w) => el('div', { title: w.message }, badgeText(w.code === 'NO_ACTIVE_CANDIDATE' ? '行動できる候補者なし' : '無効ユーザーを含む', w.code === 'NO_ACTIVE_CANDIDATE' ? 'danger' : 'warn'))));
}

/**
 * ステップセル。
 * @param {object} t
 */
function stepCell(t) {
  return el('div',
    el('div', { class: 'nowrap' }, `${t.seq}/${t.total_steps} `, el('span', { class: 'text-strong' }, t.step_name ?? '')),
    el('div', { class: 'text-sm muted' }, t.mode === 'ALL' ? `全員承認 済 ${t.acted_count ?? 0}/${t.candidate_count ?? 0}` : 'いずれか 1 人'),
    Number(t.is_current) !== 1 ? badgeText('将来ステップ', 'muted') : null);
}

/**
 * @param {HTMLElement} container
 * @param {{ query: object, app: object }} ctx
 */
async function render(container, { query, app }) {
  const includeAll = query.all === '1';
  await listPage(container, {
    app,
    title: '進行中タスク',
    subtitle: '代理承認 / 却下 / 差戻し（ADMIN）',
    hashPath: '/admin/approval-tasks',
    query,
    before: banner({
      kind: 'info',
      body: el('div', '承認待ち（PENDING）のタスクを申請ごとに表示します。候補者が不在・無効化されて進まない申請は、ここから候補者に代わって処理できます（コメント必須。履歴に代理として記録されます）。'),
    }),
    filterFields: [
      field.checkbox({ name: 'all', label: '将来のステップ（現在の承認待ちでないタスク）も表示', checked: includeAll }),
    ],
    load: ({ limit, offset }) => app.api.get('/admin/approval-tasks', { status: 'PENDING', all: includeAll ? 1 : undefined, limit, offset }),
    columns: ({ reload }) => [
      {
        key: 'report_no', label: '申請番号',
        render: (t) => el('span', { class: 'nowrap' },
          link(t.report_no ?? '未採番', `#/reports/${t.report_id}`, { className: 'mono' }),
          Number(t.is_resubmit) === 1 ? [' ', badgeText(`再提出（第 ${t.round} 回）`, 'resubmit')] : null),
      },
      { key: 'title', label: '件名 / 申請者', className: 'wrap', render: (t) => el('div', el('div', t.title ?? ''), el('div', { class: 'text-sm muted' }, `${t.applicant_name ?? ''}${t.department_name ? ` / ${t.department_name}` : ''}`)) },
      { key: 'total_amount', label: '金額', num: true, money: true },
      { key: 'step_name', label: 'ステップ', render: stepCell },
      { key: 'candidates', label: '候補者', className: 'wrap', render: candidatesCell },
      {
        key: 'submitted_at', label: '提出 / 経過',
        render: (t) => el('div', el('div', { class: 'nowrap' }, fmtDateTime(t.submitted_at)),
          t.days_elapsed === null || t.days_elapsed === undefined ? dash() : el('div', { class: ['text-sm', Number(t.days_elapsed) >= WARN_DAYS ? 'text-warn text-strong' : 'muted'] }, fmtDays(t.days_elapsed))),
      },
      {
        label: '', className: 'cell-actions',
        render: (t) => {
          const after = async (ok) => { if (ok) await reload(); };
          if (Number(t.is_current) !== 1) return link('詳細', `#/reports/${t.report_id}`, { className: 'btn btn-sm btn-secondary' });
          return el('div', { class: 'row' },
            button('代理承認', { size: 'sm', kind: 'primary', onClick: async () => after(await openProxyModal(t, 'approve', app)) }),
            button('代理却下', { size: 'sm', kind: 'danger-outline', onClick: async () => after(await openProxyModal(t, 'reject', app)) }),
            button('代理差戻し', { size: 'sm', kind: 'danger-outline', onClick: async () => after(await openProxyModal(t, 'return', app)) }),
            link('詳細', `#/reports/${t.report_id}?task_id=${t.task_id}`, { className: 'btn btn-sm btn-ghost' }));
        },
      },
    ],
    empty: '進行中の承認タスクはありません',
    rowClass: (t) => ((t.warnings || []).some((w) => w.code === 'NO_ACTIVE_CANDIDATE') ? 'row-selected' : null),
  });
  return undefined;
}
