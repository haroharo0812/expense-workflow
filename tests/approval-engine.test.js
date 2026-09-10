/**
 * tests/approval-engine.test.js — 承認エンジン（src/engines/approval.js）と validateRoute の単体テスト
 *   ルート選択の境界値 [min, max) / default / shadowed_by、resolveManager、
 *   buildTasks の ESCALATE / SKIP / ALLOW / on_empty / 委任期間 / skip_if_same_approver / 全スキップ、
 *   ALL 完了条件と無効化、validateRoute の検証表
 * DB・サーバは使わない（純関数のみ）。
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  buildTasks, departmentAncestors, isAllModeComplete, matchCondition, resolveManager, selectRoute, shouldSkipSameApprover, withinPeriod,
} from '../src/engines/approval.js';
import { validateRoute } from '../public/js/shared/validators.mjs';

/* ---------- フィクスチャ（SPEC 10.1 のデモ組織に合わせた ID） ---------- */
const U = { admin: 1, shacho: 2, senmu: 3, sato: 4, yamada: 5, tanaka: 6, ito: 7, takahashi: 8, suzuki: 9 };
const D = { EXEC: 1, SALES: 2, DEV: 3, ADM: 4 };

/** @returns {object} masters（毎回新しいオブジェクト） */
function makeMasters(overrides = {}) {
  const users = [
    { id: 1, name: '管理者', is_active: 1, department_id: D.ADM },
    { id: 2, name: '社長', is_active: 1, department_id: D.EXEC },
    { id: 3, name: '専務', is_active: 1, department_id: D.EXEC },
    { id: 4, name: '佐藤', is_active: 1, department_id: D.SALES },
    { id: 5, name: '山田', is_active: 1, department_id: D.SALES },
    { id: 6, name: '田中', is_active: 1, department_id: D.DEV },
    { id: 7, name: '伊藤', is_active: 1, department_id: D.DEV },
    { id: 8, name: '高橋', is_active: 1, department_id: D.ADM },
    { id: 9, name: '鈴木', is_active: 1, department_id: D.ADM },
  ].map((u) => ({ delegate_user_id: null, delegate_from: null, delegate_to: null, ...u }));
  const departments = [
    { id: 1, code: 'EXEC', parent_id: null, manager_user_id: U.shacho, is_active: 1 },
    { id: 2, code: 'SALES', parent_id: 1, manager_user_id: U.sato, is_active: 1 },
    { id: 3, code: 'DEV', parent_id: 1, manager_user_id: U.tanaka, is_active: 1 },
    { id: 4, code: 'ADM', parent_id: 1, manager_user_id: U.takahashi, is_active: 1 },
  ];
  const userRoles = [
    { user_id: 1, role_code: 'ADMIN' }, { user_id: 2, role_code: 'EXECUTIVE' }, { user_id: 3, role_code: 'EXECUTIVE' },
    { user_id: 8, role_code: 'ACCOUNTING' }, { user_id: 9, role_code: 'ACCOUNTING' },
  ];
  const m = { users, departments, userRoles };
  if (overrides.users) for (const o of overrides.users) Object.assign(m.users.find((u) => u.id === o.id), o);
  if (overrides.departments) for (const o of overrides.departments) Object.assign(m.departments.find((d) => d.id === o.id), o);
  return m;
}

const deptStep = (extra = {}) => ({ seq: 1, name: '部門長承認', approver_type: 'DEPT_MANAGER', mode: 'ANY', self_action: 'ESCALATE', on_empty: 'SKIP', skip_if_same_approver: 0, ...extra });
const accStep = (seq = 2, extra = {}) => ({ seq, name: '経理確認', approver_type: 'ROLE', approver_ref: 'ACCOUNTING', mode: 'ANY', self_action: 'SKIP', on_empty: 'ERROR', skip_if_same_approver: 1, ...extra });
const R_STD = { id: 4, code: 'R_STD', priority: 20, is_default: 1, is_active: 1, condition: {}, steps: [deptStep(), accStep(2)] };
const R_HIGH = { id: 1, code: 'R_HIGH', priority: 10, is_default: 0, is_active: 1, condition: { min_amount: 100000 },
  steps: [deptStep(), { seq: 2, name: '役員承認', approver_type: 'ROLE', approver_ref: 'EXECUTIVE', mode: 'ALL', self_action: 'SKIP', on_empty: 'ERROR', skip_if_same_approver: 1 }, accStep(3)] };
const R_DEV = { id: 2, code: 'R_DEV', priority: 12, is_default: 0, is_active: 1, condition: { department_ids: [D.DEV] },
  steps: [deptStep(), { seq: 2, name: '管理部長確認', approver_type: 'DEPT_MANAGER_OF', approver_ref: D.ADM, mode: 'ANY', self_action: 'SKIP', on_empty: 'ERROR', skip_if_same_approver: 1 }, accStep(3)] };
