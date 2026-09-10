/**
 * 申請詳細 #/reports/:id（F1 所有）
 *
 * - API: GET /api/reports/:id（明細・タスク・候補者・履歴・仕訳・ルートスナップショット・can・requires_payment）
 * - ヘッダ: 件名 + 状態バッジ + 申請番号。操作ボタンは can に従って出し分け（編集 / 提出・再提出 / 取下げ / 取消 / 削除 / 複製）
 * - 左: 明細テーブル、承認ステップ（ui.stepperByRound: 候補者・ALL 進捗・代理表記・スキップ理由・前 round は折り畳み）、履歴タイムライン
 * - 右: 申請情報（申請者 / 部門 / 合計 / 支払要否 / 提出日 …）、仕訳（あれば番号・状態。ACCOUNTING には #/accounting/journals/:id へのリンク）
 * - ?task_id=N が付いていれば承認操作パネル（コメント欄 + 承認 / 却下 / 差戻し。却下・差戻しはコメント必須）を表示し
 *   POST /api/approvals/:taskId/approve|reject|return を呼ぶ（F2 の承認画面から同じ詳細を使う）。
 *   候補外の ADMIN には被代理者の選択（代理承認: コメント必須）を出す
 * - 状態変更 API は更新後の詳細を返すが、画面は再描画（app.router.refresh）で最新を読み直す
 */
import {
  el, link, button, field, card, kv, pageHeader, loading, replace, toast, confirm, promptText, handleApiError, badge, badgeText,
  stepperByRound, emptyState, fmtMoney, fmtDate, fmtDateTime, labelOf, JOURNAL_EVENT, REPORT_STATUS,
} from '../core/ui.js';
import * as store from '../core/store.js';
import { runSubmitFlow, statusBanner, historyTimeline, linesTable, paymentLabel, reportNoEl } from './reports-common.js';

export const routes = [
  { path: '#/reports/:id', title: '申請詳細', auth: 'user', render },
];

/**
 * @param {HTMLElement} container
 * @param {{ params: object, query: object, app: object }} ctx
 */
async function render(container, { params, query, app }) {
  const id = Number(params.id);
  const body = el('div', { class: 'stack' }, loading());
  container.appendChild(body);
  const report = await app.api.get(`/reports/${id}`);
  const taskId = query.task_id ? Number(query.task_id) : null;
  app.setTitle(`${report.report_no ?? '申請'} ${report.title ?? ''}`.trim());
  replace(body, buildDetail({ app, report, taskId }));
  return undefined;
}

/**
 * 詳細画面を組み立てる。
 * @param {{ app: object, report: object, taskId: number|null }} o
 * @returns {HTMLElement[]}
 */
