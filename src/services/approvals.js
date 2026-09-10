/**
 * src/services/approvals.js — 承認操作の業務ロジック（SPEC 6.4 / 6.5 / 8 章）
 *
 *   inbox(ctx)                              自分の承認対象（6.4 の SQL + 8 章の項目）
 *   inboxCount(ctx)                         ダッシュボード用の件数
 *   history(ctx, query)                     自分が処理したタスク一覧
 *   act(ctx, taskId, action, {comment, on_behalf_of_user_id})
 *                                           approve / reject / return（tx 内再検証 409 STATE_CHANGED、ANY / ALL、委任、ADMIN 代理、次ステップ遷移）
 *                                           委任は approval_task_candidates.delegate_user_id（提出時スナップショット）だけを見る。
 *                                           候補者でもある ADMIN が他の候補者を on_behalf_of_user_id に指定したときは代理として処理する（6.4）
 *   listAdminTasks(ctx, query)              GET /admin/approval-tasks（進行中タスク・候補者名・無効ユーザー警告）
 *   testRoute(ctx, body)                    POST /admin/approval-routes/test（保存済 or 未保存定義。matched_route / steps / warnings / shadowed_by）
 *
 * 規約: 同期関数。書込みは ctx.tx() 内。403 / 422 の事前判定は tx の外（読取のみ）で行い、tx 内では状態を再検証して 409 にする。
 */

import { hasRole } from '../auth.js';
import { loadMasters } from '../api/masters.js';
import { HttpError, audit, notFound, paginate, parseJson, toInt, validationError } from '../util.js';
import { buildTasks, isAllModeComplete, selectRoute, shouldSkipSameApprover } from '../engines/approval.js';
import { validateRoute } from '../../public/js/shared/validate-route.mjs';
import {
  MAX_COMMENT_LEN, buildSubject, decorateTaskCandidates, detail, insertHistory, loadEngineMasters, loadRoutes, stateChangedError,
} from './reports.js';

/** 承認操作 → タスク状態 / 監査 action */
const ACTIONS = Object.freeze({
  APPROVE: { taskStatus: 'APPROVED', reportStatus: null, label: '承認' },
  REJECT: { taskStatus: 'REJECTED', reportStatus: 'REJECTED', label: '却下' },
  RETURN: { taskStatus: 'RETURNED', reportStatus: 'RETURNED', label: '差戻し' },
});

/**
 * 候補行が「行動できる」条件（SQL 断片。候補テーブルの別名 c、タスクの別名 t を前提）。
 *   本来の候補者行: acted_at IS NULL
 *   委任先行（is_delegate=1）: 自分を委任先（delegate_user_id）とする本来の候補者行が 1 つでも未行動のときだけ有効
 *   （委任元が自分で処理済みなら委任先の席は消える。提出時スナップショットのみを見る）
 */
const ACTIVE_CANDIDATE_SQL = `c.acted_at IS NULL
     AND (c.is_delegate = 0 OR EXISTS (SELECT 1 FROM approval_task_candidates p
                                        WHERE p.task_id = t.id AND p.is_delegate = 0 AND p.delegate_user_id = c.user_id AND p.acted_at IS NULL))`;

/**
 * tx 外の監査記録（失敗しても処理を止めない）。
 */
function safeAudit(ctx, action, targetType, targetId, detailObj) {
  try { audit(ctx, action, targetType, targetId, detailObj); } catch (e) { console.error('監査記録に失敗:', e); }
}

/**
 * 経過日数（提出日時から now まで。切り捨て）。
 * @param {string|null} submittedAt
 * @param {string} now
 * @returns {number}
 */
function daysElapsed(submittedAt, now) {
  const a = Date.parse(submittedAt ?? '');
  const b = Date.parse(now);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.max(0, Math.floor((b - a) / 86400000));
}

/* ------------------------------------------------------------------ */
/* inbox / history                                                     */
/* ------------------------------------------------------------------ */