const R_ENT = { id: 3, code: 'R_ENT', priority: 15, is_default: 0, is_active: 1, condition: { category_ids: [3] },
  steps: [deptStep(), { seq: 2, name: '役員承認', approver_type: 'ROLE', approver_ref: 'EXECUTIVE', mode: 'ANY', self_action: 'SKIP', on_empty: 'ERROR', skip_if_same_approver: 1 }, accStep(3)] };
const ROUTES = [R_STD, R_HIGH, R_DEV, R_ENT];

const subject = (o = {}) => ({ total_amount: 15000, department_id: D.SALES, department_ancestor_ids: [D.EXEC], category_ids: [1], payment_method_ids: [1], applicant_id: U.yamada, applicant_role_codes: [], ...o });
const build = (route, applicantId, total, opts = {}) => buildTasks({
  route, report: { total_amount: total, department_id: opts.department_id ?? makeMasters().users.find((u) => u.id === applicantId).department_id },
  applicant: { id: applicantId }, masters: opts.masters ?? makeMasters(), submitDate: opts.submitDate ?? '2026-09-05',
  previousApprovedBy: opts.previousApprovedBy, stopOnError: opts.stopOnError,
});
const cands = (t) => t.candidates.map((c) => c.user_id);

describe('matchCondition（6.1）', () => {
  test('金額は半開区間 [min, max)', () => {
    assert.equal(matchCondition({ min_amount: 100000 }, subject({ total_amount: 99999 })), false);
    assert.equal(matchCondition({ min_amount: 100000 }, subject({ total_amount: 100000 })), true);
    assert.equal(matchCondition({ max_amount: 100000 }, subject({ total_amount: 100000 })), false);
    assert.equal(matchCondition({ max_amount: 100000 }, subject({ total_amount: 99999 })), true);
    assert.equal(matchCondition({ min_amount: 10000, max_amount: 20000 }, subject({ total_amount: 19999 })), true);
    assert.equal(matchCondition({ min_amount: 10000, max_amount: 20000 }, subject({ total_amount: 20000 })), false);
    assert.equal(matchCondition({ min_amount: null, max_amount: null }, subject({ total_amount: 0 })), true);
  });
  test('省略・null・空配列は条件なし。複数キーは AND', () => {
    assert.equal(matchCondition(null, subject()), true);
    assert.equal(matchCondition({}, subject()), true);
    assert.equal(matchCondition({ department_ids: [], category_ids: null }, subject()), true);
    assert.equal(matchCondition({ min_amount: 10000, category_ids: [9] }, subject()), false);
    assert.equal(matchCondition({ min_amount: 10000, category_ids: [1] }, subject()), true);
    assert.equal(matchCondition('{"min_amount": 20000}', subject()), false, 'JSON 文字列も受ける');
  });
  test('department_ids は申請部門またはその祖先に一致', () => {
    assert.equal(matchCondition({ department_ids: [D.SALES] }, subject()), true);
    assert.equal(matchCondition({ department_ids: [D.EXEC] }, subject()), true, '祖先（経営）に一致');
    assert.equal(matchCondition({ department_ids: [D.DEV] }, subject()), false);
    assert.equal(matchCondition({ department_ids: [D.SALES] }, subject({ department_id: null, department_ancestor_ids: [] })), false);
  });
  test('category / payment_method は 1 件でも含めば一致。ロール・申請者', () => {
    assert.equal(matchCondition({ category_ids: [3] }, subject({ category_ids: [1, 3] })), true);
    assert.equal(matchCondition({ payment_method_ids: [2] }, subject({ payment_method_ids: [1] })), false);
    assert.equal(matchCondition({ applicant_role_codes: ['EXECUTIVE'] }, subject({ applicant_role_codes: ['EXECUTIVE'] })), true);
    assert.equal(matchCondition({ applicant_role_codes: ['EXECUTIVE'] }, subject()), false);
    assert.equal(matchCondition({ applicant_user_ids: [U.yamada] }, subject()), true);
    assert.equal(matchCondition({ applicant_user_ids: [U.sato] }, subject()), false);
  });
});

