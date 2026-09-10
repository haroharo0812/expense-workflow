/**
 * src/services/reports.js — 申請（expense_reports）の業務ロジック
 *
 * 役割（SPEC 5 章・6.2・6.3・6.5・8 章）:
 *   create / update / remove / get（detail）/ list / submit / withdraw / cancel / copy / previewRoute
 *   明細検証（4.3: 金額範囲・税額の自動計算と手入力・TAX_CODE_OUT_OF_PERIOD・マスタ有効性・負担部門既定）
 *   version による楽観ロック、approval_history と audit_logs の記録
 *
 * 規約: 関数は (ctx, ...) を取る同期関数。ctx = { db, tx, user, ip, now }。書込みは ctx.tx() 内。
 *       他サービス（approvals.js）とダッシュボードが再利用するヘルパも export する
 *       （loadEngineMasters / loadRoutes / loadSettings / insertHistory / buildSubject / detail / stateChangedError / countMineByStatus）。
 */

import { hasAnyRole } from '../auth.js';
import {
  HttpError, audit, calcTax, fiscalYear, formatReportNo, inRange, isDateStr, isNonEmptyString,
  nextSequence, notFound, paginate, parseBool, parseJson, toInt, validationError,
} from '../util.js';
import { buildTasks, departmentAncestors, selectRoute } from '../engines/approval.js';

/** 申請状態の表示名（メッセージ用。SPEC 5 章） */
export const REPORT_STATUS_LABELS = Object.freeze({
  DRAFT: '下書き', PENDING: '承認中', RETURNED: '差戻し', WITHDRAWN: '取下げ', REJECTED: '却下',
  CANCELLED: '取消', APPROVED: '承認済', JOURNALIZED: '仕訳済', PAID: '支払済',
});
export const REPORT_STATUSES = Object.freeze(Object.keys(REPORT_STATUS_LABELS));
/** 承認履歴 action の表示名（STATE_CHANGED メッセージ用） */
const HISTORY_ACTION_LABELS = Object.freeze({
  SUBMIT: '提出', RESUBMIT: '再提出', APPROVE: '承認', REJECT: '却下', RETURN: '差戻し', WITHDRAW: '取下げ', CANCEL: '取消',
  SKIP: 'スキップ', AUTO_APPROVE: '自動承認', COPY_FROM: '複製', JOURNALIZE: '仕訳確定', PAY: '支払仕訳確定', AUTO_PAID: '支払不要',
  CANCEL_JOURNAL: '仕訳確定取消', REVERSE_JOURNAL: '反対仕訳',
});
/** 申請者が編集・提出できる状態 */
const EDITABLE_STATUSES = Object.freeze(['DRAFT', 'RETURNED', 'WITHDRAWN']);
const MAX_TITLE_LEN = 100;
const MAX_PURPOSE_LEN = 1000;
const MAX_TEXT_LEN = 200;
const MAX_DESC_LEN = 500;
const MAX_LINES = 200;
/** 提出・取下げ・取消・承認操作のコメント上限（approvals.js と共有。SPEC 8.1） */
export const MAX_COMMENT_LEN = 1000;

/* ------------------------------------------------------------------ */
/* 共有ヘルパ（approvals.js / dashboard からも使う）                      */
/* ------------------------------------------------------------------ */

/**
 * 承認エンジン用のマスタを DB から読む（無効ユーザーも含む。エンジン側で is_active を見る）。
 * @param {object} db
 * @returns {{users: object[], departments: object[], userRoles: object[]}}
 */
export function loadEngineMasters(db) {
  return {
    users: db.all('SELECT id, login_id, name, is_active, department_id, delegate_user_id, delegate_from, delegate_to FROM users ORDER BY id'),
    departments: db.all('SELECT id, code, name, parent_id, manager_user_id, is_active FROM departments ORDER BY id'),
    userRoles: db.all('SELECT user_id, role_code FROM user_roles ORDER BY user_id, role_code'),
  };
}

/**
 * 承認ルートを全件読む（エンジンが is_active / priority / id で選択する）。
 * @param {object} db
 * @returns {object[]}
 */
export function loadRoutes(db) {
  return db.all('SELECT id, code, name, priority, is_default, is_active, condition_json, steps_json, description, updated_at FROM approval_routes ORDER BY priority, id');
}

/**
 * app_settings を読む（数値は変換済み）。
 * @param {object} db
 * @returns {{tax_rounding: string, fiscal_year_start_month: number, small_amount_special: number, company_name: string}}
 */
export function loadSettings(db) {
  const raw = Object.fromEntries(db.all('SELECT key, value FROM app_settings').map((r) => [r.key, r.value]));
  return {
    company_name: raw.company_name ?? '',
    tax_rounding: raw.tax_rounding === 'ROUND' ? 'ROUND' : 'FLOOR',
    fiscal_year_start_month: Number(raw.fiscal_year_start_month ?? 4) || 4,
    small_amount_special: Number(raw.small_amount_special ?? 0),
  };
}

/**
 * approval_history に 1 行追加する。
 * @param {object} db
 * @param {{report_id:number, round:number, seq?:number|null, action:string, actor_id?:number|null, on_behalf?:number,
 *   on_behalf_of_user_id?:number|null, comment?:string|null, detail?:*, created_at:string}} h
 * @returns {number} 追加した行の id
 */