const INBOX_SQL = `
  SELECT t.id AS task_id, t.report_id, r.report_no, r.title, r.total_amount, r.submitted_at, r.round, r.applicant_id, r.department_id,
         t.seq, t.step_name, t.mode, t.approver_type, c.is_delegate,
         u.name AS applicant_name, d.name AS department_name,
         (SELECT COUNT(*) FROM approval_tasks t2 WHERE t2.report_id = r.id AND t2.round = r.round) AS total_steps,
         (SELECT COUNT(*) FROM approval_task_candidates c2 JOIN users u2 ON u2.id = c2.user_id
           WHERE c2.task_id = t.id AND c2.is_delegate = 0 AND u2.is_active = 1) AS candidate_count,
         (SELECT COUNT(*) FROM approval_task_candidates c2 WHERE c2.task_id = t.id AND c2.is_delegate = 0 AND c2.acted_at IS NOT NULL) AS acted_count,
         (SELECT COUNT(*) FROM approval_task_candidates c2 WHERE c2.task_id = t.id) AS total_candidates
    FROM approval_tasks t
    JOIN approval_task_candidates c ON c.task_id = t.id
    JOIN expense_reports r ON r.id = t.report_id
    JOIN users u ON u.id = r.applicant_id
    LEFT JOIN departments d ON d.id = r.department_id
   WHERE c.user_id = ? AND ${ACTIVE_CANDIDATE_SQL} AND t.status = 'PENDING'
     AND r.status = 'PENDING' AND t.round = r.round AND t.seq = r.current_step`;

/**
 * 自分の承認待ち一覧（6.4 の判定 SQL）。
 * @param {object} ctx
 * @returns {{items: object[], total: number}}
 */
export function inbox(ctx) {
  const { db, user, now } = ctx;
  const items = db.all(`${INBOX_SQL} ORDER BY r.submitted_at ASC, t.id ASC`, user.id).map((x) => ({
    ...x,
    is_delegate: Number(x.is_delegate),
    total_steps: Number(x.total_steps),
    candidate_count: Number(x.candidate_count),
    acted_count: Number(x.acted_count),
    total_candidates: Number(x.total_candidates),
    is_resubmit: Number(x.round) >= 2 ? 1 : 0,
    days_elapsed: daysElapsed(x.submitted_at, now),
  }));
  return { items, total: items.length };
}

/**
 * 自分の承認待ち件数（ダッシュボード用）。
 * @param {object} ctx
 * @returns {number}
 */
export function inboxCount(ctx) {
  const row = ctx.db.get(
    `SELECT COUNT(*) AS n FROM approval_tasks t JOIN approval_task_candidates c ON c.task_id = t.id JOIN expense_reports r ON r.id = t.report_id
      WHERE c.user_id = ? AND ${ACTIVE_CANDIDATE_SQL} AND t.status = 'PENDING' AND r.status = 'PENDING' AND t.round = r.round AND t.seq = r.current_step`, ctx.user.id);
  return Number(row?.n ?? 0);
}

/**
 * 自分が処理した（承認・却下・差戻しを行った）タスクの一覧。代理で処理したものも含む。
 * @param {object} ctx
 * @param {object} query {limit, offset}
 * @returns {{items: object[], total: number}}
 */
export function history(ctx, query = {}) {
  const { db, user } = ctx;
  const { limit, offset } = paginate(query);
  const where = `WHERE h.actor_id = ? AND h.action IN ('APPROVE', 'REJECT', 'RETURN')`;
  const total = Number(db.get(`SELECT COUNT(*) AS n FROM approval_history h ${where}`, user.id).n);
  const items = db.all(
    `SELECT h.id AS history_id, h.report_id, h.round, h.seq, h.action, h.comment, h.created_at AS acted_at,
            h.on_behalf, h.on_behalf_of_user_id, b.name AS on_behalf_of_name,
            t.id AS task_id, t.step_name, t.mode, t.status AS task_status,
            r.report_no, r.title, r.total_amount, r.status AS report_status, r.applicant_id, u.name AS applicant_name, d.name AS department_name
       FROM approval_history h
       JOIN expense_reports r ON r.id = h.report_id
       JOIN users u ON u.id = r.applicant_id
       LEFT JOIN departments d ON d.id = r.department_id
       LEFT JOIN approval_tasks t ON t.report_id = h.report_id AND t.round = h.round AND t.seq = h.seq
       LEFT JOIN users b ON b.id = h.on_behalf_of_user_id
       ${where} ORDER BY h.id DESC LIMIT ? OFFSET ?`, user.id, limit, offset);
  return { items, total, limit, offset };
}