describe('selectRoute（6.2）', () => {
  test('priority 昇順で最初に一致。一致なしは default', () => {
    assert.equal(selectRoute(ROUTES, subject({ total_amount: 150000, category_ids: [3] })).route.code, 'R_HIGH');
    assert.equal(selectRoute(ROUTES, subject({ total_amount: 99999, department_id: D.DEV })).route.code, 'R_DEV');
    assert.equal(selectRoute(ROUTES, subject({ category_ids: [3] })).route.code, 'R_ENT');
    // R_STD は条件なし（全キー null）なので通常の走査で一致する（default フォールバックではない）
    const std = selectRoute(ROUTES, subject());
    assert.equal(std.route.code, 'R_STD');
    assert.equal(std.by_default, false);
    assert.equal(std.matched, true);
    // 既定ルートに条件があり一致しない場合のみ default フォールバック
    const strictStd = { ...R_STD, condition: { min_amount: 999999 } };
    const fb = selectRoute([strictStd, R_HIGH, R_DEV, R_ENT], subject());
    assert.equal(fb.route.code, 'R_STD');
    assert.equal(fb.by_default, true);
    assert.equal(fb.matched, false);
  });
  test('同 priority は id 昇順。無効ルートは走査しない。default も無ければ null', () => {
    const a = { id: 10, code: 'A', priority: 5, is_active: 1, is_default: 0, condition: {}, steps: [] };
    const b = { id: 9, code: 'B', priority: 5, is_active: 1, is_default: 0, condition: {}, steps: [] };
    assert.equal(selectRoute([a, b], subject()).route.code, 'B');
    assert.equal(selectRoute([{ ...a, is_active: 0 }, b], subject()).route.code, 'B');
    assert.equal(selectRoute([{ ...a, is_active: 0 }], subject()).route, null);
    assert.equal(selectRoute([], subject()).route, null);
  });
  test('DB 行形式（condition_json / steps_json 文字列）も受ける', () => {
    const rows = ROUTES.map((r) => ({ ...r, condition: undefined, steps: undefined, condition_json: JSON.stringify(r.condition), steps_json: JSON.stringify(r.steps) }));
    const sel = selectRoute(rows, subject({ total_amount: 200000 }));
    assert.equal(sel.route.code, 'R_HIGH');
    assert.equal(sel.route.steps.length, 3);
    assert.equal(sel.route.condition.min_amount, 100000);
  });
  test('target（未保存定義）: shadowed_by はより先に走査される一致ルート', () => {
    const target = { id: null, code: 'NEW', priority: 30, is_active: 1, is_default: 0, condition: { min_amount: 0 }, steps: [accStep(1)] };
    const s1 = selectRoute(ROUTES, subject({ total_amount: 150000, department_id: D.DEV, department_ancestor_ids: [D.EXEC] }), { target });
    assert.equal(s1.route.code, 'NEW');
    assert.deepEqual(s1.shadowed_by.map((r) => r.code), ['R_HIGH', 'R_DEV', 'R_STD'], '条件なしの R_STD(20) も先に一致する');
    const s2 = selectRoute(ROUTES, subject({ total_amount: 150000 }), { target: { ...target, priority: 5 } });
    assert.deepEqual(s2.shadowed_by, []);
    const s2b = selectRoute(ROUTES, subject({ total_amount: 150000, department_id: D.DEV, department_ancestor_ids: [D.EXEC] }), { target: { ...target, priority: 13 } });
    assert.deepEqual(s2b.shadowed_by.map((r) => r.code), ['R_HIGH', 'R_DEV']);
    const s2c = selectRoute(ROUTES, subject({ total_amount: 150000 }), { target: { ...target, priority: 13 } });
    assert.deepEqual(s2c.shadowed_by.map((r) => r.code), ['R_HIGH'], '営業部の申請には R_DEV は一致しない');
    // 自分自身（同 id）は shadowed_by に含めない。条件不一致なら route=null
    const s3 = selectRoute(ROUTES, subject({ total_amount: 150000 }), { target: { ...R_HIGH, condition: { min_amount: 200000 } } });
    assert.equal(s3.route, null);
    assert.equal(s3.matched, false);
    assert.deepEqual(s3.shadowed_by, []);
    // target が既定ルートで他に一致が無ければ default として採用
    const s4 = selectRoute(ROUTES, subject(), { target: { ...R_STD, condition: { min_amount: 999999 } } });
    assert.equal(s4.route.code, 'R_STD');
    assert.equal(s4.by_default, true);
  });
});

describe('resolveManager / departmentAncestors（6.1）', () => {
  test('部門長が有効かつ除外対象でなければ返す。そうでなければ親へ', () => {
    const m = makeMasters();
    assert.equal(resolveManager(D.SALES, null, m), U.sato);
    assert.equal(resolveManager(D.SALES, U.sato, m), U.shacho);
    assert.equal(resolveManager(D.EXEC, U.shacho, m), null);
    assert.equal(resolveManager(null, null, m), null);
    assert.equal(resolveManager(99, null, m), null);
  });
  test('無効な部門長・部門長未設定は飛ばして親へ', () => {
    const m = makeMasters({ users: [{ id: U.sato, is_active: 0 }] });
    assert.equal(resolveManager(D.SALES, null, m), U.shacho);
    const m2 = makeMasters({ departments: [{ id: D.SALES, manager_user_id: null }] });
    assert.equal(resolveManager(D.SALES, null, m2), U.shacho);
  });
  test('循環・深さ上限 20 で打ち切る', () => {
    const m = makeMasters({ departments: [{ id: D.EXEC, parent_id: D.SALES, manager_user_id: null }, { id: D.SALES, manager_user_id: null }] });
    assert.equal(resolveManager(D.SALES, null, m), null);
    const chain = { users: [{ id: 1, name: 'x', is_active: 1 }], departments: [], userRoles: [] };
    for (let i = 1; i <= 30; i++) chain.departments.push({ id: i, parent_id: i < 30 ? i + 1 : null, manager_user_id: i === 30 ? 1 : null, is_active: 1 });
    assert.equal(resolveManager(1, null, chain), null, '深さ 30 先の部門長には届かない');
    assert.equal(resolveManager(12, null, chain), 1, '深さ 19 先なら届く');
    assert.equal(departmentAncestors(1, chain).length, 20);
  });
  test('departmentAncestors は近い順', () => {
    assert.deepEqual(departmentAncestors(D.SALES, makeMasters()), [D.EXEC]);
    assert.deepEqual(departmentAncestors(D.EXEC, makeMasters()), []);
  });
});