export function insertHistory(db, h) {
  const r = db.run(
    `INSERT INTO approval_history(report_id, round, seq, action, actor_id, on_behalf, on_behalf_of_user_id, comment, detail_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    h.report_id, h.round, h.seq ?? null, h.action, h.actor_id ?? null, h.on_behalf ? 1 : 0, h.on_behalf_of_user_id ?? null,
    h.comment === undefined || h.comment === '' ? null : h.comment,
    h.detail === undefined || h.detail === null ? null : JSON.stringify(h.detail), h.created_at,
  );
  return Number(r.lastInsertRowid);
}

/**
 * 申請行を取得する（無ければ 404）。
 * @param {object} db
 * @param {number} id
 * @returns {object}
 */
export function getReportRow(db, id) {
  const r = db.get('SELECT * FROM expense_reports WHERE id = ?', id);
  if (!r) throw notFound('申請が見つかりません');
  return r;
}

/**
 * 409 STATE_CHANGED を生成する（message に現在状態と最終操作者を含める）。
 * @param {object} db
 * @param {number} reportId
 * @param {string} [prefix]
 * @returns {HttpError}
 */
export function stateChangedError(db, reportId, prefix = '申請の状態が変わっています') {
  const r = db.get('SELECT status FROM expense_reports WHERE id = ?', reportId);
  const last = db.get(
    `SELECT h.action, h.created_at, u.name AS actor_name FROM approval_history h LEFT JOIN users u ON u.id = h.actor_id
      WHERE h.report_id = ? ORDER BY h.id DESC LIMIT 1`, reportId);
  const statusLabel = r ? (REPORT_STATUS_LABELS[r.status] ?? r.status) : '不明';
  const lastText = last ? `、最終操作: ${last.actor_name ?? 'システム'} ${HISTORY_ACTION_LABELS[last.action] ?? last.action} ${last.created_at}` : '';
  return new HttpError(409, 'STATE_CHANGED', `${prefix}（現在: ${statusLabel}${lastText}）。再読込してください`,
    { status: r?.status ?? null, last_action: last?.action ?? null, last_actor_name: last?.actor_name ?? null, last_at: last?.created_at ?? null });
}

/**
 * 本人でなければ 403（監査 ACCESS_DENIED は tx 外で記録するため呼出側の tx 前に使う）。
 * @param {object} ctx
 * @param {object} r 申請行
 */
function assertApplicant(ctx, r) {
  if (Number(r.applicant_id) !== Number(ctx.user.id)) {
    safeAudit(ctx, 'ACCESS_DENIED', 'expense_reports', r.id, { reason: 'NOT_APPLICANT' });
    throw new HttpError(403, 'FORBIDDEN', '申請者本人のみ操作できます');
  }
}

/**
 * tx 外での監査記録（失敗しても処理を止めない）。
 * @param {object} ctx
 */
function safeAudit(ctx, action, targetType, targetId, detail) {
  try { audit(ctx, action, targetType, targetId, detail); } catch (e) { console.error('監査記録に失敗:', e); }
}

/**
 * 任意コメント（submit / withdraw / cancel の body.comment）を読む。
 * undefined / null / '' は null。文字列以外・MAX_COMMENT_LEN 超は 422。
 * @param {object} body
 * @returns {string|null}
 */
export function readComment(body) {
  const v = body?.comment;
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || v.length > MAX_COMMENT_LEN) {
    throw validationError([{ field: 'comment', message: `コメントは ${MAX_COMMENT_LEN} 文字以内の文字列で指定してください` }]);
  }
  return v.trim() || null;
}

/**
 * version の検査（必須・整数・一致）。不一致は 409 STALE_VERSION。
 * @param {object} r 申請行
 * @param {*} version 入力
 */
function assertVersion(r, version) {
  const v = toInt(version);
  if (v === null) throw validationError([{ field: 'version', message: 'version は必須です' }]);
  if (Number(r.version) !== v) {
    throw new HttpError(409, 'STALE_VERSION', '他の操作で更新されています。再読込してください', { current_version: Number(r.version) });
  }
}

/**
 * ルート選択の subject を組み立てる（6.1 の条件判定に使う値）。
 * @param {object} db
 * @param {object} masters loadEngineMasters の結果
 * @param {{applicant_id:number, department_id:number|null, total_amount:number}} report
 * @param {Array<{category_id:number, payment_method_id:number}>} lines
 * @returns {object}
 */
export function buildSubject(db, masters, report, lines) {
  const roleCodes = db.all('SELECT role_code FROM user_roles WHERE user_id = ?', report.applicant_id).map((x) => x.role_code);
  const uniq = (arr) => [...new Set(arr.map(Number))];
  return {
    total_amount: Number(report.total_amount ?? 0),
    department_id: report.department_id === null || report.department_id === undefined ? null : Number(report.department_id),
    department_ancestor_ids: departmentAncestors(report.department_id, masters),
    category_ids: uniq(lines.map((l) => l.category_id)),
    payment_method_ids: uniq(lines.map((l) => l.payment_method_id)),
    applicant_id: Number(report.applicant_id),
    applicant_role_codes: roleCodes,
  };
}

/**
 * ルート行をスナップショット用オブジェクトにする。
 * @param {object} route normalizeRoute 済み
 * @param {string} now
 */
function routeSnapshot(route, now) {
  return {
    id: route.id ?? null, code: route.code ?? null, name: route.name ?? null, priority: route.priority ?? null,
    is_default: Number(route.is_default ?? 0), condition: route.condition ?? null, steps: route.steps ?? [], snapshot_at: now,
  };
}

/**
 * エンジンのタスク結果に候補者名を付ける（プレビュー・テスト表示用）。
 * @param {object[]} tasks buildTasks の tasks
 * @param {object} masters
 * @returns {object[]}
 */
export function decorateTaskCandidates(tasks, masters) {
  const byId = new Map((masters.users ?? []).map((u) => [Number(u.id), u]));
  return tasks.map((t) => ({
    ...t,
    candidates: (t.candidates ?? []).map((c) => {
      const u = byId.get(Number(c.user_id));
      return {
        user_id: Number(c.user_id), name: u?.name ?? `#${c.user_id}`, login_id: u?.login_id ?? null, is_active: Number(u?.is_active ?? 0), is_delegate: Number(c.is_delegate ?? 0),
        delegate_user_id: c.delegate_user_id === null || c.delegate_user_id === undefined ? null : Number(c.delegate_user_id),
      };
    }),
  }));
}

/**
 * LIKE 用エスケープ（% _ \ を \ でエスケープ）。
 * @param {string} s
 */
function likeEscape(s) {
  return String(s).replace(/[\\%_]/g, (m) => '\\' + m);
}

/* ------------------------------------------------------------------ */
/* 明細の検証・正規化（4.3）                                            */
/* ------------------------------------------------------------------ */

/**
 * 明細マスタ（全件。is_active 付き）を索引で読む。
 * @param {object} db
 */
function loadLineMasters(db) {
  const byKey = (rows, key) => new Map(rows.map((r) => [String(r[key]), r]));
  return {
    categories: byKey(db.all('SELECT id, code, name, account_code, default_tax_code, is_active FROM expense_categories'), 'id'),
    paymentMethods: byKey(db.all('SELECT id, code, name, credit_account_code, settlement_type, is_active FROM payment_methods'), 'id'),
    taxCodes: byKey(db.all('SELECT code, name, rate, deductible_rate, tax_account_code, valid_from, valid_to, is_active FROM tax_codes'), 'code'),
    departments: byKey(db.all('SELECT id, code, name, is_active FROM departments'), 'id'),
  };
}

/**
 * 入力明細を検証し、DB 保存用に正規化する（4.3）。エラーは 422（VALIDATION または TAX_CODE_OUT_OF_PERIOD）。
 * @param {object} db
 * @param {*} lines 入力配列
 * @param {{settings: object, defaultDepartmentId: number|null}} opts
 * @returns {object[]} 正規化済み明細（seq 1..n、tax_amount 確定、net_amount 派生）
 */