/* ------------------------------------------------------------------ */
/* 承認操作                                                            */
/* ------------------------------------------------------------------ */

/**
 * 同 round の前ステップで承認した（acted_by）ユーザー ID の集合。
 * @param {object} db
 * @param {number} reportId
 * @param {number} round
 * @returns {Set<number>}
 */
function approvedUserIds(db, reportId, round) {
  const rows = db.all(
    `SELECT acted_by AS uid FROM approval_tasks WHERE report_id = ? AND round = ? AND status = 'APPROVED' AND acted_by IS NOT NULL
     UNION
     SELECT c.acted_by AS uid FROM approval_task_candidates c JOIN approval_tasks t ON t.id = c.task_id
      WHERE t.report_id = ? AND t.round = ? AND c.action = 'APPROVE' AND c.acted_by IS NOT NULL`, reportId, round, reportId, round);
  return new Set(rows.map((x) => Number(x.uid)));
}

/**
 * 次の PENDING ステップへ進める（skip_if_same_approver の再評価を含む）。
 * @param {object} db
 * @param {object} r 申請行
 * @param {number} fromSeq 現在のステップ seq
 * @param {string} now
 * @returns {{status: 'PENDING'|'APPROVED', current_step: number|null, skipped: number[]}}
 */
function advance(db, r, fromSeq, now) {
  const snapshot = parseJson(r.route_snapshot_json, null);
  const stepsBySeq = new Map((snapshot?.steps ?? []).map((s) => [Number(s.seq), s]));
  const approved = approvedUserIds(db, r.id, r.round);
  const skipped = [];
  const rest = db.all('SELECT * FROM approval_tasks WHERE report_id = ? AND round = ? AND seq > ? ORDER BY seq', r.id, r.round, fromSeq);
  for (const nt of rest) {
    if (nt.status !== 'PENDING') continue;
    const step = stepsBySeq.get(Number(nt.seq));
    if (step && Number(step.skip_if_same_approver) === 1) {
      const cands = db.all('SELECT user_id, is_delegate FROM approval_task_candidates WHERE task_id = ?', nt.id);
      if (shouldSkipSameApprover(step, cands, approved)) {
        db.run(`UPDATE approval_tasks SET status = 'SKIPPED', skip_reason = 'SAME_APPROVER' WHERE id = ?`, nt.id);
        insertHistory(db, { report_id: r.id, round: r.round, seq: nt.seq, action: 'SKIP', actor_id: null, detail: { skip_reason: 'SAME_APPROVER', step_name: nt.step_name }, created_at: now });
        skipped.push(nt.seq);
        continue;
      }
    }
    return { status: 'PENDING', current_step: nt.seq, skipped };
  }
  return { status: 'APPROVED', current_step: null, skipped };
}

/**
 * 承認・却下・差戻し（6.4）。
 * @param {object} ctx
 * @param {number} taskId
 * @param {'APPROVE'|'REJECT'|'RETURN'} action
 * @param {{comment?: string, on_behalf_of_user_id?: number}} [body]
 * @returns {object} 申請詳細（GET /reports/:id と同形）
 */