describe('buildTasks（6.3）', () => {
  test('標準: 部門長 → 経理（ロール保持者全員）', () => {
    const r = build(R_STD, U.yamada, 15000);
    assert.equal(r.error, null);
    assert.equal(r.allSkipped, false);
    assert.equal(r.tasks.length, 2);
    assert.equal(r.tasks[0].status, 'PENDING');
    assert.deepEqual(cands(r.tasks[0]), [U.sato]);
    assert.deepEqual(r.tasks[0].candidates[0], { user_id: U.sato, is_delegate: 0, delegate_user_id: null });
    assert.deepEqual(cands(r.tasks[1]), [U.takahashi, U.suzuki]);
    assert.equal(r.tasks[1].mode, 'ANY');
    assert.equal(r.tasks[1].approver_ref, 'ACCOUNTING');
  });
  test('① min_amount 未満は候補解決せず AMOUNT_BELOW', () => {
    const route = { ...R_STD, steps: [deptStep({ min_amount: 50000 }), accStep(2)] };
    const r = build(route, U.yamada, 49999);
    assert.equal(r.tasks[0].status, 'SKIPPED');
    assert.equal(r.tasks[0].skip_reason, 'AMOUNT_BELOW');
    assert.deepEqual(r.tasks[0].candidates, []);
    assert.equal(build(route, U.yamada, 50000).tasks[0].status, 'PENDING');
  });
  test('⑤ ESCALATE: 部門長本人の申請は上位部門長へ。最上位で見つからなければ on_empty', () => {
    const r = build(R_STD, U.sato, 15000);
    assert.deepEqual(cands(r.tasks[0]), [U.shacho]);
    const top = build(R_STD, U.shacho, 15000);
    assert.equal(top.tasks[0].status, 'SKIPPED');
    assert.equal(top.tasks[0].skip_reason, 'NO_CANDIDATE');
    const err = build({ ...R_STD, steps: [deptStep({ on_empty: 'ERROR' })] }, U.shacho, 15000);
    assert.equal(err.error.code, 'NO_APPROVER');
    assert.match(err.error.message, /部門長承認/);
  });
  test('⑤ ESCALATE の DEPT_MANAGER_OF は指定部門の親から辿る（SKIP なら SELF スキップ）', () => {
    const skip = build(R_DEV, U.takahashi, 10000, { department_id: D.ADM });
    assert.equal(skip.tasks[1].status, 'SKIPPED', 'R_DEV の管理部長確認は self_action=SKIP');
    assert.equal(skip.tasks[1].skip_reason, 'SELF');
    const esc = { ...R_DEV, steps: R_DEV.steps.map((s) => (s.seq === 2 ? { ...s, self_action: 'ESCALATE' } : s)) };
    const r = build(esc, U.takahashi, 10000, { department_id: D.ADM });
    assert.deepEqual(cands(r.tasks[1]), [U.shacho], '管理部長本人 → 経営の部門長');
  });
  test('⑤ SKIP: 本人を除外し、空なら SELF。ALLOW は本人を残す。USER/ROLE の ESCALATE は SKIP と同じ', () => {
    const r = build(R_STD, U.suzuki, 4400);
    assert.deepEqual(cands(r.tasks[0]), [U.takahashi]);
    assert.deepEqual(cands(r.tasks[1]), [U.takahashi], '経理確認から本人（鈴木）を除外');
    const userStep = { seq: 1, name: '本人確認', approver_type: 'USER', approver_ref: U.yamada, mode: 'ANY', self_action: 'SKIP', on_empty: 'ERROR', skip_if_same_approver: 0 };
    const self = build({ ...R_STD, steps: [userStep] }, U.yamada, 1000);
    assert.equal(self.tasks[0].status, 'SKIPPED');
    assert.equal(self.tasks[0].skip_reason, 'SELF');
    const esc = build({ ...R_STD, steps: [{ ...userStep, self_action: 'ESCALATE' }] }, U.yamada, 1000);
    assert.equal(esc.tasks[0].skip_reason, 'SELF');
    const allow = build({ ...R_STD, steps: [{ ...userStep, self_action: 'ALLOW' }] }, U.yamada, 1000);
    assert.deepEqual(cands(allow.tasks[0]), [U.yamada]);
  });
  test('④ on_empty: 候補 0 人は SKIP なら NO_CANDIDATE、ERROR なら NO_APPROVER（提出全体が失敗）', () => {
    const noRole = (on_empty) => ({ ...R_STD, steps: [{ seq: 1, name: '監査確認', approver_type: 'ROLE', approver_ref: 'AUDITOR', mode: 'ANY', self_action: 'SKIP', on_empty, skip_if_same_approver: 0 }, accStep(2)] });
    const s = build(noRole('SKIP'), U.yamada, 1000);
    assert.equal(s.tasks[0].status, 'SKIPPED');
    assert.equal(s.tasks[0].skip_reason, 'NO_CANDIDATE');
    assert.equal(s.tasks[1].status, 'PENDING');
    const e = build(noRole('ERROR'), U.yamada, 1000);
    assert.equal(e.error.code, 'NO_APPROVER');
    assert.equal(e.error.step_name, '監査確認');
    assert.equal(e.tasks.length, 1, 'stopOnError=true では以降を評価しない');
    const cont = build(noRole('ERROR'), U.yamada, 1000, { stopOnError: false });
    assert.equal(cont.tasks.length, 2);
    assert.equal(cont.tasks[0].status, 'ERROR');
    assert.equal(cont.errors.length, 1);
    assert.equal(cont.allSkipped, false);
  });
  test('② 無効ユーザーは候補にならない（USER / ROLE / 部門長）', () => {
    const m = makeMasters({ users: [{ id: U.suzuki, is_active: 0 }, { id: U.sato, is_active: 0 }] });
    const r = build(R_STD, U.yamada, 1000, { masters: m });
    assert.deepEqual(cands(r.tasks[0]), [U.shacho], '無効な部門長は飛ばして上位へ');
    assert.deepEqual(cands(r.tasks[1]), [U.takahashi]);
  });
  test('③ 委任: 期間内なら代理人を is_delegate=1 で追加し本人は残す。期間外・無効・本人と同一は追加しない', () => {
    const within = makeMasters({ users: [{ id: U.sato, delegate_user_id: U.tanaka, delegate_from: '2026-09-01', delegate_to: '2026-09-10' }] });
    const r = build(R_STD, U.yamada, 1000, { masters: within, submitDate: '2026-09-05' });
    // 本来の候補者の行に委任先スナップショット（delegate_user_id）を持つ。委任先行は is_delegate=1
    assert.deepEqual(r.tasks[0].candidates, [{ user_id: U.sato, is_delegate: 0, delegate_user_id: U.tanaka }, { user_id: U.tanaka, is_delegate: 1, delegate_user_id: null }]);
    assert.deepEqual(build(R_STD, U.yamada, 1000, { masters: within, submitDate: '2026-09-11' }).tasks[0].candidates, [{ user_id: U.sato, is_delegate: 0, delegate_user_id: null }], '期間外はスナップショットも持たない');
    assert.deepEqual(cands(build(R_STD, U.yamada, 1000, { masters: within, submitDate: '2026-09-11' }).tasks[0]), [U.sato], '期間外');
    assert.deepEqual(cands(build(R_STD, U.yamada, 1000, { masters: within, submitDate: '2026-08-31' }).tasks[0]), [U.sato], '期間前');
    assert.deepEqual(cands(build(R_STD, U.yamada, 1000, { masters: within, submitDate: '2026-09-10' }).tasks[0]), [U.sato, U.tanaka], '終了日は含む');
    const open = makeMasters({ users: [{ id: U.sato, delegate_user_id: U.tanaka, delegate_from: null, delegate_to: null }] });
    assert.deepEqual(cands(build(R_STD, U.yamada, 1000, { masters: open }).tasks[0]), [U.sato, U.tanaka], '期間 null は無制限');
    const inactive = makeMasters({ users: [{ id: U.sato, delegate_user_id: U.tanaka }, { id: U.tanaka, is_active: 0 }] });
    assert.deepEqual(cands(build(R_STD, U.yamada, 1000, { masters: inactive }).tasks[0]), [U.sato]);
    // 既に本人として候補の人は委任先として重複追加しない（委任元の行には委任先スナップショットを残す = 委任先が本人として承認すれば委任元の行も埋まる）
    const dup = makeMasters({ users: [{ id: U.takahashi, delegate_user_id: U.suzuki }] });
    assert.deepEqual(build(R_STD, U.yamada, 1000, { masters: dup }).tasks[1].candidates,
      [{ user_id: U.takahashi, is_delegate: 0, delegate_user_id: U.suzuki }, { user_id: U.suzuki, is_delegate: 0, delegate_user_id: null }]);
  });
  test('③⑤ 申請者に由来する委任先は本人と共に除外。他人の委任先としてだけ含まれる申請者はその行だけ除外', () => {
    const m = makeMasters({ users: [{ id: U.takahashi, delegate_user_id: U.suzuki }] });
    const userStep = { seq: 1, name: '高橋確認', approver_type: 'USER', approver_ref: U.takahashi, mode: 'ANY', self_action: 'SKIP', on_empty: 'ERROR', skip_if_same_approver: 0 };
    const r = build({ ...R_STD, steps: [userStep] }, U.takahashi, 1000, { masters: m });
    assert.equal(r.tasks[0].status, 'SKIPPED');
    assert.equal(r.tasks[0].skip_reason, 'SELF', '本人の委任先（鈴木）だけを残さない');
    const m2 = makeMasters({ users: [{ id: U.sato, delegate_user_id: U.yamada }] });
    const r2 = build(R_STD, U.yamada, 1000, { masters: m2 });
    assert.deepEqual(cands(r2.tasks[0]), [U.sato], '山田は委任先としてのみ含まれる → 佐藤は残り ESCALATE しない');
    assert.equal(r2.tasks[0].candidates[0].delegate_user_id, null, '申請者本人を委任先とするスナップショットは残さない');
    // ESCALATE 後の上位部門長の委任先が申請者なら除外
    const m3 = makeMasters({ users: [{ id: U.shacho, delegate_user_id: U.sato }] });
    const r3 = build(R_STD, U.sato, 1000, { masters: m3 });
    assert.deepEqual(cands(r3.tasks[0]), [U.shacho]);
    assert.equal(r3.tasks[0].candidates[0].delegate_user_id, null);
  });
  test('⑥ skip_if_same_approver: 本来の候補者全員が前ステップで承認済みなら SAME_APPROVER', () => {
    const r = build(R_STD, U.suzuki, 4400, { previousApprovedBy: [U.takahashi] });
    assert.equal(r.tasks[1].status, 'SKIPPED');
    assert.equal(r.tasks[1].skip_reason, 'SAME_APPROVER');
    const r2 = build(R_STD, U.yamada, 1000, { previousApprovedBy: [U.takahashi] });
    assert.equal(r2.tasks[1].status, 'PENDING', '鈴木が未承認なら残る');
    const r3 = build({ ...R_STD, steps: [deptStep(), accStep(2, { skip_if_same_approver: 0 })] }, U.suzuki, 4400, { previousApprovedBy: [U.takahashi] });
    assert.equal(r3.tasks[1].status, 'PENDING', 'フラグ 0 ならスキップしない');
    // 委任先は「全員」に含めない
    const m = makeMasters({ users: [{ id: U.takahashi, delegate_user_id: U.tanaka }] });
    const r4 = build(R_STD, U.suzuki, 4400, { masters: m, previousApprovedBy: [U.takahashi] });
    assert.equal(r4.tasks[1].skip_reason, 'SAME_APPROVER');
    assert.equal(shouldSkipSameApprover({ skip_if_same_approver: 1 }, [{ user_id: 8 }, { user_id: 6, is_delegate: 1 }], new Set([8])), true);
    assert.equal(shouldSkipSameApprover({ skip_if_same_approver: 1 }, [], [8]), false);
  });
  test('全ステップ SKIPPED なら allSkipped', () => {
    const route = { ...R_STD, steps: [deptStep({ min_amount: 100000 }), accStep(2, { min_amount: 100000 })] };
    const r = build(route, U.yamada, 1000);
    assert.equal(r.allSkipped, true);
    assert.deepEqual(r.tasks.map((t) => t.skip_reason), ['AMOUNT_BELOW', 'AMOUNT_BELOW']);
  });
  test('R_HIGH: 部門長 → 役員 ALL → 経理（10.4 ⑤ の期待）', () => {
    const r = build(R_HIGH, U.ito, 150000);
    assert.deepEqual(r.tasks.map(cands), [[U.tanaka], [U.shacho, U.senmu], [U.takahashi, U.suzuki]]);
    assert.equal(r.tasks[1].mode, 'ALL');
  });
  test('ルートは steps_json 文字列の DB 行でもよい', () => {
    const r = build({ ...R_STD, steps: undefined, steps_json: JSON.stringify(R_STD.steps) }, U.yamada, 1000);
    assert.equal(r.tasks.length, 2);
  });
});