export function normalizeLines(db, lines, { settings, defaultDepartmentId }) {
  if (lines === undefined || lines === null) lines = [];
  if (!Array.isArray(lines)) throw validationError([{ field: 'lines', message: '明細は配列で指定してください' }]);
  if (lines.length > MAX_LINES) throw validationError([{ field: 'lines', message: `明細は ${MAX_LINES} 行までです` }]);
  const m = loadLineMasters(db);
  const details = [];
  const out = [];
  let periodErrors = 0;

  lines.forEach((raw, i) => {
    const p = (f) => `lines[${i}].${f}`;
    const l = raw && typeof raw === 'object' ? raw : {};
    const line = { seq: i + 1 };
    let ok = true;

    if (!isDateStr(l.expense_date)) { details.push({ field: p('expense_date'), message: '日付は YYYY-MM-DD で指定してください' }); ok = false; }
    else line.expense_date = l.expense_date;

    const catId = toInt(l.category_id);
    const cat = catId === null ? null : m.categories.get(String(catId));
    if (!cat) { details.push({ field: p('category_id'), message: '経費区分を選択してください' }); ok = false; }
    else if (Number(cat.is_active) !== 1) { details.push({ field: p('category_id'), message: `経費区分「${cat.name}」は無効化されています` }); ok = false; }
    else line.category_id = catId;

    const pmId = toInt(l.payment_method_id);
    const pm = pmId === null ? null : m.paymentMethods.get(String(pmId));
    if (!pm) { details.push({ field: p('payment_method_id'), message: '支払方法を選択してください' }); ok = false; }
    else if (Number(pm.is_active) !== 1) { details.push({ field: p('payment_method_id'), message: `支払方法「${pm.name}」は無効化されています` }); ok = false; }
    else line.payment_method_id = pmId;

    const taxCodeIn = typeof l.tax_code === 'string' ? l.tax_code.trim() : (l.tax_code === undefined || l.tax_code === null ? '' : String(l.tax_code));
    const tc = taxCodeIn ? m.taxCodes.get(taxCodeIn) : (cat ? m.taxCodes.get(String(cat.default_tax_code)) : null);
    if (!tc) { details.push({ field: p('tax_code'), message: '税区分を選択してください' }); ok = false; }
    else if (Number(tc.is_active) !== 1) { details.push({ field: p('tax_code'), message: `税区分「${tc.name}」は無効化されています` }); ok = false; }
    else {
      line.tax_code = tc.code;
      if (line.expense_date && ((tc.valid_from && line.expense_date < tc.valid_from) || (tc.valid_to && line.expense_date > tc.valid_to))) {
        details.push({ field: p('tax_code'), message: `税区分「${tc.name}」は日付 ${line.expense_date} には適用できません（有効期間: ${tc.valid_from ?? '—'}〜${tc.valid_to ?? '—'}）`, code: 'TAX_CODE_OUT_OF_PERIOD' });
        periodErrors += 1; ok = false;
      }
    }

    if (l.department_id === undefined || l.department_id === null || l.department_id === '') {
      line.department_id = defaultDepartmentId ?? null;
    } else {
      const dId = toInt(l.department_id);
      const d = dId === null ? null : m.departments.get(String(dId));
      if (!d) { details.push({ field: p('department_id'), message: '負担部門が不正です' }); ok = false; }
      else if (Number(d.is_active) !== 1) { details.push({ field: p('department_id'), message: `部門「${d.name}」は無効化されています` }); ok = false; }
      else line.department_id = dId;
    }

    const amount = toInt(l.amount);
    if (amount === null || !inRange(amount, 1, 99999999)) { details.push({ field: p('amount'), message: '金額は 1〜99,999,999 の整数で指定してください' }); ok = false; }
    else line.amount = amount;

    if (ok && tc) {
      const rate = Number(tc.rate);
      const auto = calcTax(line.amount, rate, Number(tc.deductible_rate), settings.tax_rounding);
      const manualGiven = !(l.tax_amount === undefined || l.tax_amount === null || l.tax_amount === '');
      if (manualGiven) {
        const t = toInt(l.tax_amount);
        if (t === null || t < 0 || t > line.amount) { details.push({ field: p('tax_amount'), message: '税額は 0 以上かつ金額以下の整数で指定してください' }); ok = false; }
        else if (rate === 0 && t !== 0) { details.push({ field: p('tax_amount'), message: '税率 0% の税区分では税額は 0 です' }); ok = false; }
        else { line.tax_amount = t; line.tax_amount_is_manual = 1; }
      } else {
        line.tax_amount = auto; line.tax_amount_is_manual = 0;
      }
      line.auto_tax_amount = auto;
    }

    line.has_qualified_invoice = l.has_qualified_invoice === undefined || l.has_qualified_invoice === null ? 1 : (parseBool(l.has_qualified_invoice, true) ? 1 : 0);

    for (const [f, max] of [['payee', MAX_TEXT_LEN], ['description', MAX_DESC_LEN]]) {
      const v = l[f];
      if (v === undefined || v === null || v === '') { line[f] = null; continue; }
      if (typeof v !== 'string' || v.length > max) { details.push({ field: p(f), message: `${f === 'payee' ? '支払先' : '摘要'}は ${max} 文字以内の文字列で指定してください` }); ok = false; }
      else line[f] = v.trim() || null;
    }
    const inv = l.invoice_no;
    if (inv === undefined || inv === null || String(inv).trim() === '') line.invoice_no = null;
    else if (typeof inv !== 'string' || !/^T\d{13}$/.test(inv.trim())) { details.push({ field: p('invoice_no'), message: 'インボイス登録番号は T + 13 桁の数字で指定してください' }); ok = false; }
    else line.invoice_no = inv.trim();

    if (ok) out.push(line);
  });

  if (details.length) {
    const code = periodErrors === details.length ? 'TAX_CODE_OUT_OF_PERIOD' : 'VALIDATION';
    const msg = code === 'TAX_CODE_OUT_OF_PERIOD' ? '税区分の有効期間外の明細があります' : '明細の入力内容に誤りがあります';
    throw new HttpError(422, code, msg, details);
  }
  return out;
}

/**
 * 保存済み明細のマスタが現在も有効かを検査する（提出時。無効化済みなら 422）。
 * @param {object} db
 * @param {number} reportId
 */
function assertLineMastersActive(db, reportId) {
  const rows = db.all(
    `SELECT l.seq, c.name AS category_name, c.is_active AS category_active, p.name AS payment_method_name, p.is_active AS payment_method_active,
            t.name AS tax_code_name, t.is_active AS tax_code_active, l.tax_code, l.expense_date, t.valid_from, t.valid_to,
            d.name AS department_name, d.is_active AS department_active
       FROM expense_lines l JOIN expense_categories c ON c.id = l.category_id JOIN payment_methods p ON p.id = l.payment_method_id
       JOIN tax_codes t ON t.code = l.tax_code LEFT JOIN departments d ON d.id = l.department_id
      WHERE l.report_id = ? ORDER BY l.seq`, reportId);
  const details = [];
  for (const r of rows) {
    const i = r.seq - 1;
    // 負担部門（NULL は申請者部門扱いのため検査対象外）
    if (r.department_active !== null && r.department_active !== undefined && Number(r.department_active) !== 1) {
      details.push({ field: `lines[${i}].department_id`, message: `部門「${r.department_name}」は無効化されています` });
    }
    if (Number(r.category_active) !== 1) details.push({ field: `lines[${i}].category_id`, message: `経費区分「${r.category_name}」は無効化されています` });
    if (Number(r.payment_method_active) !== 1) details.push({ field: `lines[${i}].payment_method_id`, message: `支払方法「${r.payment_method_name}」は無効化されています` });
    if (Number(r.tax_code_active) !== 1) details.push({ field: `lines[${i}].tax_code`, message: `税区分「${r.tax_code_name}」は無効化されています` });
    else if ((r.valid_from && r.expense_date < r.valid_from) || (r.valid_to && r.expense_date > r.valid_to)) {
      details.push({ field: `lines[${i}].tax_code`, message: `税区分「${r.tax_code_name}」は日付 ${r.expense_date} には適用できません`, code: 'TAX_CODE_OUT_OF_PERIOD' });
    }
  }
  if (details.length) throw new HttpError(422, 'VALIDATION', '無効化されたマスタまたは期間外の税区分を含む明細があります。明細を修正してください', details);
}