function buildDetail({ app, report, taskId }) {
  const { api } = app;
  const can = report.can || {};
  const id = report.id;
  const isResubmit = Number(report.round ?? 0) >= 1;
  const reload = () => app.router.refresh();

  /* ---------------- 操作 ---------------- */
  async function onSubmit() {
    try {
      const res = await runSubmitFlow({ app, report });
      if (res && res.ok) { toast(isResubmit ? '再提出しました' : '提出しました', 'success'); reload(); return; }
      if (res && res.stale) reload();
    } catch (e) {
      if (e && e.isStale) { reload(); return; }
      handleApiError(e);
    }
  }

  async function onWithdraw() {
    const comment = await promptText({ title: '取下げ', message: 'この申請を取り下げます。取り下げた申請は修正して再提出できます。', label: 'コメント（任意）', okLabel: '取下げ', danger: true });
    if (comment === null) return;
    try {
      await api.post(`/reports/${id}/withdraw`, { version: report.version, comment: comment || undefined });
      toast('取り下げました', 'success');
      reload();
    } catch (e) {
      if (e && e.isStale) { reload(); return; }
      handleApiError(e);
    }
  }

  async function onCancel() {
    const comment = await promptText({ title: '取消', message: 'この申請を取り消します。取り消した申請は再提出できません（複製は可能です）。', label: 'コメント（任意）', okLabel: '取消', danger: true });
    if (comment === null) return;
    try {
      await api.post(`/reports/${id}/cancel`, { version: report.version, comment: comment || undefined });
      toast('取り消しました', 'success');
      reload();
    } catch (e) {
      if (e && e.isStale) { reload(); return; }
      handleApiError(e);
    }
  }

  async function onDelete() {
    if (!(await confirm('この下書きを削除します。よろしいですか？', { title: '削除', okLabel: '削除', danger: true }))) return;
    try {
      await api.del(`/reports/${id}`);
      toast('削除しました', 'success');
      app.navigate('#/reports');
    } catch (e) {
      if (e && e.isStale) { reload(); return; }
      handleApiError(e);
    }
  }

  async function onCopy() {
    try {
      const res = await api.post(`/reports/${id}/copy`);
      const warnings = Array.isArray(res.warnings) ? res.warnings : [];
      if (warnings.length) toast(['複製しました。次の点を確認してください:', ...warnings.map((w) => w.message)].join('\n'), 'warn', { duration: 8000 });
      else toast('複製しました。新しい下書きを開きます', 'success');
      app.navigate(`#/reports/${res.id}/edit`);
    } catch (e) {
      handleApiError(e);
    }
  }

  const actions = [];
  if (Number(can.edit) === 1) actions.push(link('編集', `#/reports/${id}/edit`, { className: 'btn btn-secondary' }));
  if (Number(can.submit) === 1) actions.push(button(isResubmit ? '再提出' : '提出', { kind: 'primary', onClick: onSubmit }));
  if (Number(can.withdraw) === 1) actions.push(button('取下げ', { kind: 'danger-outline', onClick: onWithdraw }));
  if (Number(can.cancel) === 1) actions.push(button('取消', { kind: 'danger-outline', onClick: onCancel }));
  if (Number(can.delete) === 1) actions.push(button('削除', { kind: 'danger-outline', onClick: onDelete }));
  if (Number(can.copy) === 1) actions.push(button('複製', { kind: 'secondary', onClick: onCopy }));
  actions.push(link('申請一覧へ', '#/reports', { className: 'btn btn-ghost' }));

  const header = pageHeader(report.title || '（件名なし）', {
    badge: el('span', { class: 'row' }, badge(report.status, 'report'), report.status === 'PENDING' && isResubmit && Number(report.round) >= 2 ? badgeText('再提出', 'resubmit') : null),
    subtitle: el('span', '申請番号: ', reportNoEl(report)),
    actions,
  });

  /* ---------------- バナー ---------------- */
  const bannerEl = statusBanner(report, { actions: Number(can.edit) === 1 ? [link('編集', `#/reports/${id}/edit`, { className: 'btn btn-sm btn-secondary' })] : undefined });
  const inactiveWarn = Number(can.edit) === 1 && (report.lines || []).some((l) => Number(l.category_is_active) === 0 || Number(l.payment_method_is_active) === 0 || Number(l.tax_code_is_active) === 0)
    ? el('div', { class: 'banner banner-warn' }, el('div', { class: 'banner-body' }, el('div', { class: 'banner-title' }, '無効化されたマスタを含みます'), el('div', '無効化された経費区分・支払方法・税区分を含む明細があります。提出前に編集して変更してください。')))
    : null;

  /* ---------------- 承認操作パネル（?task_id=） ---------------- */
  const approvalPanel = taskId ? buildApprovalPanel({ app, report, taskId, reload }) : null;

  /* ---------------- 左列 ---------------- */
  const linesCard = card({
    title: '明細',
    actions: [el('span', { class: 'text-sm muted' }, `${(report.lines || []).length} 行`)],
    body: linesTable(report),
    flush: true,
  });

  const tasks = Array.isArray(report.tasks) ? report.tasks : [];
  const stepperCard = card({
    title: '承認ステップ',
    actions: [el('span', { class: 'text-sm muted' }, report.route_name ? `承認ルート: ${report.route_name}（${report.route_code}）` : '', report.round ? `　第 ${report.round} 回` : '')],
    body: tasks.length
      ? stepperByRound(tasks, { currentSeq: report.current_step, currentRound: report.round })
      : emptyState('未提出のため承認ステップはありません'),
  });

  const historyCard = card({ title: '履歴', body: historyTimeline(report) });

  /* ---------------- 右列 ---------------- */
  const applicant = report.applicant_login_id ? `${report.applicant_name ?? ''}（${report.applicant_login_id}）` : (report.applicant_name ?? '');
  const deptText = report.department_name
    ? report.department_name
    : (report.status === 'DRAFT' ? el('span', { class: 'muted' }, `${store.departmentName(app.user.department_id) || '未設定'}（提出時に確定）`) : null);
  const infoCard = card({
    title: '申請情報',
    body: kv([
      ['申請番号', reportNoEl(report)],
      ['状態', el('span', { class: 'row' }, badge(report.status, 'report'), report.status === 'PENDING' && report.current_step_name ? el('span', { class: 'text-sm muted' }, `現在: ${report.current_step_name}`) : null)],
      ['申請者', applicant],
      ['申請部門', deptText],
      ['合計（税込）', el('span', { class: 'amount-lg' }, `${fmtMoney(report.total_amount)} 円`)],
      ['消費税', `${fmtMoney(report.total_tax)} 円`],
      ['税抜', `${fmtMoney(Number(report.total_amount) - Number(report.total_tax))} 円`],
      ['支払要否', paymentLabel(report)],
      ['承認ルート', report.route_name ? `${report.route_name}（${report.route_code}）` : null],
      ['提出回数', report.round ? `${report.round} 回` : null],
      ['提出日時', fmtDateTime(report.submitted_at)],
      ['決裁日時', fmtDateTime(report.decided_at)],
      ['仕訳日時', fmtDateTime(report.journalized_at)],
      ['支払日時', fmtDateTime(report.paid_at)],
      ['作成日時', fmtDateTime(report.created_at)],
      ['更新日時', fmtDateTime(report.updated_at)],
    ]),
  });

  const journals = Array.isArray(report.journals) ? report.journals : [];
  let journalCard = null;
  if (journals.length || ['APPROVED', 'JOURNALIZED', 'PAID'].includes(report.status)) {
    const isAccounting = app.hasRole('ACCOUNTING');
    const list = journals.length
      ? el('div', { class: 'stack-sm' }, journals.map((j) => el('div', { class: 'row-between' },
        el('div', { class: 'stack-sm' },
          el('div', { class: 'row' },
            el('span', { class: 'text-strong' }, labelOf(JOURNAL_EVENT, j.event)),
            j.reversal_of_id ? badgeText('反対仕訳', 'muted') : null,
            badge(j.status, 'journal')),
          el('div', { class: 'text-sm muted' },
            j.entry_no ? el('span', { class: 'mono' }, j.entry_no) : `(下書き #${j.id})`,
            ` ・ ${fmtDate(j.entry_date)} ・ ${fmtMoney(j.total_debit)} 円`)),
        isAccounting ? link('開く', `#/accounting/journals/${j.id}`, { className: 'btn btn-sm btn-secondary' }) : null)))
      : el('div', { class: 'muted text-sm' }, report.status === 'APPROVED' ? '仕訳はまだ作成されていません（経理が作成します）' : '仕訳はありません');
    journalCard = card({ title: '仕訳', body: list });
  }

  const routeCard = report.route_snapshot && Array.isArray(report.route_snapshot.steps)
    ? el('details', { class: 'stepper-prev' },
      el('summary', `提出時の承認ルート定義（${report.route_snapshot.name ?? ''}）を表示`),
      el('ul', { class: 'help-list mt-2' }, report.route_snapshot.steps.map((s) => el('li', `${s.seq}. ${s.name}（${s.approver_type}${s.approver_ref !== null && s.approver_ref !== undefined ? `: ${s.approver_ref}` : ''} / ${s.mode}${s.min_amount ? ` / ${fmtMoney(s.min_amount)} 円以上` : ''}）`))))
    : null;

  const main = el('div', { class: 'grid grid-main-side' },
    el('div', { class: 'stack' }, linesCard.el, stepperCard.el, historyCard.el),
    el('div', { class: 'stack' }, infoCard.el, journalCard && journalCard.el, routeCard));

  return [header, bannerEl, inactiveWarn, approvalPanel, main].filter(Boolean);
}