describe('isAllModeComplete（6.4）', () => {
  test('有効かつ委任先でない全員の行動で完了。無効化済み未行動者は妨げない', () => {
    const users = [{ id: 2, is_active: 1 }, { id: 3, is_active: 1 }, { id: 6, is_active: 1 }];
    const c = [{ user_id: 2, is_delegate: 0, acted_at: '2026-09-05T10:00:00+09:00' }, { user_id: 3, is_delegate: 0, acted_at: null }];
    assert.equal(isAllModeComplete(c, users), false);
    assert.equal(isAllModeComplete(c, [{ id: 2, is_active: 1 }, { id: 3, is_active: 0 }]), true, '専務が無効化されたら完了');
    assert.equal(isAllModeComplete([...c, { user_id: 6, is_delegate: 1, acted_at: null }], users), false);
    assert.equal(isAllModeComplete([{ user_id: 2, is_delegate: 0, acted_at: 'x' }, { user_id: 6, is_delegate: 1, acted_at: null }], users), true, '委任先の未行動は無視');
    assert.equal(isAllModeComplete([{ user_id: 2, is_delegate: 0, acted_at: 'x', is_active: 1 }, { user_id: 3, is_delegate: 0, acted_at: null, is_active: 0 }]), true, 'users 省略時は行の is_active');
    assert.equal(isAllModeComplete([], users), true);
  });
});