export function act(ctx, taskId, action, body = {}) {
  const { db, tx, user, now } = ctx;
  const def = ACTIONS[action];
  if (!def) throw validationError([{ field: 'action', message: '操作が不正です' }]);
  const comment = body?.comment === undefined || body?.comment === null ? '' : String(body.comment).trim();
  const details = [];
  if (action !== 'APPROVE' && !comment) details.push({ field: 'comment', message: `${def.label}にはコメントが必要です` });
  if (comment.length > MAX_COMMENT_LEN) details.push({ field: 'comment', message: `コメントは ${MAX_COMMENT_LEN} 文字以内で入力してください` });
  let onBehalfInput = null;
  if (!(body?.on_behalf_of_user_id === undefined || body?.on_behalf_of_user_id === null || body?.on_behalf_of_user_id === '')) {
    onBehalfInput = toInt(body.on_behalf_of_user_id);
    if (onBehalfInput === null || onBehalfInput < 1) details.push({ field: 'on_behalf_of_user_id', message: '被代理者の指定が不正です' });
  }
  if (details.length) throw validationError(details);

  /* ---- 事前判定（tx 外・読取のみ）: 404 / 403 / 422 ---- */
  const pre = db.get(
    `SELECT t.id, t.report_id, t.round, t.seq, t.status AS task_status, t.mode, r.applicant_id, r.status AS report_status
       FROM approval_tasks t JOIN expense_reports r ON r.id = t.report_id WHERE t.id = ?`, taskId);
  if (!pre) throw notFound('承認タスクが見つかりません');
  const myRow = db.get('SELECT * FROM approval_task_candidates WHERE task_id = ? AND user_id = ?', taskId, user.id);
  let onBehalf = 0;
  let targetUserId;
  // ADMIN が自分以外の候補者を被代理者に指定したときだけ代理として扱う（一般ユーザーの on_behalf_of_user_id は無視して本人として処理）
  const wantsProxy = hasRole(user, 'ADMIN') && onBehalfInput !== null && onBehalfInput !== Number(user.id);
  if (myRow && !wantsProxy) {
    // 候補者本人（ADMIN 自身が候補で被代理者の指定が無い／自分自身なら本人として処理）
    if (myRow.acted_at !== null) {
      throw stateChangedError(db, pre.report_id, hasRole(user, 'ADMIN')
        ? '既にこのタスクを処理済みです。残りの候補者の代理承認は on_behalf_of_user_id を指定してください'
        : '既にこのタスクを処理済みです');
    }
    targetUserId = user.id;
  } else if (hasRole(user, 'ADMIN')) {
    // 候補外の ADMIN、または候補者でもある ADMIN が他の候補者を被代理者に指定した場合（行動済みでも残りの候補者を代理できる）
    if (onBehalfInput === null) throw validationError([{ field: 'on_behalf_of_user_id', message: '代理承認では被代理者（このタスクの候補者）を指定してください' }]);
    if (!comment) throw validationError([{ field: 'comment', message: '代理承認ではコメントが必須です' }]);
    if (Number(pre.applicant_id) === Number(user.id)) throw new HttpError(403, 'SELF_APPROVAL_FORBIDDEN', '自分の申請に対して代理承認はできません');
    if (onBehalfInput === Number(pre.applicant_id)) throw new HttpError(403, 'SELF_APPROVAL_FORBIDDEN', '申請者本人を被代理者に指定することはできません');
    const row = db.get('SELECT * FROM approval_task_candidates WHERE task_id = ? AND user_id = ?', taskId, onBehalfInput);
    if (!row) throw validationError([{ field: 'on_behalf_of_user_id', message: '指定したユーザーはこのタスクの候補者ではありません' }]);
    onBehalf = 1;
    targetUserId = onBehalfInput;
  } else {
    safeAudit(ctx, 'ACCESS_DENIED', 'approval_tasks', taskId, { reason: 'NOT_CANDIDATE', action });
    throw new HttpError(403, 'FORBIDDEN', 'このタスクの候補者ではありません');
  }

  return tx(() => {
    /* ---- 同一 tx 内の再検証（6.4）---- */
    const cur = db.get(
      `SELECT t.*, r.round AS r_round FROM approval_tasks t JOIN expense_reports r ON r.id = t.report_id
        WHERE t.id = ? AND r.status = 'PENDING' AND t.status = 'PENDING' AND t.seq = r.current_step AND t.round = r.round
          AND EXISTS (SELECT 1 FROM approval_task_candidates c WHERE c.task_id = t.id AND c.user_id = ? AND ${ACTIVE_CANDIDATE_SQL})`,
      taskId, targetUserId);
    if (!cur) {
      // 委任先行で、委任元が全員処理済みのために無効になった場合はその旨を伝える（APR-05）
      const stale = db.get(
        `SELECT 1 AS x FROM approval_task_candidates c WHERE c.task_id = ? AND c.user_id = ? AND c.is_delegate = 1 AND c.acted_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM approval_task_candidates p WHERE p.task_id = c.task_id AND p.is_delegate = 0 AND p.delegate_user_id = c.user_id AND p.acted_at IS NULL)`,
        taskId, targetUserId);
      throw stateChangedError(db, pre.report_id, stale ? '委任元が既に処理済みです' : '承認タスクの状態が変わっています');
    }
    const r = db.get('SELECT * FROM expense_reports WHERE id = ?', pre.report_id);
    const targetRow = db.get('SELECT * FROM approval_task_candidates WHERE task_id = ? AND user_id = ?', taskId, targetUserId);

    /* ---- 候補行の記録 ---- */
    db.run('UPDATE approval_task_candidates SET acted_at = ?, acted_by = ?, action = ? WHERE task_id = ? AND user_id = ?', now, user.id, action, taskId, targetUserId);

    // 委任先として行動した場合（本人としての候補を兼ねる場合を含む）は、提出時スナップショット（delegate_user_id=自分）で
    // 自分を委任先とする委任元（未行動）の行にも acted_at / acted_by=委任先 を記録する。users.delegate_user_id は参照しない（6.3 / 6.4）。
    let onBehalfOfUserId = onBehalf ? targetUserId : null;
    let creditedPrincipalIds = [];
    if (targetUserId === Number(user.id)) {
      creditedPrincipalIds = db.all(
        `SELECT user_id FROM approval_task_candidates WHERE task_id = ? AND is_delegate = 0 AND acted_at IS NULL AND delegate_user_id = ? AND user_id <> ? ORDER BY user_id`,
        taskId, user.id, user.id).map((x) => Number(x.user_id));
      if (creditedPrincipalIds.length) {
        db.run(
          `UPDATE approval_task_candidates SET acted_at = ?, acted_by = ?, action = ?
            WHERE task_id = ? AND is_delegate = 0 AND acted_at IS NULL AND delegate_user_id = ? AND user_id <> ?`,
          now, user.id, action, taskId, user.id, user.id);
        // 履歴には on_behalf=1 と委任元（複数なら先頭。全員は detail.credited_principal_ids）を併記する（5 章）
        onBehalf = 1;
        onBehalfOfUserId = creditedPrincipalIds[0];
      }
    }

    /* ---- タスク状態 ---- */
    let taskDone = false;
    let allComplete = null;
    if (action === 'APPROVE') {
      if (cur.mode === 'ALL') {
        const rows = db.all(
          `SELECT c.user_id, c.is_delegate, c.acted_at, u.is_active FROM approval_task_candidates c JOIN users u ON u.id = c.user_id WHERE c.task_id = ?`, taskId);
        allComplete = isAllModeComplete(rows);
        taskDone = allComplete;
      } else {
        taskDone = true;
      }
    } else {
      taskDone = true;
    }
    if (taskDone) {
      db.run('UPDATE approval_tasks SET status = ?, acted_by = ?, acted_at = ?, comment = ? WHERE id = ?', def.taskStatus, user.id, now, comment || null, taskId);
    }
    const acted = db.get(
      `SELECT COUNT(*) AS n FROM approval_task_candidates WHERE task_id = ? AND is_delegate = 0 AND acted_at IS NOT NULL`, taskId);
    insertHistory(db, {
      report_id: r.id, round: r.round, seq: cur.seq, action, actor_id: user.id, on_behalf: onBehalf, on_behalf_of_user_id: onBehalfOfUserId, comment: comment || null,
      detail: {
        task_id: taskId, mode: cur.mode, task_completed: taskDone ? 1 : 0, acted_count: Number(acted.n), is_delegate: Number(targetRow.is_delegate),
        // 委任により埋めた委任元の全員（1 回の操作で複数の委任元を代理した場合の追跡用。委任元でない自分の行は含まない）
        credited_principal_ids: creditedPrincipalIds,
        acted_as_principal: Number(targetRow.is_delegate) === 0 && targetUserId === Number(user.id) ? 1 : 0,
      },
      created_at: now,
    });

    /* ---- 申請状態 ---- */
    let status = 'PENDING';
    let currentStep = r.current_step;
    let decidedAt = r.decided_at;
    if (action === 'APPROVE') {
      if (taskDone) {
        const adv = advance(db, r, cur.seq, now);
        status = adv.status;
        currentStep = adv.current_step;
        if (status === 'APPROVED') decidedAt = now;
      }
    } else {
      db.run(`UPDATE approval_tasks SET status = 'CANCELLED' WHERE report_id = ? AND round = ? AND seq > ? AND status = 'PENDING'`, r.id, r.round, cur.seq);
      status = def.reportStatus;
      if (status === 'REJECTED') decidedAt = now;
    }
    db.run('UPDATE expense_reports SET status = ?, current_step = ?, decided_at = ?, updated_at = ?, version = version + 1 WHERE id = ?',
      status, currentStep, decidedAt, now, r.id);
    audit(ctx, action, 'expense_reports', r.id, {
      task_id: taskId, round: r.round, seq: cur.seq, comment: comment || null, on_behalf_of_user_id: onBehalfOfUserId, on_behalf: onBehalf,
      credited_principal_ids: creditedPrincipalIds, result_status: status,
    });
    return detail(ctx, r.id, { skipAccessCheck: true });
  });
}