/**
 * 承認操作パネル（承認者向け。F2 の承認画面から ?task_id= 付きで遷移してくる）。
 * @param {{ app: object, report: object, taskId: number, reload: () => any }} o
 * @returns {HTMLElement}
 */
function buildApprovalPanel({ app, report, taskId, reload }) {
  const { api } = app;
  const me = Number(app.user.id);
  const task = (report.tasks || []).find((t) => Number(t.id) === Number(taskId));
  if (!task) {
    return card({ title: '承認操作', body: el('div', { class: 'muted' }, '指定された承認タスクはこの申請にありません。') }).el;
  }
  const cands = Array.isArray(task.candidates) ? task.candidates : [];
  const myRow = cands.find((c) => Number(c.user_id) === me);
  const isCurrent = Number(task.is_current) === 1 && report.status === 'PENDING';
  const canAct = isCurrent && myRow && !myRow.acted_at;
  const isAdminProxy = isCurrent && !myRow && app.hasRole('ADMIN') && Number(report.applicant_id) !== me;

  if (!canAct && !isAdminProxy) {
    const why = !isCurrent
      ? `このタスクは処理済みです（タスク状態: ${labelOf({ PENDING: '承認待ち', APPROVED: '承認', REJECTED: '却下', RETURNED: '差戻し', SKIPPED: 'スキップ', CANCELLED: '取消' }, task.status)} / 申請状態: ${labelOf(REPORT_STATUS, report.status)}）`
      : (myRow && myRow.acted_at ? 'このタスクは既に処理済みです。' : 'あなたはこのタスクの候補者ではありません。');
    return card({ title: `承認操作（${task.step_name}）`, body: el('div', { class: 'muted' }, why, ' ', link('承認画面へ戻る', '#/approvals', { className: 'btn btn-sm btn-ghost' })) }).el;
  }

  const commentF = field.textarea({
    name: 'comment', label: 'コメント', rows: 3, maxlength: 1000,
    help: isAdminProxy ? '代理承認ではコメントが必須です' : '却下・差戻しの場合はコメントが必須です',
  });
  let behalfF = null;
  if (isAdminProxy) {
    const opts = cands
      .filter((c) => Number(c.user_id) !== Number(report.applicant_id) && !c.acted_at)
      .map((c) => ({ value: c.user_id, label: `${c.name}${c.is_delegate ? '（代理人）' : ''}${Number(c.is_active) === 0 ? '（無効）' : ''}` }));
    behalfF = field.select({ name: 'on_behalf_of_user_id', label: '被代理者（このタスクの候補者）', options: opts, number: true, required: true, value: opts.length === 1 ? opts[0].value : null });
  }

  const progress = task.mode === 'ALL'
    ? (() => {
      const targets = cands.filter((c) => Number(c.is_active) !== 0 && !c.is_delegate);
      const acted = targets.filter((c) => c.acted_at).length;
      return el('div', { class: 'text-sm muted' }, `全員承認: 済 ${acted}/${targets.length}`);
    })()
    : null;

  const ACTION_LABEL = { approve: '承認', reject: '却下', return: '差戻し' };

  async function act(action) {
    commentF.clearError();
    if (behalfF) behalfF.clearError();
    const comment = String(commentF.value ?? '').trim();
    if (action !== 'approve' && !comment) { commentF.setError('コメントを入力してください'); commentF.focus(); return; }
    if (isAdminProxy && !comment) { commentF.setError('代理承認ではコメントが必須です'); commentF.focus(); return; }
    if (behalfF && behalfF.value === null) { behalfF.setError('被代理者を選択してください'); behalfF.focus(); return; }
    if (action !== 'approve') {
      const ok = await confirm(`この申請を${ACTION_LABEL[action]}します。よろしいですか？`, { title: ACTION_LABEL[action], okLabel: ACTION_LABEL[action], danger: true });
      if (!ok) return;
    }
    const payload = { comment: comment || undefined };
    if (behalfF) payload.on_behalf_of_user_id = behalfF.value;
    try {
      await api.post(`/approvals/${taskId}/${action}`, payload);
      toast(`${ACTION_LABEL[action]}しました`, 'success');
      app.navigate('#/approvals');
    } catch (e) {
      if (e && e.isStale) { reload(); return; }
      if (e && e.name === 'ApiError' && e.status === 422 && typeof e.fieldErrors === 'function') {
        let shown = false;
        for (const [path, msgs] of e.fieldErrors()) {
          if (path === 'comment') { commentF.setError(msgs.join(' / ')); shown = true; }
          else if (path === 'on_behalf_of_user_id' && behalfF) { behalfF.setError(msgs.join(' / ')); shown = true; }
        }
        if (!shown) toast(e.message, 'error');
        e.handled = true;
        return;
      }
      handleApiError(e);
    }
  }

  const buttons = el('div', { class: 'form-actions' },
    button('承認', { kind: 'primary', onClick: () => act('approve') }),
    button('却下', { kind: 'danger', onClick: () => act('reject') }),
    button('差戻し', { kind: 'danger-outline', onClick: () => act('return') }),
    el('span', { class: 'spacer' }),
    link('承認画面へ戻る', '#/approvals', { className: 'btn btn-ghost' }));

  const title = `承認操作（${task.step_name}）${isAdminProxy ? ' — 代理承認（管理者）' : (myRow && myRow.is_delegate ? ' — 委任による承認' : '')}`;
  return card({
    title,
    actions: [el('span', { class: 'text-sm muted' }, `第 ${task.round} 回 / ステップ ${task.seq}`)],
    body: el('div', { class: 'stack-sm' },
      progress,
      behalfF && behalfF.el,
      commentF.el,
      buttons),
  }).el;
}