describe('withinPeriod', () => {
  test('両端を含む。null は無制限', () => {
    assert.equal(withinPeriod('2026-09-05', '2026-09-05', '2026-09-05'), true);
    assert.equal(withinPeriod('2026-09-06', null, '2026-09-05'), false);
    assert.equal(withinPeriod('2026-09-04', '2026-09-05', null), false);
    assert.equal(withinPeriod('2026-09-05', null, null), true);
  });
});

describe('validateRoute（6.1 の検証表）', () => {
  const masters = {
    users: [{ id: 4, name: '佐藤', is_active: 1 }, { id: 5, name: '山田' }],
    departments: [{ id: 1, code: 'EXEC', name: '経営', parent_id: null, manager_user_id: 2 }, { id: 5, code: 'X', name: '新設', parent_id: 1, manager_user_id: null }],
    roles: [{ code: 'ADMIN' }, { code: 'ACCOUNTING' }],
    categories: [{ id: 1 }, { id: 3 }],
    payment_methods: [{ id: 1 }],
    approval_routes: [{ id: 1, code: 'R_HIGH', priority: 10, is_active: 1 }],
  };
  const good = () => ({
    code: 'R_TEST', name: 'テスト', priority: 30,
    condition_json: { min_amount: 1000, max_amount: 5000, department_ids: [1], category_ids: [1, 3], applicant_role_codes: ['ACCOUNTING'], applicant_user_ids: [4] },
    steps_json: [
      { seq: 1, name: '部門長承認', approver_type: 'DEPT_MANAGER' },
      { seq: 2, name: '佐藤確認', approver_type: 'USER', approver_ref: 4, mode: 'ANY', self_action: 'ALLOW', on_empty: 'SKIP', skip_if_same_approver: 1 },
      { seq: 3, name: '経理', approver_type: 'ROLE', approver_ref: 'ACCOUNTING' },
      { seq: 4, name: '経営', approver_type: 'DEPT_MANAGER_OF', approver_ref: 1 },
    ],
  });
  test('正常: ok=true、既定値を補完した normalized を返す', () => {
    const v = validateRoute(good(), masters);
    assert.deepEqual(v.errors, []);
    assert.equal(v.ok, true);
    assert.deepEqual(v.normalized.steps[0], { seq: 1, name: '部門長承認', approver_type: 'DEPT_MANAGER', approver_ref: null, mode: 'ANY', min_amount: null, self_action: 'SKIP', on_empty: 'ERROR', skip_if_same_approver: 0 });
    assert.equal(v.normalized.steps[1].skip_if_same_approver, 1);
    assert.deepEqual(Object.keys(v.normalized.condition).sort(), ['applicant_role_codes', 'applicant_user_ids', 'category_ids', 'department_ids', 'max_amount', 'min_amount', 'payment_method_ids']);
    assert.equal(v.normalized.condition.payment_method_ids, null);
  });
  test('JSON 文字列の condition_json / steps_json も受け、構文エラーは path 付きで返す', () => {
    const g = good();
    g.condition_json = JSON.stringify(g.condition_json);
    g.steps_json = JSON.stringify(g.steps_json);
    assert.equal(validateRoute(g, masters).ok, true);
    const bad = validateRoute({ ...good(), steps_json: '[{' }, masters);
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some((e) => e.path === 'steps_json' && /構文/.test(e.message)));
  });
  test('steps: 1 件以上・seq 連番・name 非空・列挙・参照先の存在', () => {
    const paths = (route) => validateRoute(route, masters).errors.map((e) => e.path);
    assert.deepEqual(paths({ ...good(), steps_json: [] }), ['steps_json']);
    assert.ok(paths({ ...good(), steps_json: [{ seq: 2, name: 'a', approver_type: 'DEPT_MANAGER' }] }).includes('steps_json[0].seq'));
    assert.ok(paths({ ...good(), steps_json: [{ seq: 1, name: ' ', approver_type: 'DEPT_MANAGER' }] }).includes('steps_json[0].name'));
    assert.ok(paths({ ...good(), steps_json: [{ seq: 1, name: 'a', approver_type: 'BOSS' }] }).includes('steps_json[0].approver_type'));
    assert.ok(paths({ ...good(), steps_json: [{ seq: 1, name: 'a', approver_type: 'USER', approver_ref: 99 }] }).includes('steps_json[0].approver_ref'));
    assert.ok(paths({ ...good(), steps_json: [{ seq: 1, name: 'a', approver_type: 'ROLE', approver_ref: 'NOPE' }] }).includes('steps_json[0].approver_ref'));
    assert.ok(paths({ ...good(), steps_json: [{ seq: 1, name: 'a', approver_type: 'DEPT_MANAGER_OF', approver_ref: 42 }] }).includes('steps_json[0].approver_ref'));
    assert.ok(paths({ ...good(), steps_json: [{ seq: 1, name: 'a', approver_type: 'DEPT_MANAGER', mode: 'SOME' }] }).includes('steps_json[0].mode'));
    assert.ok(paths({ ...good(), steps_json: [{ seq: 1, name: 'a', approver_type: 'DEPT_MANAGER', self_action: 'X' }] }).includes('steps_json[0].self_action'));
    assert.ok(paths({ ...good(), steps_json: [{ seq: 1, name: 'a', approver_type: 'DEPT_MANAGER', on_empty: 'X' }] }).includes('steps_json[0].on_empty'));
    assert.ok(paths({ ...good(), steps_json: [{ seq: 1, name: 'a', approver_type: 'DEPT_MANAGER', min_amount: -1 }] }).includes('steps_json[0].min_amount'));
    assert.ok(paths({ ...good(), steps_json: [{ seq: 1, name: 'a', approver_type: 'DEPT_MANAGER', skip_if_same_approver: 2 }] }).includes('steps_json[0].skip_if_same_approver'));
  });
  test('condition: min ≤ max、ID 群のマスタ存在。ヘッダ: code / name / priority', () => {
    const paths = (route) => validateRoute(route, masters).errors.map((e) => e.path);
    assert.ok(paths({ ...good(), condition_json: { min_amount: 5000, max_amount: 1000 } }).includes('condition_json.max_amount'));
    assert.ok(paths({ ...good(), condition_json: { department_ids: [9] } }).includes('condition_json.department_ids[0]'));
    assert.ok(paths({ ...good(), condition_json: { category_ids: [2] } }).includes('condition_json.category_ids[0]'));
    assert.ok(paths({ ...good(), condition_json: { applicant_role_codes: ['X'] } }).includes('condition_json.applicant_role_codes[0]'));
    assert.ok(paths({ ...good(), condition_json: { applicant_user_ids: [99] } }).includes('condition_json.applicant_user_ids[0]'));
    assert.ok(paths({ ...good(), condition_json: { min_amount: 'abc' } }).includes('condition_json.min_amount'));
    assert.deepEqual(paths({ ...good(), condition_json: null }), []);
    assert.ok(paths({ ...good(), code: '' }).includes('code'));
    assert.ok(paths({ ...good(), name: '' }).includes('name'));
    assert.ok(paths({ ...good(), priority: 'x' }).includes('priority'));
  });
  test('警告: priority 重複、部門長未設定の DEPT_MANAGER_OF、未知キー。masters 省略時は存在確認しない', () => {
    const v = validateRoute({ ...good(), priority: 10 }, masters);
    assert.ok(v.ok);
    assert.ok(v.warnings.some((w) => w.path === 'priority' && /重複/.test(w.message)));
    const v2 = validateRoute({ ...good(), steps_json: [{ seq: 1, name: 'a', approver_type: 'DEPT_MANAGER_OF', approver_ref: 5 }], condition_json: { foo: 1 } }, masters);
    assert.ok(v2.ok);
    assert.ok(v2.warnings.some((w) => w.path === 'steps_json[0].approver_ref'));
    assert.ok(v2.warnings.some((w) => w.path === 'condition_json.foo'));
    assert.equal(validateRoute({ ...good(), steps_json: [{ seq: 1, name: 'a', approver_type: 'USER', approver_ref: 12345 }] }, null).ok, true);
  });
  test('64 KB 超は code:TOO_LARGE', () => {
    const steps = [];
    for (let i = 1; i <= 700; i++) steps.push({ seq: i, name: 'ステップ'.repeat(10) + i, approver_type: 'DEPT_MANAGER' });
    const v = validateRoute({ ...good(), steps_json: steps }, masters);
    assert.ok(v.errors.some((e) => e.code === 'TOO_LARGE' && e.path === 'steps_json'));
  });
});