/* ------------------------------------------------------------------ */
/* 管理者向け: 進行中タスク・ルートテスト                                 */
/* ------------------------------------------------------------------ */

/**
 * 進行中タスク一覧（GET /admin/approval-tasks）。既定は現 round の現在ステップ（代理承認の対象）のみ。
 * @param {object} ctx
 * @param {object} query {status?, all?, limit?, offset?}
 * @returns {{items: object[], total: number}}
 */
export function listAdminTasks(ctx, query = {}) {
  const { db, now } = ctx;
  const status = query.status === undefined || query.status === '' ? 'PENDING' : String(query.status);
  const statuses = status.split(',').map((s) => s.trim()).filter(Boolean);
  const valid = ['PENDING', 'APPROVED', 'REJECTED', 'RETURNED', 'SKIPPED', 'CANCELLED'];
  const bad = statuses.filter((s) => !valid.includes(s));
  if (bad.length) throw validationError([{ field: 'status', message: `不明なタスク状態です: ${bad.join(', ')}` }]);
  const includeAll = query.all === '1' || query.all === 'true';
  const where = [`t.status IN (${statuses.map(() => '?').join(', ')})`];
  const params = [...statuses];
  if (!includeAll) { where.push(`r.status = 'PENDING' AND t.round = r.round AND t.seq = r.current_step`); }
  const whereSql = `WHERE ${where.join(' AND ')}`;
  const { limit, offset } = paginate(query);
  const total = Number(db.get(`SELECT COUNT(*) AS n FROM approval_tasks t JOIN expense_reports r ON r.id = t.report_id ${whereSql}`, ...params).n);
  const tasks = db.all(
    `SELECT t.id AS task_id, t.report_id, t.round, t.seq, t.step_name, t.approver_type, t.approver_ref, t.mode, t.status, t.skip_reason,
            t.acted_by, ab.name AS acted_by_name, t.acted_at, t.comment,
            r.report_no, r.title, r.total_amount, r.status AS report_status, r.submitted_at, r.round AS report_round, r.current_step,
            r.applicant_id, u.name AS applicant_name, d.name AS department_name,
            (SELECT COUNT(*) FROM approval_tasks t2 WHERE t2.report_id = r.id AND t2.round = r.round) AS total_steps
       FROM approval_tasks t JOIN expense_reports r ON r.id = t.report_id JOIN users u ON u.id = r.applicant_id
       LEFT JOIN departments d ON d.id = r.department_id LEFT JOIN users ab ON ab.id = t.acted_by
       ${whereSql} ORDER BY r.submitted_at ASC, t.report_id ASC, t.seq ASC LIMIT ? OFFSET ?`, ...params, limit, offset);
  const ids = tasks.map((t) => t.task_id);
  const candsByTask = new Map();
  if (ids.length) {
    const rows = db.all(
      `SELECT c.task_id, c.user_id, c.is_delegate, c.delegate_user_id, c.acted_at, c.acted_by, c.action, u.name, u.login_id, u.is_active, ab.name AS acted_by_name
         FROM approval_task_candidates c JOIN users u ON u.id = c.user_id LEFT JOIN users ab ON ab.id = c.acted_by
        WHERE c.task_id IN (${ids.map(() => '?').join(', ')}) ORDER BY c.task_id, c.is_delegate, c.user_id`, ...ids);
    for (const c of rows) {
      if (!candsByTask.has(c.task_id)) candsByTask.set(c.task_id, []);
      const { task_id, ...rest } = c;
      candsByTask.get(task_id).push(rest);
    }
  }
  const items = tasks.map((t) => {
    const candidates = candsByTask.get(t.task_id) ?? [];
    const principals = candidates.filter((c) => Number(c.is_delegate) === 0);
    const inactive = candidates.filter((c) => Number(c.is_active) !== 1);
    const remaining = candidates.filter((c) => Number(c.is_active) === 1 && c.acted_at === null).length;
    const warnings = [];
    if (inactive.length) warnings.push({ code: 'INACTIVE_CANDIDATE', message: `無効化されたユーザーが候補に含まれています: ${inactive.map((c) => c.name).join('、')}` });
    if (t.status === 'PENDING' && remaining === 0) warnings.push({ code: 'NO_ACTIVE_CANDIDATE', message: '行動できる有効な候補者がいません。代理承認で処理してください' });
    return {
      ...t,
      is_current: t.report_status === 'PENDING' && t.round === t.report_round && t.seq === t.current_step ? 1 : 0,
      is_resubmit: Number(t.round) >= 2 ? 1 : 0,
      days_elapsed: daysElapsed(t.submitted_at, now),
      total_steps: Number(t.total_steps),
      candidates,
      candidate_count: principals.filter((c) => Number(c.is_active) === 1).length,
      acted_count: principals.filter((c) => c.acted_at !== null).length,
      remaining_active_candidates: remaining,
      has_inactive_candidate: inactive.length ? 1 : 0,
      warnings,
    };
  });
  return { items, total, limit, offset };
}