/**
 * 明細を全置換で保存し、合計を返す。
 * @param {object} db
 * @param {number} reportId
 * @param {object[]} lines normalizeLines の結果
 * @returns {{total_amount:number, total_tax:number}}
 */
function replaceLines(db, reportId, lines) {
  db.run('DELETE FROM expense_lines WHERE report_id = ?', reportId);
  let totalAmount = 0;
  let totalTax = 0;
  for (const l of lines) {
    db.run(
      `INSERT INTO expense_lines(report_id, seq, expense_date, category_id, payment_method_id, tax_code, department_id, amount, tax_amount,
         tax_amount_is_manual, has_qualified_invoice, payee, description, invoice_no)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      reportId, l.seq, l.expense_date, l.category_id, l.payment_method_id, l.tax_code, l.department_id, l.amount, l.tax_amount,
      l.tax_amount_is_manual, l.has_qualified_invoice, l.payee, l.description, l.invoice_no);
    totalAmount += l.amount;
    totalTax += l.tax_amount;
  }
  return { total_amount: totalAmount, total_tax: totalTax };
}

/**
 * ヘッダ入力（title / purpose）の検証。エラーは投げずに details に集める（明細のエラーと合わせて 1 回で返すため）。
 * @param {object} body
 * @returns {{title: string|null, purpose: string|null, details: Array<{field:string, message:string}>}}
 */
function collectHeader(body) {
  const b = body && typeof body === 'object' ? body : {};
  const details = [];
  let title = null;
  if (!isNonEmptyString(b.title, MAX_TITLE_LEN)) details.push({ field: 'title', message: `件名は必須です（${MAX_TITLE_LEN} 文字以内）` });
  else title = b.title.trim();
  let purpose = null;
  if (!(b.purpose === undefined || b.purpose === null || b.purpose === '')) {
    if (typeof b.purpose !== 'string' || b.purpose.length > MAX_PURPOSE_LEN) details.push({ field: 'purpose', message: `目的は ${MAX_PURPOSE_LEN} 文字以内で指定してください` });
    else purpose = b.purpose.trim() || null;
  }
  return { title, purpose, details };
}

/**
 * ヘッダと明細をまとめて検証する（両方のエラーを 1 つの 422 にまとめる）。
 * 明細だけが期間外エラーならコードは TAX_CODE_OUT_OF_PERIOD、ヘッダのエラーが混ざれば VALIDATION。
 * @param {object} db
 * @param {object} body
 * @param {{settings: object, defaultDepartmentId: number|null}} opts
 * @returns {{header: {title: string, purpose: string|null}, lines: object[]}}
 */
function validateInput(db, body, opts) {
  const h = collectHeader(body);
  let lines;
  try {
    lines = normalizeLines(db, body?.lines, opts);
  } catch (e) {
    if (e instanceof HttpError && e.status === 422 && Array.isArray(e.details)) {
      if (h.details.length) throw validationError([...h.details, ...e.details]);
      throw e;
    }
    throw e;
  }
  if (h.details.length) throw validationError(h.details);
  return { header: { title: h.title, purpose: h.purpose }, lines };
}

/* ------------------------------------------------------------------ */
/* 詳細の組み立て（GET /reports/:id）                                   */
/* ------------------------------------------------------------------ */

/**
 * 閲覧権限（8.1）: 本人 / いずれかの round・ステップで候補となったユーザー / approval_history.actor_id / ADMIN /
 * ACCOUNTING（未提出の DRAFT を除く。3 章の経理の権限 = 提出済み申請の閲覧。v1.3）。
 * @param {object} ctx
 * @param {object} r 申請行
 * @returns {boolean}
 */
export function canView(ctx, r) {
  const u = ctx.user;
  if (!u) return false;
  if (Number(r.applicant_id) === Number(u.id)) return true;
  if (hasAnyRole(u, ['ADMIN'])) return true;
  if (hasAnyRole(u, ['ACCOUNTING']) && r.status !== 'DRAFT') return true;
  const cand = ctx.db.get(
    `SELECT 1 AS x FROM approval_task_candidates c JOIN approval_tasks t ON t.id = c.task_id WHERE t.report_id = ? AND c.user_id = ? LIMIT 1`, r.id, u.id);
  if (cand) return true;
  const hist = ctx.db.get('SELECT 1 AS x FROM approval_history WHERE report_id = ? AND (actor_id = ? OR on_behalf_of_user_id = ?) LIMIT 1', r.id, u.id, u.id);
  return !!hist;
}

/**
 * 申請詳細を組み立てる（明細・タスク・候補者・履歴・仕訳要約・ルートスナップショット・派生値・操作可否）。
 * @param {object} ctx
 * @param {number} id
 * @param {{skipAccessCheck?: boolean}} [opts] services 内部から呼ぶとき true
 * @returns {object}
 */
export function detail(ctx, id, opts = {}) {
  const { db, user } = ctx;
  const r = getReportRow(db, id);
  if (!opts.skipAccessCheck && !canView(ctx, r)) {
    safeAudit(ctx, 'ACCESS_DENIED', 'expense_reports', r.id, { reason: 'NOT_VIEWER' });
    throw new HttpError(403, 'FORBIDDEN', 'この申請を閲覧する権限がありません');
  }
  const settings = loadSettings(db);
  const head = db.get(
    `SELECT u.name AS applicant_name, u.login_id AS applicant_login_id, d.name AS department_name, d.code AS department_code,
            ar.code AS route_code, ar.name AS route_name
       FROM expense_reports r JOIN users u ON u.id = r.applicant_id
       LEFT JOIN departments d ON d.id = r.department_id LEFT JOIN approval_routes ar ON ar.id = r.route_id
      WHERE r.id = ?`, id) ?? {};

  const lines = db.all(
    `SELECT l.*, c.code AS category_code, c.name AS category_name, c.is_active AS category_is_active,
            p.code AS payment_method_code, p.name AS payment_method_name, p.settlement_type, p.is_active AS payment_method_is_active,
            t.name AS tax_code_name, t.rate AS tax_rate, t.deductible_rate, t.is_active AS tax_code_is_active,
            d.name AS department_name, d.code AS department_code, d.is_active AS department_is_active
       FROM expense_lines l JOIN expense_categories c ON c.id = l.category_id JOIN payment_methods p ON p.id = l.payment_method_id
       JOIN tax_codes t ON t.code = l.tax_code LEFT JOIN departments d ON d.id = l.department_id
      WHERE l.report_id = ? ORDER BY l.seq`, id).map((l) => ({
    ...l,
    net_amount: Number(l.amount) - Number(l.tax_amount),
    auto_tax_amount: calcTax(Number(l.amount), Number(l.tax_rate), Number(l.deductible_rate), settings.tax_rounding),
  }));
  const reimburseAmount = lines.filter((l) => l.settlement_type === 'REIMBURSE').reduce((s, l) => s + Number(l.amount), 0);
  const requiresPayment = lines.some((l) => l.settlement_type === 'REIMBURSE') ? 1 : 0;

  const history = db.all(
    `SELECT h.*, a.name AS actor_name, b.name AS on_behalf_of_name FROM approval_history h
       LEFT JOIN users a ON a.id = h.actor_id LEFT JOIN users b ON b.id = h.on_behalf_of_user_id
      WHERE h.report_id = ? ORDER BY h.id`, id).map((h) => ({ ...h, detail: parseJson(h.detail_json, null) }));
  // タスクごとの最終判断履歴（代理表示用）
  const decisionByKey = new Map();
  for (const h of history) {
    if (['APPROVE', 'REJECT', 'RETURN'].includes(h.action) && h.seq !== null) decisionByKey.set(`${h.round}:${h.seq}`, h);
  }

  const candRows = db.all(
    `SELECT c.task_id, c.user_id, c.is_delegate, c.delegate_user_id, c.acted_at, c.acted_by, c.action, u.name, u.login_id, u.is_active, ab.name AS acted_by_name
       FROM approval_task_candidates c JOIN approval_tasks t ON t.id = c.task_id JOIN users u ON u.id = c.user_id
       LEFT JOIN users ab ON ab.id = c.acted_by
      WHERE t.report_id = ? ORDER BY c.task_id, c.is_delegate, c.user_id`, id);
  const candsByTask = new Map();
  for (const c of candRows) {
    if (!candsByTask.has(c.task_id)) candsByTask.set(c.task_id, []);
    const { task_id, ...rest } = c;
    candsByTask.get(task_id).push(rest);
  }
  const tasks = db.all(
    `SELECT t.*, ab.name AS acted_by_name FROM approval_tasks t LEFT JOIN users ab ON ab.id = t.acted_by
      WHERE t.report_id = ? ORDER BY t.round, t.seq`, id).map((t) => {
    const h = decisionByKey.get(`${t.round}:${t.seq}`) ?? null;
    return {
      ...t,
      on_behalf: h ? Number(h.on_behalf) : 0,
      on_behalf_of_user_id: h ? h.on_behalf_of_user_id ?? null : null,
      on_behalf_of_name: h ? h.on_behalf_of_name ?? null : null,
      is_current: r.status === 'PENDING' && t.round === r.round && t.seq === r.current_step ? 1 : 0,
      candidates: candsByTask.get(t.id) ?? [],
    };
  });
  const current = tasks.find((t) => t.round === r.round && t.seq === r.current_step) ?? null;

  const journals = db.all(
    `SELECT id, entry_no, event, status, entry_date, description, total_debit, total_credit, reversal_of_id, reversed_by_id,
            created_at, confirmed_at, exported_at, cancelled_at, version
       FROM journal_entries WHERE report_id = ? ORDER BY id`, id);

  const latestReturn = db.get(
    `SELECT h.id, h.round, h.seq, h.comment, h.created_at, h.on_behalf, u.name AS actor_name, b.name AS on_behalf_of_name, t.step_name
       FROM approval_history h LEFT JOIN users u ON u.id = h.actor_id LEFT JOIN users b ON b.id = h.on_behalf_of_user_id
       LEFT JOIN approval_tasks t ON t.report_id = h.report_id AND t.round = h.round AND t.seq = h.seq
      WHERE h.report_id = ? AND h.action = 'RETURN' ORDER BY h.id DESC LIMIT 1`, id) ?? null;

  const isApplicant = !!user && Number(r.applicant_id) === Number(user.id);
  const can = {
    edit: isApplicant && EDITABLE_STATUSES.includes(r.status) ? 1 : 0,
    delete: isApplicant && r.status === 'DRAFT' ? 1 : 0,
    submit: isApplicant && EDITABLE_STATUSES.includes(r.status) ? 1 : 0,
    withdraw: isApplicant && r.status === 'PENDING' ? 1 : 0,
    cancel: isApplicant && (r.status === 'RETURNED' || r.status === 'WITHDRAWN') ? 1 : 0,
    copy: isApplicant ? 1 : 0,
  };

  return {
    id: r.id, report_no: r.report_no, applicant_id: r.applicant_id, applicant_name: head.applicant_name ?? null, applicant_login_id: head.applicant_login_id ?? null,
    department_id: r.department_id, department_name: head.department_name ?? null, department_code: head.department_code ?? null,
    title: r.title, purpose: r.purpose, total_amount: r.total_amount, total_tax: r.total_tax, status: r.status,
    route_id: r.route_id, route_code: head.route_code ?? null, route_name: head.route_name ?? null,
    current_step: r.current_step, current_step_name: current?.step_name ?? null, round: r.round,
    submitted_at: r.submitted_at, decided_at: r.decided_at, journalized_at: r.journalized_at, paid_at: r.paid_at,
    created_at: r.created_at, updated_at: r.updated_at, version: r.version,
    requires_payment: requiresPayment, reimburse_amount: reimburseAmount, line_count: lines.length,
    can, lines, tasks, history, journals,
    route_snapshot: parseJson(r.route_snapshot_json, null),
    latest_return: latestReturn,
  };
}

/* ------------------------------------------------------------------ */
/* CRUD                                                                */
/* ------------------------------------------------------------------ */

/**
 * 下書きを作成する。
 * @param {object} ctx
 * @param {object} body {title, purpose, lines}
 * @returns {object} 詳細
 */
export function create(ctx, body) {
  const { db, tx, user, now } = ctx;
  const settings = loadSettings(db);
  const { header, lines } = validateInput(db, body, { settings, defaultDepartmentId: user.department_id ?? null });
  return tx(() => {
    const totals = { total_amount: lines.reduce((s, l) => s + l.amount, 0), total_tax: lines.reduce((s, l) => s + l.tax_amount, 0) };
    const res = db.run(
      `INSERT INTO expense_reports(report_no, applicant_id, department_id, title, purpose, total_amount, total_tax, status, round, created_at, updated_at, version)
       VALUES (NULL, ?, ?, ?, ?, ?, ?, 'DRAFT', 0, ?, ?, 1)`,
      user.id, user.department_id ?? null, header.title, header.purpose, totals.total_amount, totals.total_tax, now, now);
    const id = Number(res.lastInsertRowid);
    replaceLines(db, id, lines);
    audit(ctx, 'REPORT_CREATE', 'expense_reports', id, { title: header.title, line_count: lines.length, total_amount: totals.total_amount });
    return detail(ctx, id, { skipAccessCheck: true });
  });
}

/**
 * 申請を更新する（本人・編集可状態・version 必須。明細は全置換）。
 * @param {object} ctx
 * @param {number} id
 * @param {object} body {title, purpose, version, lines}
 * @returns {object} 詳細
 */
export function update(ctx, id, body) {
  const { db, tx, user, now } = ctx;
  const pre = getReportRow(db, id);
  assertApplicant(ctx, pre);
  const settings = loadSettings(db);
  const defaultDept = pre.status === 'DRAFT' ? (user.department_id ?? pre.department_id ?? null) : (pre.department_id ?? user.department_id ?? null);
  const { header, lines } = validateInput(db, body, { settings, defaultDepartmentId: defaultDept });
  return tx(() => {
    const r = getReportRow(db, id);
    if (!EDITABLE_STATUSES.includes(r.status)) throw stateChangedError(db, id, 'この状態では編集できません');
    assertVersion(r, body?.version);
    const totals = replaceLines(db, id, lines);
    db.run(`UPDATE expense_reports SET title = ?, purpose = ?, total_amount = ?, total_tax = ?, updated_at = ?, version = version + 1 WHERE id = ?`,
      header.title, header.purpose, totals.total_amount, totals.total_tax, now, id);
    audit(ctx, 'REPORT_UPDATE', 'expense_reports', id, { title: header.title, line_count: lines.length, total_amount: totals.total_amount, status: r.status });
    return detail(ctx, id, { skipAccessCheck: true });
  });
}

/**
 * 下書きを物理削除する（本人・DRAFT のみ）。
 * @param {object} ctx
 * @param {number} id
 * @returns {{ok: true, id: number}}
 */
export function remove(ctx, id) {
  const { db, tx } = ctx;
  const pre = getReportRow(db, id);
  assertApplicant(ctx, pre);
  return tx(() => {
    const r = getReportRow(db, id);
    if (r.status !== 'DRAFT') throw stateChangedError(db, id, '下書きのみ削除できます');
    db.run('DELETE FROM expense_reports WHERE id = ?', id);
    audit(ctx, 'REPORT_DELETE', 'expense_reports', id, { title: r.title });
    return { ok: true, id };
  });
}

/**
 * 申請詳細を返す（閲覧権限を検査）。
 * @param {object} ctx
 * @param {number} id
 */
export function get(ctx, id) {
  return detail(ctx, id);
}

/**
 * 申請一覧（scope=mine|all、status、q、ページング）。
 * @param {object} ctx
 * @param {object} query
 * @returns {{items: object[], total: number}}
 */
export function list(ctx, query = {}) {
  const { db, user } = ctx;
  const scope = query.scope === 'all' ? 'all' : 'mine';
  if (scope === 'all' && !hasAnyRole(user, ['ACCOUNTING', 'ADMIN'])) {
    safeAudit(ctx, 'ACCESS_DENIED', 'expense_reports', null, { reason: 'SCOPE_ALL' });
    throw new HttpError(403, 'FORBIDDEN', 'scope=all は経理・管理者のみ利用できます');
  }
  const where = [];
  const params = [];
  if (scope === 'mine') { where.push('r.applicant_id = ?'); params.push(user.id); }
  // ACCOUNTING（ADMIN でない）は他人の未提出下書きを見ない（canView と同じ境界。v1.3）
  if (scope === 'all' && !hasAnyRole(user, ['ADMIN'])) { where.push(`(r.status <> 'DRAFT' OR r.applicant_id = ?)`); params.push(user.id); }
  if (query.status !== undefined && query.status !== '') {
    const statuses = String(query.status).split(',').map((s) => s.trim()).filter(Boolean);
    const bad = statuses.filter((s) => !REPORT_STATUSES.includes(s));
    if (bad.length) throw validationError([{ field: 'status', message: `不明な状態です: ${bad.join(', ')}` }]);
    where.push(`r.status IN (${statuses.map(() => '?').join(', ')})`);
    params.push(...statuses);
  }
  if (query.applicant_id !== undefined && query.applicant_id !== '' && scope === 'all') {
    const aid = toInt(query.applicant_id);
    if (aid === null) throw validationError([{ field: 'applicant_id', message: 'applicant_id が不正です' }]);
    where.push('r.applicant_id = ?'); params.push(aid);
  }
  if (query.q !== undefined && String(query.q).trim() !== '') {
    const like = `%${likeEscape(String(query.q).trim())}%`;
    where.push(`(r.report_no LIKE ? ESCAPE '\\' OR r.title LIKE ? ESCAPE '\\' OR r.purpose LIKE ? ESCAPE '\\' OR u.name LIKE ? ESCAPE '\\')`);
    params.push(like, like, like, like);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const { limit, offset } = paginate(query);
  const total = Number(db.get(`SELECT COUNT(*) AS n FROM expense_reports r JOIN users u ON u.id = r.applicant_id ${whereSql}`, ...params).n);
  const items = db.all(
    `SELECT r.id, r.report_no, r.applicant_id, u.name AS applicant_name, r.department_id, d.name AS department_name,
            r.title, r.total_amount, r.total_tax, r.status, r.round, r.current_step,
            (SELECT t.step_name FROM approval_tasks t WHERE t.report_id = r.id AND t.round = r.round AND t.seq = r.current_step) AS current_step_name,
            r.submitted_at, r.decided_at, r.created_at, r.updated_at, r.version,
            (SELECT COUNT(*) FROM expense_lines l WHERE l.report_id = r.id) AS line_count,
            EXISTS(SELECT 1 FROM expense_lines l JOIN payment_methods p ON p.id = l.payment_method_id
                    WHERE l.report_id = r.id AND p.settlement_type = 'REIMBURSE') AS requires_payment
       FROM expense_reports r JOIN users u ON u.id = r.applicant_id LEFT JOIN departments d ON d.id = r.department_id
       ${whereSql} ORDER BY r.updated_at DESC, r.id DESC LIMIT ? OFFSET ?`, ...params, limit, offset)
    .map((x) => ({ ...x, requires_payment: Number(x.requires_payment), line_count: Number(x.line_count) }));
  return { items, total, limit, offset };
}

/* ------------------------------------------------------------------ */
/* 提出・取下げ・取消・複製・プレビュー                                   */
/* ------------------------------------------------------------------ */

/**
 * 提出／再提出（6.3 の全手順を 1 トランザクションで行う）。
 * @param {object} ctx
 * @param {number} id
 * @param {{version: number, comment?: string}} body
 * @returns {object} 詳細
 */
export function submit(ctx, id, body = {}) {
  const { db, tx, user, now } = ctx;
  const pre = getReportRow(db, id);
  assertApplicant(ctx, pre);
  const comment = readComment(body);
  const today = String(now).slice(0, 10);

  return tx(() => {
    const r = getReportRow(db, id);
    if (!EDITABLE_STATUSES.includes(r.status)) throw stateChangedError(db, id, 'この状態では提出できません');
    assertVersion(r, body?.version);

    // 1. 申請部門の確定と合計再計算
    const applicant = db.get('SELECT id, department_id, is_active FROM users WHERE id = ?', r.applicant_id);
    if (!applicant || applicant.department_id === null || applicant.department_id === undefined) {
      throw new HttpError(422, 'NO_DEPARTMENT', '所属部門が設定されていないため提出できません。管理者に連絡してください');
    }
    const departmentId = Number(applicant.department_id);
    const lines = db.all('SELECT id, seq, category_id, payment_method_id, amount, tax_amount, department_id FROM expense_lines WHERE report_id = ? ORDER BY seq', id);
    if (lines.length === 0) throw validationError([{ field: 'lines', message: '明細を 1 件以上入力してください' }], '明細がありません');
    assertLineMastersActive(db, id);
    db.run('UPDATE expense_lines SET department_id = ? WHERE report_id = ? AND department_id IS NULL', departmentId, id);
    const totalAmount = lines.reduce((s, l) => s + Number(l.amount), 0);
    const totalTax = lines.reduce((s, l) => s + Number(l.tax_amount), 0);

    // 2. ルート選択
    const masters = loadEngineMasters(db);
    const subject = buildSubject(db, masters, { applicant_id: r.applicant_id, department_id: departmentId, total_amount: totalAmount }, lines);
    const sel = selectRoute(loadRoutes(db), subject);
    if (!sel.route) throw new HttpError(422, 'NO_ROUTE', '適用できる承認ルートがありません');
    const route = sel.route;

    // 3. ステップ実体化
    const built = buildTasks({ route, report: { total_amount: totalAmount, department_id: departmentId }, applicant: { id: r.applicant_id }, masters, submitDate: today });
    if (built.error) throw new HttpError(422, built.error.code, built.error.message, [{ field: 'route', message: built.error.message, step_name: built.error.step_name }]);
    const round = Number(r.round) + 1;

    // 6. 採番と提出履歴（履歴は SUBMIT → SKIP → AUTO_APPROVE の順に残す）
    let reportNo = r.report_no;
    if (!reportNo) {
      const settings = loadSettings(db);
      const fy = fiscalYear(today, settings.fiscal_year_start_month);
      reportNo = formatReportNo(fy, nextSequence(db, `report_no:${fy}`));
    }
    insertHistory(db, {
      report_id: id, round, seq: null, action: round === 1 ? 'SUBMIT' : 'RESUBMIT', actor_id: user.id, comment,
      detail: round === 1 ? { route_code: route.code, total_amount: totalAmount } : { route_code: route.code, total_amount: totalAmount, previous_status: r.status, previous_route_snapshot: parseJson(r.route_snapshot_json, null) },
      created_at: now,
    });

    for (const t of built.tasks) {
      const res = db.run(
        `INSERT INTO approval_tasks(report_id, round, seq, step_name, approver_type, approver_ref, mode, status, skip_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, round, t.seq, t.step_name, t.approver_type, t.approver_ref === null || t.approver_ref === undefined ? null : String(t.approver_ref), t.mode, t.status, t.skip_reason);
      const taskId = Number(res.lastInsertRowid);
      for (const c of t.candidates) {
        // delegate_user_id = 提出時点の委任先スナップショット（本来の候補者の行のみ。6.3 ③ / 6.4）
        db.run('INSERT INTO approval_task_candidates(task_id, user_id, is_delegate, delegate_user_id) VALUES (?, ?, ?, ?)',
          taskId, c.user_id, c.is_delegate, c.delegate_user_id ?? null);
      }
      if (t.status === 'SKIPPED') {
        insertHistory(db, { report_id: id, round, seq: t.seq, action: 'SKIP', actor_id: null, detail: { skip_reason: t.skip_reason, step_name: t.step_name }, created_at: now });
      }
    }

    // 5. 状態決定
    let status = 'PENDING';
    let currentStep = built.tasks.find((t) => t.status === 'PENDING')?.seq ?? null;
    let decidedAt = null;
    if (built.allSkipped) {
      status = 'APPROVED'; currentStep = null; decidedAt = now;
      insertHistory(db, { report_id: id, round, seq: null, action: 'AUTO_APPROVE', actor_id: null, detail: { reason: 'ALL_STEPS_SKIPPED' }, created_at: now });
    }

    db.run(
      `UPDATE expense_reports SET report_no = ?, department_id = ?, total_amount = ?, total_tax = ?, status = ?, route_id = ?, route_snapshot_json = ?,
              current_step = ?, round = ?, submitted_at = ?, decided_at = ?, updated_at = ?, version = version + 1
        WHERE id = ?`,
      reportNo, departmentId, totalAmount, totalTax, status, route.id ?? null, JSON.stringify(routeSnapshot(route, now)),
      currentStep, round, now, decidedAt, now, id);
    audit(ctx, 'REPORT_SUBMIT', 'expense_reports', id, { report_no: reportNo, round, route_code: route.code, status, total_amount: totalAmount, comment });
    return detail(ctx, id, { skipAccessCheck: true });
  });
}

