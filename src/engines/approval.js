/**
 * src/engines/approval.js — 承認エンジン（純関数。DB・HTTP に依存しない）
 *
 * 役割（SPEC 6 章）:
 *   - matchCondition(condition, subject)   ルート条件の一致判定（6.1。複数キーは AND、半開区間 [min, max)）
 *   - selectRoute(routes, subject, {target}) ルート選択（6.2。priority 昇順・同値は id 昇順・default フォールバック。
 *                                            target 指定時は未保存定義を評価し shadowed_by を返す = 6.5 のルートテスト用）
 *   - resolveManager(departmentId, excludeUserId, masters) 部門長解決（6.1。parent_id を辿る。深さ上限 20）
 *   - departmentAncestors(departmentId, departments)       申請部門の祖先 ID 列（条件 department_ids の配下判定用）
 *   - buildTasks({...})                    ステップ実体化（6.3 の ①〜⑦ を順序どおり。委任 ③・ESCALATE・skip_if_same_approver）
 *   - isAllModeComplete(candidates, users)  ALL モードの完了条件（6.4）
 *   - shouldSkipSameApprover(step, candidates, approvedUserIds) 次ステップへ進む際の ⑥ 再評価（approvals.act が使う）
 *
 * 入出力はすべてプレーンオブジェクト。masters の形:
 *   { users:[{id,name,is_active,department_id,delegate_user_id,delegate_from,delegate_to}],
 *     departments:[{id,parent_id,manager_user_id,is_active}],
 *     userRoles:[{user_id, role_code}] }
 *
 * 設計メモ:
 *   - 「候補者全員」（⑥・ALL 完了）は委任先（is_delegate=1）を除いた本来の候補者で判定する（6.4 の ALL 完了条件と同じ扱い）。
 *   - 委任関係は提出時スナップショットとして本来の候補者の行に delegate_user_id で残す（approvals.act はこの値だけを見て
 *     委任元の行を埋める。users.delegate_user_id の後発変更・期間満了は影響しない = 6.3「候補者はスナップショット固定」）。
 *   - ⑤ で申請者本人を除外するとき、本人に由来する委任先（本人の delegate_user_id）も併せて除外する。
 *     委任先は本人の承認権を引き継ぐだけであり、本人に権利が無い自分の申請には委任先にも権利が無いため。
 *   - 申請者が「他人の委任先として」だけ候補に含まれる場合は、その行だけを除外する（ESCALATE の付け替えは行わない）。
 */

export const APPROVER_TYPES = Object.freeze(['DEPT_MANAGER', 'DEPT_MANAGER_OF', 'USER', 'ROLE']);
export const STEP_MODES = Object.freeze(['ANY', 'ALL']);
export const SELF_ACTIONS = Object.freeze(['SKIP', 'ALLOW', 'ESCALATE']);
export const ON_EMPTY_VALUES = Object.freeze(['SKIP', 'ERROR']);
/** 部門階層を辿る深さの上限（SPEC 4.2） */
export const MAX_DEPARTMENT_DEPTH = 20;

/* ------------------------------------------------------------------ */
/* 小さなヘルパ                                                        */
/* ------------------------------------------------------------------ */

/**
 * ID らしい値を number に正規化する（null / undefined / '' は null）。
 * @param {*} v
 * @returns {number|null}
 */