/**
 * ルートテスト（6.5）。保存済みルート群、または body.route の未保存定義を評価する。
 * @param {object} ctx
 * @param {{applicant_id:number, amount:number, category_ids?:number[], payment_method_ids?:number[], department_id?:number,
 *   submit_date?:string, route?: {id?:number, code?:string, name?:string, priority?:number, is_default?:number, condition_json?:*, steps_json?:*}}} body
 * @returns {{matched_route: object|null, matched: boolean, by_default: boolean, shadowed_by: object[], steps: object[], warnings: object[], errors: object[], subject: object}}
 */
export function testRoute(ctx, body = {}) {
  const { db, now } = ctx;
  const details = [];
  const applicantId = toInt(body.applicant_id);
  if (applicantId === null) details.push({ field: 'applicant_id', message: '申請者を指定してください' });
  const amount = toInt(body.amount);
  if (amount === null || amount < 0) details.push({ field: 'amount', message: '金額は 0 以上の整数で指定してください' });
  const idList = (v, field) => {
    if (v === undefined || v === null || v === '') return [];
    if (!Array.isArray(v)) { details.push({ field, message: '配列で指定してください' }); return []; }
    return v.map((x) => toInt(x)).filter((x) => x !== null);
  };
  const categoryIds = idList(body.category_ids, 'category_ids');
  const paymentMethodIds = idList(body.payment_method_ids, 'payment_method_ids');
  if (details.length) throw validationError(details);

  const applicant = db.get('SELECT id, name, department_id, is_active FROM users WHERE id = ?', applicantId);
  if (!applicant) throw validationError([{ field: 'applicant_id', message: '申請者が存在しません' }]);
  let departmentId = body.department_id === undefined || body.department_id === null || body.department_id === '' ? null : toInt(body.department_id);
  if (departmentId === null) departmentId = applicant.department_id === null || applicant.department_id === undefined ? null : Number(applicant.department_id);
  const submitDate = body.submit_date && /^\d{4}-\d{2}-\d{2}$/.test(String(body.submit_date)) ? String(body.submit_date) : String(now).slice(0, 10);

  const errors = [];
  const warnings = [];
  if (departmentId === null) errors.push({ code: 'NO_DEPARTMENT', message: '申請者に所属部門が設定されていません（提出は NO_DEPARTMENT になります）' });

  const masters = loadEngineMasters(db);
  const lines = [...categoryIds.map((c) => ({ category_id: c, payment_method_id: null })), ...paymentMethodIds.map((p) => ({ category_id: null, payment_method_id: p }))];
  const subject = buildSubject(db, masters, { applicant_id: applicantId, department_id: departmentId, total_amount: amount }, lines);
  subject.category_ids = [...new Set(categoryIds)];
  subject.payment_method_ids = [...new Set(paymentMethodIds)];

  const routes = loadRoutes(db);
  let target = null;
  if (body.route && typeof body.route === 'object') {
    const v = validateRoute({ code: body.route.code ?? 'TEST', name: body.route.name ?? '(テスト)', priority: body.route.priority ?? 0, ...body.route }, loadMasters(db));
    if (!v.ok) throw new HttpError(422, 'VALIDATION', 'ルート定義に誤りがあります', v.errors.map((e) => ({ field: `route.${e.path}`, message: e.message })));
    for (const w of v.warnings) warnings.push({ code: 'ROUTE_DEFINITION', path: `route.${w.path}`, message: w.message });
    const id = toInt(body.route.id);
    let priority = toInt(body.route.priority);
    if (priority === null && id !== null) priority = routes.find((x) => Number(x.id) === id)?.priority ?? null;
    target = {
      id, code: body.route.code ?? null, name: body.route.name ?? null, priority: priority === null ? Number.POSITIVE_INFINITY : priority,
      is_default: Number(body.route.is_default ?? 0), is_active: 1, condition: v.normalized.condition, steps: v.normalized.steps,
    };
  }
  const sel = selectRoute(routes, subject, target ? { target } : {});
  const summarize = (x) => (x ? { id: x.id ?? null, code: x.code ?? null, name: x.name ?? null, priority: Number.isFinite(x.priority) ? x.priority : null, is_default: Number(x.is_default ?? 0) } : null);
  const shadowedBy = sel.shadowed_by.map(summarize);
  if (shadowedBy.length) warnings.push({ code: 'SHADOWED', message: `より小さい優先度の有効ルートが先に一致します: ${shadowedBy.map((x) => x.code ?? x.name).join('、')}` });

  let steps = [];
  const evalRoute = sel.route ?? target;   // 未保存定義は条件不一致でもステップを評価して見せる
  if (!evalRoute) {
    errors.push({ code: 'NO_ROUTE', message: '適用できる承認ルートがありません' });
  } else {
    if (target && !sel.route) warnings.push({ code: 'CONDITION_NOT_MATCHED', message: 'このテスト条件では指定ルートの条件に一致しません（ステップの評価結果のみ表示しています）' });
    if (sel.by_default) warnings.push({ code: 'BY_DEFAULT', message: '条件に一致するルートが無いため既定ルートが選択されました' });
    const built = buildTasks({ route: evalRoute, report: { total_amount: amount, department_id: departmentId }, applicant: { id: applicantId }, masters, submitDate, stopOnError: false });
    steps = decorateTaskCandidates(built.tasks, masters);
    for (const e of built.errors) {
      errors.push({ code: e.code, message: e.message, step_name: e.step_name, seq: e.seq });
      warnings.push({ code: 'NO_APPROVER', seq: e.seq, message: `ステップ「${e.step_name}」は候補者 0 人で on_empty=ERROR のため提出エラーになります` });
    }
    if (built.allSkipped && built.errors.length === 0) warnings.push({ code: 'ALL_SKIPPED', message: '全ステップがスキップされるため、提出と同時に承認済になります' });
  }
  return {
    matched_route: summarize(sel.route),
    matched: sel.matched,
    by_default: sel.by_default,
    shadowed_by: shadowedBy,
    steps,
    warnings,
    errors,
    subject: { ...subject, applicant_name: applicant.name, submit_date: submitDate },
  };
}