/**
 * 取下げ（本人・PENDING のみ）。未処理タスクは CANCELLED。
 * @param {object} ctx
 * @param {number} id
 * @param {{version: number, comment?: string}} body
 */
export function withdraw(ctx, id, body = {}) {
  const { db, tx, user, now } = ctx;
  const pre = getReportRow(db, id);
  assertApplicant(ctx, pre);
  const comment = readComment(body);
  return tx(() => {
    const r = getReportRow(db, id);
    if (r.status !== 'PENDING') throw stateChangedError(db, id, '承認中の申請のみ取下げできます');
    assertVersion(r, body?.version);
    db.run(`UPDATE approval_tasks SET status = 'CANCELLED' WHERE report_id = ? AND round = ? AND status = 'PENDING'`, id, r.round);
    db.run(`UPDATE expense_reports SET status = 'WITHDRAWN', updated_at = ?, version = version + 1 WHERE id = ?`, now, id);
    insertHistory(db, { report_id: id, round: r.round, seq: r.current_step, action: 'WITHDRAW', actor_id: user.id, comment, created_at: now });
    audit(ctx, 'REPORT_WITHDRAW', 'expense_reports', id, { round: r.round, comment });
    return detail(ctx, id, { skipAccessCheck: true });
  });
}

/**
 * 取消（本人・RETURNED / WITHDRAWN のみ。終了状態）。
 * @param {object} ctx
 * @param {number} id
 * @param {{version: number, comment?: string}} body
 */