function toId(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** @param {*} a @returns {boolean} 配列でない・空配列なら true */
function isEmptyList(a) {
  return !Array.isArray(a) || a.length === 0;
}

/** @param {any[]} list @param {*} v */
function idIn(list, v) {
  const n = toId(v);
  return n !== null && list.some((x) => toId(x) === n);
}

/** @param {any[]} list @param {any[]} values */
function anyIdIn(list, values) {
  return (values || []).some((v) => idIn(list, v));
}

/**
 * ユーザー ID の集合を Set<number> に正規化する（Set / 配列 / null を受ける）。
 * @param {Iterable<*>|null|undefined} v
 * @returns {Set<number>}
 */
function toIdSet(v) {
  const out = new Set();
  if (!v) return out;
  for (const x of v) { const n = toId(x); if (n !== null) out.add(n); }
  return out;
}

/**
 * JSON 文字列またはオブジェクトをオブジェクトに揃える（不正な文字列は fallback）。
 * @param {*} v
 * @param {*} fallback
 */
function asObject(v, fallback) {
  if (v === null || v === undefined || v === '') return fallback;
  if (typeof v === 'string') { try { return JSON.parse(v); } catch { return fallback; } }
  return v;
}

/**
 * 日付（YYYY-MM-DD）が期間 [from, to] に含まれるか（null は無制限）。
 * @param {string} date
 * @param {string|null|undefined} from
 * @param {string|null|undefined} to
 * @returns {boolean}
 */
export function withinPeriod(date, from, to) {
  const d = String(date ?? '').slice(0, 10);
  if (from && d < String(from).slice(0, 10)) return false;
  if (to && d > String(to).slice(0, 10)) return false;
  return true;
}

/**
 * masters を検索しやすい索引に変換する（既に索引済みならそのまま返す）。
 * @param {object} masters
 * @returns {{deptById: Map<number, object>, userById: Map<number, object>, usersByRole: Map<string, number[]>}}
 */
export function indexMasters(masters) {
  if (masters && masters.__indexed) return masters;
  const deptById = new Map();
  for (const d of masters?.departments ?? []) { const id = toId(d.id); if (id !== null) deptById.set(id, d); }
  const userById = new Map();
  for (const u of masters?.users ?? []) { const id = toId(u.id); if (id !== null) userById.set(id, u); }
  const usersByRole = new Map();
  for (const ur of masters?.userRoles ?? masters?.user_roles ?? []) {
    const code = String(ur.role_code ?? '');
    const uid = toId(ur.user_id);
    if (!code || uid === null) continue;
    if (!usersByRole.has(code)) usersByRole.set(code, []);
    if (!usersByRole.get(code).includes(uid)) usersByRole.get(code).push(uid);
  }
  return { __indexed: true, deptById, userById, usersByRole };
}

/** @param {Map<number, object>} userById @param {number|null} id */
function isActiveUser(userById, id) {
  const u = id === null ? null : userById.get(id);
  return !!u && Number(u.is_active ?? 1) === 1;
}

/* ------------------------------------------------------------------ */
/* ルート正規化・条件判定・ルート選択（6.1 / 6.2）                      */
/* ------------------------------------------------------------------ */

/**
 * ステップ配列を既定値補完・seq 昇順で正規化する。
 * @param {*} steps 配列（または JSON 文字列）
 * @returns {object[]}
 */
export function normalizeSteps(steps) {
  const arr = asObject(steps, []);
  if (!Array.isArray(arr)) return [];
  return arr
    .map((s, i) => ({
      seq: Number(s.seq ?? i + 1),
      name: String(s.name ?? ''),
      approver_type: s.approver_type,
      approver_ref: s.approver_ref ?? null,
      mode: s.mode ?? 'ANY',
      min_amount: s.min_amount === undefined || s.min_amount === '' ? null : s.min_amount,
      self_action: s.self_action ?? 'SKIP',
      on_empty: s.on_empty ?? 'ERROR',
      skip_if_same_approver: Number(s.skip_if_same_approver ?? 0) === 1 || s.skip_if_same_approver === true ? 1 : 0,
    }))
    .sort((a, b) => a.seq - b.seq);
}

/**
 * ルート行（DB 行や API 入力）をエンジン用の形に正規化する。
 *   condition / condition_json（文字列可）→ condition（object|null）、steps / steps_json → steps（配列）
 * @param {object} r
 * @returns {object} { ...r, condition, steps }
 */
export function normalizeRoute(r) {
  if (!r) return null;
  const condition = asObject(r.condition ?? r.condition_json, null);
  const steps = normalizeSteps(r.steps ?? r.steps_json ?? []);
  return { ...r, id: toId(r.id), priority: r.priority === null || r.priority === undefined ? null : Number(r.priority), condition, steps };
}

/**
 * ルート条件に一致するか（6.1。省略キーは条件なし。複数キーは AND）。
 * @param {object|null} condition
 * @param {{total_amount:number, department_id:number|null, department_ancestor_ids?:number[], category_ids?:number[],
 *   payment_method_ids?:number[], applicant_id:number, applicant_role_codes?:string[]}} subject
 * @returns {boolean}
 */
export function matchCondition(condition, subject) {
  const c = asObject(condition, null) || {};
  const s = subject || {};
  const total = Number(s.total_amount ?? 0);
  if (c.min_amount !== null && c.min_amount !== undefined && !(total >= Number(c.min_amount))) return false;
  if (c.max_amount !== null && c.max_amount !== undefined && !(total < Number(c.max_amount))) return false;
  if (!isEmptyList(c.department_ids)) {
    const own = toId(s.department_id);
    const ancestors = Array.isArray(s.department_ancestor_ids) ? s.department_ancestor_ids : [];
    if (!(idIn(c.department_ids, own) || anyIdIn(c.department_ids, ancestors))) return false;
  }
  if (!isEmptyList(c.category_ids) && !anyIdIn(c.category_ids, s.category_ids)) return false;
  if (!isEmptyList(c.payment_method_ids) && !anyIdIn(c.payment_method_ids, s.payment_method_ids)) return false;
  if (!isEmptyList(c.applicant_role_codes)) {
    const roles = (s.applicant_role_codes || []).map(String);
    if (!c.applicant_role_codes.some((code) => roles.includes(String(code)))) return false;
  }
  if (!isEmptyList(c.applicant_user_ids) && !idIn(c.applicant_user_ids, s.applicant_id)) return false;
  return true;
}

/**
 * ルートの走査順（priority 昇順、同値は id 昇順。未設定は最後）。
 * @param {object} a
 * @param {object} b
 * @returns {number}
 */
export function compareRoutes(a, b) {
  const pa = a.priority === null || a.priority === undefined ? Number.POSITIVE_INFINITY : Number(a.priority);
  const pb = b.priority === null || b.priority === undefined ? Number.POSITIVE_INFINITY : Number(b.priority);
  if (pa !== pb) return pa - pb;
  const ia = a.id === null || a.id === undefined ? Number.POSITIVE_INFINITY : Number(a.id);
  const ib = b.id === null || b.id === undefined ? Number.POSITIVE_INFINITY : Number(b.id);
  return ia - ib;
}

/**
 * ルートを選択する（6.2）。
 *   - target 無し: is_active=1 のルートを priority 昇順（同値 id 昇順）に走査し最初に一致したもの。無ければ is_default=1。それも無ければ null
 *   - target 有り（6.5 のルートテスト）: target（未保存定義。id / priority を持てる）を評価対象とし、
 *       route = 条件一致なら target（不一致でも target が既定ルートで他に一致が無ければ default として採用）
 *       shadowed_by = target より先に走査される既存有効ルート（target と同 id は除外）のうち subject に一致するもの
 * @param {object[]} routes DB 行（condition_json / steps_json は文字列でも可）
 * @param {object} subject matchCondition の subject
 * @param {{target?: object|null}} [options]
 * @returns {{route: object|null, matched: boolean, by_default: boolean, shadowed_by: object[]}}
 */
export function selectRoute(routes, subject, options = {}) {
  const active = (routes || []).map(normalizeRoute).filter((r) => r && Number(r.is_active ?? 1) === 1).sort(compareRoutes);
  const target = options.target ? normalizeRoute(options.target) : null;
  if (target) {
    const others = active.filter((r) => target.id === null || r.id !== target.id);
    const matched = matchCondition(target.condition, subject);
    const shadowed_by = others.filter((r) => compareRoutes(r, target) < 0 && matchCondition(r.condition, subject));
    if (matched) return { route: target, matched: true, by_default: false, shadowed_by };
    if (Number(target.is_default ?? 0) === 1 && !others.some((r) => matchCondition(r.condition, subject))) {
      return { route: target, matched: false, by_default: true, shadowed_by };
    }
    return { route: null, matched: false, by_default: false, shadowed_by };
  }
  for (const r of active) {
    if (matchCondition(r.condition, subject)) return { route: r, matched: true, by_default: false, shadowed_by: [] };
  }
  const def = active.find((r) => Number(r.is_default ?? 0) === 1) ?? null;
  return { route: def, matched: false, by_default: !!def, shadowed_by: [] };
}

/* ------------------------------------------------------------------ */
/* 部門・候補者解決（6.1 / 6.3）                                        */
/* ------------------------------------------------------------------ */

/**
 * 部門の祖先 ID を近い順に返す（自部門は含まない。深さ上限 20。循環は打ち切り）。
 * @param {number|null} departmentId
 * @param {object[]|object} departmentsOrMasters departments 配列、または masters
 * @returns {number[]}
 */
export function departmentAncestors(departmentId, departmentsOrMasters) {
  const masters = Array.isArray(departmentsOrMasters) ? { departments: departmentsOrMasters } : departmentsOrMasters;
  const { deptById } = indexMasters(masters);
  const out = [];
  let id = toId(departmentId);
  const seen = new Set();
  for (let depth = 0; depth < MAX_DEPARTMENT_DEPTH && id !== null; depth++) {
    if (seen.has(id)) break;
    seen.add(id);
    const d = deptById.get(id);
    if (!d) break;
    const p = toId(d.parent_id);
    if (p === null) break;
    out.push(p);
    id = p;
  }
  return out;
}

/**
 * 部門長を解決する（6.1）。指定部門の manager_user_id が有効ユーザーかつ excludeUserId と異なればそれを返し、
 * そうでなければ parent_id を辿って同じ判定を繰り返す（深さ上限 20）。見つからなければ null。
 * @param {number|null} departmentId 開始部門
 * @param {number|null} excludeUserId 除外するユーザー（申請者など）
 * @param {object} masters
 * @returns {number|null} ユーザー ID
 */
export function resolveManager(departmentId, excludeUserId, masters) {
  const { deptById, userById } = indexMasters(masters);
  const exclude = toId(excludeUserId);
  let id = toId(departmentId);
  const seen = new Set();
  for (let depth = 0; depth < MAX_DEPARTMENT_DEPTH && id !== null; depth++) {
    if (seen.has(id)) return null;
    seen.add(id);
    const d = deptById.get(id);
    if (!d) return null;
    const m = toId(d.manager_user_id);
    if (m !== null && m !== exclude && isActiveUser(userById, m)) return m;
    id = toId(d.parent_id);
  }
  return null;
}

/**
 * 候補者（本来の候補）に委任先を加える（6.3 ③）。本人は残す。
 *   - 本来の候補（is_delegate=0）の行には、提出日時点で有効な委任先を delegate_user_id として持たせる
 *     （提出時スナップショット。承認時に users.delegate_user_id を再参照しないための値。委任先が既に候補でも設定する）
 *   - 委任先が候補に無ければ is_delegate=1 の行を追加する（既に候補なら追加しない。本人としての候補が優先）
 * @param {number[]} principalIds
 * @param {ReturnType<typeof indexMasters>} idx
 * @param {string} submitDate YYYY-MM-DD
 * @returns {Array<{user_id:number, is_delegate:0|1, delegate_of:number|null, delegate_user_id:number|null}>}
 */
function withDelegates(principalIds, idx, submitDate) {
  const out = principalIds.map((id) => ({ user_id: id, is_delegate: 0, delegate_of: null, delegate_user_id: null }));
  for (const pid of principalIds) {
    const u = idx.userById.get(pid);
    if (!u) continue;
    const did = toId(u.delegate_user_id);
    if (did === null || did === pid) continue;
    if (!withinPeriod(submitDate, u.delegate_from, u.delegate_to)) continue;
    if (!isActiveUser(idx.userById, did)) continue;
    const principalRow = out.find((c) => c.user_id === pid && c.is_delegate === 0);
    if (principalRow) principalRow.delegate_user_id = did;
    if (out.some((c) => c.user_id === did)) continue;   // 既に候補（本人としての候補が優先）
    out.push({ user_id: did, is_delegate: 1, delegate_of: pid, delegate_user_id: null });
  }
  return out;
}

/**
 * ステップの本来の候補者（委任前・is_active=1 のみ）を解決する（6.3 ②）。
 * @param {object} step
 * @param {number|null} reportDepartmentId
 * @param {ReturnType<typeof indexMasters>} idx
 * @returns {{principals:number[], startDepartmentId:number|null}}
 */
function resolvePrincipals(step, reportDepartmentId, idx) {
  switch (step.approver_type) {
    case 'DEPT_MANAGER': {
      const m = resolveManager(reportDepartmentId, null, idx);
      return { principals: m === null ? [] : [m], startDepartmentId: toId(reportDepartmentId) };
    }
    case 'DEPT_MANAGER_OF': {
      const start = toId(step.approver_ref);
      const m = resolveManager(start, null, idx);
      return { principals: m === null ? [] : [m], startDepartmentId: start };
    }
    case 'USER': {
      const uid = toId(step.approver_ref);
      return { principals: isActiveUser(idx.userById, uid) ? [uid] : [], startDepartmentId: null };
    }
    case 'ROLE': {
      const ids = (idx.usersByRole.get(String(step.approver_ref ?? '')) ?? []).filter((id) => isActiveUser(idx.userById, id));
      return { principals: [...ids].sort((a, b) => a - b), startDepartmentId: null };
    }
    default:
      return { principals: [], startDepartmentId: null };
  }
}

/**
 * ⑥ の判定: skip_if_same_approver=1 かつ 本来の候補者（委任先を除く）全員が approvedUserIds に含まれる。
 * @param {object} step ルート定義のステップ（skip_if_same_approver を見る）
 * @param {Array<{user_id:number, is_delegate?:number}>} candidates
 * @param {Iterable<number>} approvedUserIds 同 round の前ステップで承認した（acted_by）ユーザー ID
 * @returns {boolean}
 */
export function shouldSkipSameApprover(step, candidates, approvedUserIds) {
  if (!step || Number(step.skip_if_same_approver ?? 0) !== 1) return false;
  const approved = toIdSet(approvedUserIds);
  const principals = (candidates || []).filter((c) => Number(c.is_delegate ?? 0) === 0);
  if (principals.length === 0) return false;
  return principals.every((c) => approved.has(toId(c.user_id)));
}

/**
 * ステップを実体化する（6.3 ①〜⑦）。
 * @param {{
 *   route: object,                          // normalizeRoute 済みでなくてもよい（steps / steps_json）
 *   report: {total_amount:number, department_id:number|null},
 *   applicant: {id:number},
 *   masters: object,
 *   submitDate: string,                     // YYYY-MM-DD（委任期間の判定に使う）
 *   previousApprovedBy?: Iterable<number>,  // 同 round の前ステップで承認済みのユーザー（提出時は空）
 *   stopOnError?: boolean                   // 既定 true。false なら NO_APPROVER のステップを status:'ERROR' として記録し続行（ルートテスト用）
 * }} input
 * @returns {{tasks: Array<{seq:number, step_name:string, approver_type:string, approver_ref:*, mode:string,
 *   status:'PENDING'|'SKIPPED'|'ERROR', skip_reason:string|null, candidates:Array<{user_id:number, is_delegate:0|1, delegate_user_id:number|null}>}>,
 *   allSkipped: boolean, error: null|{code:'NO_APPROVER', message:string, step_name:string, seq:number}, errors: object[]}}
 */
export function buildTasks(input) {
  const { route, report, applicant, masters, submitDate, previousApprovedBy = null, stopOnError = true } = input;
  const idx = indexMasters(masters);
  const approved = toIdSet(previousApprovedBy);
  const applicantId = toId(applicant?.id);
  const total = Number(report?.total_amount ?? 0);
  const reportDept = toId(report?.department_id);
  const steps = normalizeSteps(route?.steps ?? route?.steps_json ?? []);
  const tasks = [];
  const errors = [];

  const stripInternal = (cands) => cands.map((c) => ({ user_id: c.user_id, is_delegate: c.is_delegate, delegate_user_id: c.delegate_user_id ?? null }));

  for (const step of steps) {
    const base = {
      seq: step.seq, step_name: step.name, approver_type: step.approver_type, approver_ref: step.approver_ref ?? null,
      mode: step.mode === 'ALL' ? 'ALL' : 'ANY', status: 'PENDING', skip_reason: null, candidates: [],
    };
    const skip = (reason) => tasks.push({ ...base, status: 'SKIPPED', skip_reason: reason });
    const fail = () => {
      const err = {
        code: 'NO_APPROVER',
        message: `承認者が設定されていません（ステップ: ${step.name}）。管理者に連絡してください`,
        step_name: step.name,
        seq: step.seq,
      };
      errors.push(err);
      tasks.push({ ...base, status: 'ERROR' });
    };

    // ① 金額基準
    if (step.min_amount !== null && step.min_amount !== undefined && total < Number(step.min_amount)) { skip('AMOUNT_BELOW'); continue; }

    // ② 候補解決（有効ユーザーのみ）
    const { principals, startDepartmentId } = resolvePrincipals(step, reportDept, idx);

    // ③ 委任
    let cands = withDelegates(principals, idx, submitDate);

    // ④ 候補 0 人
    if (cands.length === 0) {
      if (step.on_empty === 'SKIP') { skip('NO_CANDIDATE'); continue; }
      fail();
      if (stopOnError) break;
      continue;
    }

    // ⑤ 申請者本人が候補に含まれる場合
    if (applicantId !== null && cands.some((c) => c.user_id === applicantId)) {
      const selfAction = SELF_ACTIONS.includes(step.self_action) ? step.self_action : 'SKIP';
      const isPrincipal = principals.includes(applicantId);
      // 本人の行と本人由来の委任先行を除外し、本人を委任先とする候補行からは委任先の記録も外す（本人は自分の申請に権利が無い）
      const removeSelf = (list) => list
        .filter((c) => c.user_id !== applicantId && c.delegate_of !== applicantId)
        .map((c) => (c.delegate_user_id === applicantId ? { ...c, delegate_user_id: null } : c));
      if (selfAction === 'ALLOW') {
        // そのまま
      } else if (!isPrincipal) {
        // 他人の委任先としてだけ含まれる → その行だけ除外
        cands = removeSelf(cands);
      } else if (selfAction === 'ESCALATE' && (step.approver_type === 'DEPT_MANAGER' || step.approver_type === 'DEPT_MANAGER_OF')) {
        const startDept = startDepartmentId === null ? null : idx.deptById.get(startDepartmentId);
        const parentId = startDept ? toId(startDept.parent_id) : null;
        const escalated = parentId === null ? null : resolveManager(parentId, applicantId, idx);
        cands = escalated === null ? [] : removeSelf(withDelegates([escalated], idx, submitDate));
        if (cands.length === 0) {
          if (step.on_empty === 'SKIP') { skip('NO_CANDIDATE'); continue; }
          fail();
          if (stopOnError) break;
          continue;
        }
      } else {
        // SKIP（USER / ROLE の ESCALATE も同じ）
        cands = removeSelf(cands);
        if (cands.length === 0) { skip('SELF'); continue; }
      }
    }

    // ⑥ 前ステップと同一承認者
    if (shouldSkipSameApprover(step, cands, approved)) { skip('SAME_APPROVER'); continue; }

    // ⑦ 保存対象
    tasks.push({ ...base, candidates: stripInternal(cands) });
  }

  const allSkipped = errors.length === 0 && tasks.every((t) => t.status === 'SKIPPED');
  return { tasks, allSkipped, error: errors[0] ?? null, errors };
}

/**
 * ALL モードの完了条件（6.4）: 候補のうち判定時点で is_active=1 かつ is_delegate=0 の全員が行動済み（acted_at IS NOT NULL）。
 * 無効化済みの未行動者は完了を妨げない。該当者が 0 人なら true。
 * @param {Array<{user_id:number, is_delegate?:number, acted_at?:string|null, is_active?:number}>} candidates
 * @param {Map<number, object>|object[]|Object<string, object>|null} usersById ユーザー（is_active を見る）。省略時は candidates 自身の is_active
 * @returns {boolean}
 */
export function isAllModeComplete(candidates, usersById = null) {
  let lookup = null;
  if (usersById instanceof Map) lookup = usersById;
  else if (Array.isArray(usersById)) lookup = new Map(usersById.map((u) => [toId(u.id), u]));
  else if (usersById && typeof usersById === 'object') lookup = new Map(Object.entries(usersById).map(([k, u]) => [toId(k), u]));
  const isActive = (c) => {
    const id = toId(c.user_id);
    if (lookup) { const u = lookup.get(id); return !!u && Number(u.is_active ?? 1) === 1; }
    return Number(c.is_active ?? 1) === 1;
  };
  const targets = (candidates || []).filter((c) => Number(c.is_delegate ?? 0) === 0 && isActive(c));
  return targets.every((c) => c.acted_at !== null && c.acted_at !== undefined && c.acted_at !== '');
}