export function cancel(ctx, id, body = {}) {
  const { db, tx, user, now } = ctx;
  const pre = getReportRow(db, id);
  assertApplicant(ctx, pre);
  const comment = readComment(body);
  return tx(() => {
    const r = getReportRow(db, id);
    if (r.status !== 'RETURNED' && r.status !== 'WITHDRAWN') throw stateChangedError(db, id, '差戻し・取下げ中の申請のみ取消できます');
    assertVersion(r, body?.version);
    db.run(`UPDATE expense_reports SET status = 'CANCELLED', decided_at = ?, updated_at = ?, version = version + 1 WHERE id = ?`, now, now, id);
    insertHistory(db, { report_id: id, round: r.round, seq: null, action: 'CANCEL', actor_id: user.id, comment, detail: { previous_status: r.status }, created_at: now });
    audit(ctx, 'REPORT_CANCEL', 'expense_reports', id, { previous_status: r.status, comment });
    return detail(ctx, id, { skipAccessCheck: true });
  });
}

/**
 * 複製して新規下書きを作る（本人・全状態）。無効化済みマスタを含む明細は warnings で返す。
 * @param {object} ctx
 * @param {number} id
 * @returns {object} 新しい申請の詳細 + warnings
 */
export function copy(ctx, id) {
  const { db, tx, user, now } = ctx;
  const pre = getReportRow(db, id);
  assertApplicant(ctx, pre);
  return tx(() => {
    const src = getReportRow(db, id);
    const lines = db.all(
      `SELECT l.*, c.name AS category_name, c.is_active AS category_active, p.name AS payment_method_name, p.is_active AS payment_method_active,
              t.name AS tax_code_name, t.is_active AS tax_code_active
         FROM expense_lines l JOIN expense_categories c ON c.id = l.category_id JOIN payment_methods p ON p.id = l.payment_method_id
         JOIN tax_codes t ON t.code = l.tax_code WHERE l.report_id = ? ORDER BY l.seq`, id);
    let purpose = src.purpose;
    if (src.status === 'REJECTED' && src.report_no) {
      const note = `（再申請元: ${src.report_no}）`;
      purpose = purpose ? `${purpose}${note}` : note;
    }
    const res = db.run(
      `INSERT INTO expense_reports(report_no, applicant_id, department_id, title, purpose, total_amount, total_tax, status, round, created_at, updated_at, version)
       VALUES (NULL, ?, ?, ?, ?, ?, ?, 'DRAFT', 0, ?, ?, 1)`,
      user.id, user.department_id ?? src.department_id ?? null, src.title, purpose, src.total_amount, src.total_tax, now, now);
    const newId = Number(res.lastInsertRowid);
    const warnings = [];
    lines.forEach((l, i) => {
      db.run(
        `INSERT INTO expense_lines(report_id, seq, expense_date, category_id, payment_method_id, tax_code, department_id, amount, tax_amount,
           tax_amount_is_manual, has_qualified_invoice, payee, description, invoice_no)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        newId, i + 1, l.expense_date, l.category_id, l.payment_method_id, l.tax_code, l.department_id, l.amount, l.tax_amount,
        l.tax_amount_is_manual, l.has_qualified_invoice, l.payee, l.description, l.invoice_no);
      if (Number(l.category_active) !== 1) warnings.push({ path: `lines[${i}].category_id`, message: `経費区分「${l.category_name}」は無効化されています。提出前に変更してください` });
      if (Number(l.payment_method_active) !== 1) warnings.push({ path: `lines[${i}].payment_method_id`, message: `支払方法「${l.payment_method_name}」は無効化されています。提出前に変更してください` });
      if (Number(l.tax_code_active) !== 1) warnings.push({ path: `lines[${i}].tax_code`, message: `税区分「${l.tax_code_name}」は無効化されています。提出前に変更してください` });
    });
    insertHistory(db, { report_id: newId, round: 0, seq: null, action: 'COPY_FROM', actor_id: user.id, detail: { source_report_id: src.id, source_report_no: src.report_no, source_status: src.status }, created_at: now });
    audit(ctx, 'REPORT_COPY', 'expense_reports', newId, { source_report_id: src.id, source_report_no: src.report_no, warnings: warnings.length });
    return { ...detail(ctx, newId, { skipAccessCheck: true }), warnings, source_report_id: src.id, source_report_no: src.report_no };
  });
}

/**
 * ルート・承認者のプレビュー（6.5。提出せずに選択ルート・各ステップの候補者・スキップ予定を返す。読取のみ）。
 * 例外を投げず、NO_DEPARTMENT / NO_ROUTE / NO_APPROVER は errors[] で返す（画面はそのまま表示できる）。
 * @param {object} ctx
 * @param {number} id
 * @returns {{matched_route: object|null, by_default: boolean, steps: object[], warnings: object[], errors: object[], subject: object}}
 */
export function previewRoute(ctx, id) {
  const { db, now } = ctx;
  const r = getReportRow(db, id);
  assertApplicant(ctx, r);
  const applicant = db.get('SELECT id, department_id FROM users WHERE id = ?', r.applicant_id);
  const lines = db.all('SELECT category_id, payment_method_id, amount FROM expense_lines WHERE report_id = ? ORDER BY seq', id);
  const totalAmount = lines.reduce((s, l) => s + Number(l.amount), 0);
  const departmentId = applicant?.department_id === null || applicant?.department_id === undefined ? null : Number(applicant.department_id);
  const errors = [];
  const warnings = [];
  if (departmentId === null) errors.push({ code: 'NO_DEPARTMENT', message: '所属部門が設定されていないため提出できません。管理者に連絡してください' });
  if (lines.length === 0) warnings.push({ message: '明細がありません（提出には 1 件以上必要です）' });
  const masters = loadEngineMasters(db);
  const subject = buildSubject(db, masters, { applicant_id: r.applicant_id, department_id: departmentId, total_amount: totalAmount }, lines);
  const sel = selectRoute(loadRoutes(db), subject);
  let steps = [];
  if (!sel.route) {
    errors.push({ code: 'NO_ROUTE', message: '適用できる承認ルートがありません' });
  } else {
    const built = buildTasks({ route: sel.route, report: { total_amount: totalAmount, department_id: departmentId }, applicant: { id: r.applicant_id }, masters, submitDate: String(now).slice(0, 10), stopOnError: false });
    steps = decorateTaskCandidates(built.tasks, masters);
    for (const e of built.errors) errors.push({ code: e.code, message: e.message, step_name: e.step_name, seq: e.seq });
    if (built.allSkipped && built.errors.length === 0) warnings.push({ message: '全ステップがスキップされるため、提出と同時に承認済になります' });
  }
  const route = sel.route ? { id: sel.route.id, code: sel.route.code, name: sel.route.name, priority: sel.route.priority, is_default: Number(sel.route.is_default ?? 0) } : null;
  return { matched_route: route, by_default: sel.by_default, steps, warnings, errors, subject: { ...subject, department_id: departmentId } };
}

/* ------------------------------------------------------------------ */
/* ダッシュボード用の集計                                               */
/* ------------------------------------------------------------------ */

/**
 * 自分の申請の状態別件数（9 状態すべてのキーを返す）と最新 5 件。
 * @param {object} ctx
 * @returns {{by_status: Object<string, number>, recent: object[]}}
 */
export function myReportsSummary(ctx) {
  const { db, user } = ctx;
  const byStatus = Object.fromEntries(REPORT_STATUSES.map((s) => [s, 0]));
  for (const row of db.all('SELECT status, COUNT(*) AS n FROM expense_reports WHERE applicant_id = ? GROUP BY status', user.id)) {
    if (row.status in byStatus) byStatus[row.status] = Number(row.n);
  }
  const recent = db.all(
    `SELECT r.id, r.report_no, r.title, r.total_amount, r.status, r.updated_at,
            CASE WHEN r.status = 'PENDING' THEN (SELECT t.step_name FROM approval_tasks t WHERE t.report_id = r.id AND t.round = r.round AND t.seq = r.current_step) ELSE NULL END AS current_step_name
       FROM expense_reports r WHERE r.applicant_id = ? ORDER BY r.updated_at DESC, r.id DESC LIMIT 5`, user.id)
    .map((x) => ({ ...x, current_step_name: x.current_step_name ?? null }));
  return { by_status: byStatus, recent };
}
