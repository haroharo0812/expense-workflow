/**
 * src/services/journals.js — 仕訳の業務ロジック（SPEC 5 章 支払要否・巻き戻し / 7 章 / 8 章 journals）
 *
 * 役割（すべて同期関数。第 1 引数は ctx = { db, tx, user, ip, now }）:
 *   pendingReports(ctx, query)        仕訳待ち（APPROVED）と支払待ち（JOURNALIZED かつ要支払）の申請
 *   preview(ctx, body)                テンプレート（保存済 or 未保存）で仕訳を生成し保存せずに返す（7.5）
 *   generate(ctx, body)               DRAFT 仕訳を保存（既存 DRAFT があれば 409 JOURNAL_DRAFT_EXISTS）
 *   list(ctx, query) / get(ctx, id)   一覧 / 詳細（lines 付き）
 *   update(ctx, id, body)             DRAFT の行編集（全置換・version 必須。行数は MAX_JOURNAL_LINES=1000 まで。生成結果にも同じ上限）
 *   confirm(ctx, id, body)            確定（採番・申請状態遷移・履歴。7.3）
 *   cancel(ctx, id, body)             確定取消（CONFIRMED のみ。PAYMENT_EXISTS）
 *   reverse(ctx, id, body)            反対仕訳（EXPORTED のみ）
 *   remove(ctx, id, body)             DRAFT の破棄
 *   exportCsv(ctx, body)              CSV 出力（7.4。20 列・BOM・CRLF・mark_exported・監査）
 *
 * 方針:
 *   - 申請の状態更新は expense_reports を直接 UPDATE する（B1 の services には依存しない）
 *   - 書込みはすべて ctx.tx() 内。監査は util.audit()。SQL はプレースホルダのみ（db.run/get/all が bind() を通す）
 *   - 422 の details は [{ path, field, message }]（path と field は同じ値。フロントはどちらでも読める）
 */

import { validateTemplate } from '../../public/js/shared/validators.mjs';
import { loadMasters } from '../api/masters.js';
import { generateJournal } from '../engines/journal.js';
import {
  HttpError, audit, csvText, fiscalYear, formatEntryNo, inRange, isDateStr, isInt, nextSequence, paginate, parseBool, parseJson,
} from '../util.js';

/* ------------------------------------------------------------------ */
/* 定数                                                                */
/* ------------------------------------------------------------------ */

export const JOURNAL_STATUSES = ['DRAFT', 'CONFIRMED', 'EXPORTED', 'CANCELLED', 'REVERSED'];
export const EXPORTABLE_STATUSES = ['CONFIRMED', 'EXPORTED'];
export const TAX_CALC_KINDS = ['SEPARATE', 'INCLUDED', 'NA'];
/** 1 伝票の仕訳行数の上限（PUT の編集と生成結果の双方に適用。申請明細 200 行 × NET + TAX + CR を十分に収める値。SPEC 7.3） */
export const MAX_JOURNAL_LINES = 1000;
export const CSV_COLUMNS = [
  '仕訳番号', '伝票日付', '行No', '貸借', '科目コード', '科目名', '補助科目コード', '部門コード', '部門名', '取引先',
  '税区分コード', '税率', '税額', '税計算区分', '金額', '摘要', '申請番号', '申請者', '伝票種別', 'インボイス登録番号',
];
const TAX_CALC_LABEL = { SEPARATE: '別記', INCLUDED: '内税', NA: '対象外' };
const REPORT_STATUS_LABEL = {
  DRAFT: '下書き', PENDING: '承認中', RETURNED: '差戻し', WITHDRAWN: '取下げ', REJECTED: '却下', CANCELLED: '取消',
  APPROVED: '承認済', JOURNALIZED: '仕訳済', PAID: '支払済',
};
const JOURNAL_STATUS_LABEL = { DRAFT: '下書き', CONFIRMED: '確定', EXPORTED: '出力済', CANCELLED: '取消', REVERSED: '反対仕訳済' };

/* ------------------------------------------------------------------ */
/* 共通ヘルパ                                                          */
/* ------------------------------------------------------------------ */

/**
 * 422 VALIDATION を組み立てる（details は [{path, field, message}]）。
 * @param {Array<{path: string, message: string}>} items
 * @param {string} [message]
 * @returns {HttpError}
 */
function validation(items, message = '入力内容に誤りがあります') {
  return new HttpError(422, 'VALIDATION', message, items.map((d) => ({ path: d.path, field: d.path, message: d.message })));
}

/**
 * 行オブジェクト（null prototype）を通常のオブジェクトにする。
 * @param {object|undefined} row
 * @returns {object|null}
 */
function plain(row) {
  return row ? { ...row } : null;
}

/**
 * 伝票種別の表示名（CSV 19 列目）。
 * @param {object} e journal_entries 行
 * @returns {'承認'|'支払'|'反対仕訳'}
 */
export function entryKindLabel(e) {
  if (e.reversal_of_id !== null && e.reversal_of_id !== undefined) return '反対仕訳';
  return e.event === 'PAYMENT' ? '支払' : '承認';
}

/**
 * 申請の支払要否（SPEC 5 章）: REIMBURSE 明細が 1 件以上あれば要支払。reimburse_amount は REIMBURSE 明細の GROSS 合計。
 * @param {object} db
 * @param {number} reportId
 * @returns {{requires_payment: number, reimburse_amount: number}}
 */
export function paymentInfo(db, reportId) {
  const r = db.get(
    `SELECT COUNT(*) AS n, COALESCE(SUM(l.amount), 0) AS total
       FROM expense_lines l JOIN payment_methods pm ON pm.id = l.payment_method_id
      WHERE l.report_id = ? AND pm.settlement_type = 'REIMBURSE'`, reportId);
  return { requires_payment: Number(r?.n ?? 0) > 0 ? 1 : 0, reimburse_amount: Number(r?.total ?? 0) };
}

/**
 * 申請ヘッダ（申請者名・部門付き）を取得する。
 * @param {object} db
 * @param {number} reportId
 * @returns {object|null}
 */
function loadReport(db, reportId) {
  return plain(db.get(
    `SELECT r.*, u.name AS applicant_name, u.department_id AS applicant_department_id,
            d.code AS department_code, d.name AS department_name
       FROM expense_reports r
       JOIN users u ON u.id = r.applicant_id
       LEFT JOIN departments d ON d.id = r.department_id
      WHERE r.id = ?`, reportId));
}

/**
 * 申請明細（エンジン入力の形: 名称・科目・settlement_type 付き）を取得する。
 * @param {object} db
 * @param {number} reportId
 * @returns {object[]}
 */
export function loadReportLines(db, reportId) {
  return db.all(
    `SELECT l.*, c.code AS category_code, c.name AS category_name, c.account_code AS category_account_code,
            pm.code AS payment_method_code, pm.name AS payment_method_name,
            pm.credit_account_code AS payment_method_credit_account_code, pm.settlement_type AS payment_method_settlement_type,
            t.name AS tax_code_name, t.rate AS tax_rate, t.tax_account_code,
            d.code AS department_code, d.name AS department_name
       FROM expense_lines l
       JOIN expense_categories c ON c.id = l.category_id
       JOIN payment_methods pm ON pm.id = l.payment_method_id
       JOIN tax_codes t ON t.code = l.tax_code
       LEFT JOIN departments d ON d.id = l.department_id
      WHERE l.report_id = ? ORDER BY l.seq`, reportId).map(plain);
}

/**
 * エンジンへ渡すマスタ（名称スナップショット用。無効行も含める）。
 * @param {object} db
 * @returns {object}
 */
function engineMasters(db) {
  return {
    accounts: db.all('SELECT code, name, kind, is_active FROM accounts').map(plain),
    departments: db.all('SELECT id, code, name, parent_id, is_active FROM departments').map(plain),
    tax_codes: db.all('SELECT code, name, rate, deductible_rate, tax_account_code, is_active FROM tax_codes').map(plain),
    users: db.all('SELECT id, name, department_id FROM users').map(plain),
  };
}

/**
 * 申請の要約（API 応答の report 部）。
 * @param {object} r loadReport の結果
 * @param {{requires_payment: number, reimburse_amount: number}} pay
 * @returns {object}
 */
function reportSummary(r, pay) {
  return {
    id: r.id, report_no: r.report_no, title: r.title, status: r.status, status_label: REPORT_STATUS_LABEL[r.status] ?? r.status,
    applicant_id: r.applicant_id, applicant_name: r.applicant_name,
    department_id: r.department_id, department_code: r.department_code ?? null, department_name: r.department_name ?? null,
    total_amount: r.total_amount, total_tax: r.total_tax, round: r.round,
    submitted_at: r.submitted_at, decided_at: r.decided_at, journalized_at: r.journalized_at, paid_at: r.paid_at,
    version: r.version, requires_payment: pay.requires_payment, reimburse_amount: pay.reimburse_amount,
  };
}

/**
 * 申請を取得し、無ければ 404。
 * @param {object} db
 * @param {number} reportId
 * @returns {object}
 */
function requireReport(db, reportId) {
  const r = loadReport(db, reportId);
  if (!r) throw new HttpError(404, 'NOT_FOUND', '申請が見つかりません');
  return r;
}

/**
 * 仕訳を取得し、無ければ 404。
 * @param {object} db
 * @param {number} id
 * @returns {object}
 */
function requireEntry(db, id) {
  const e = plain(db.get('SELECT * FROM journal_entries WHERE id = ?', id));
  if (!e) throw new HttpError(404, 'NOT_FOUND', '仕訳が見つかりません');
  return e;
}

/**
 * 楽観ロック検査。
 * @param {object} row 現在行（version 列）
 * @param {*} version クライアント送信値
 */
function checkVersion(row, version) {
  if (!isInt(version)) throw validation([{ path: 'version', message: 'version は整数で指定してください' }]);
  if (Number(row.version) !== version) {
    throw new HttpError(409, 'STALE_VERSION', '他の操作で更新されています。再読込してください', { current_version: Number(row.version) });
  }
}

/**
 * 承認履歴を 1 行追加する（round は申請の現在 round、seq は NULL）。
 * @param {object} ctx
 * @param {object} report
 * @param {string} action
 * @param {string|null} comment
 * @param {object|null} detail
 */
function addHistory(ctx, report, action, comment, detail) {
  ctx.db.run(
    `INSERT INTO approval_history(report_id, round, seq, action, actor_id, on_behalf, on_behalf_of_user_id, comment, detail_json, created_at)
     VALUES (?, ?, NULL, ?, ?, 0, NULL, ?, ?, ?)`,
    report.id, report.round ?? 0, action, ctx.user?.id ?? null, comment, detail ? JSON.stringify(detail) : null, ctx.now);
}

/**
 * 申請の状態を更新する（version +1、updated_at）。
 * @param {object} ctx
 * @param {number} reportId
 * @param {object} fields { status, journalized_at?, paid_at? } 指定したキーのみ更新
 */
function updateReportStatus(ctx, reportId, fields) {
  const sets = ['status = ?', 'version = version + 1', 'updated_at = ?'];
  const params = [fields.status, ctx.now];
  if ('journalized_at' in fields) { sets.push('journalized_at = ?'); params.push(fields.journalized_at); }
  if ('paid_at' in fields) { sets.push('paid_at = ?'); params.push(fields.paid_at); }
  params.push(reportId);
  ctx.db.run(`UPDATE expense_reports SET ${sets.join(', ')} WHERE id = ?`, ...params);
}

/**
 * 仕訳テンプレートを取得（有効のみ）し、無ければ 422。
 * @param {object} db
 * @param {*} templateId
 * @returns {object}
 */
function requireTemplate(db, templateId) {
  if (!isInt(templateId) || templateId <= 0) throw validation([{ path: 'template_id', message: 'テンプレートを選択してください' }]);
  const t = plain(db.get('SELECT * FROM journal_templates WHERE id = ?', templateId));
  if (!t) throw validation([{ path: 'template_id', message: '仕訳テンプレートが見つかりません' }]);
  if (Number(t.is_active) !== 1) throw validation([{ path: 'template_id', message: `仕訳テンプレート ${t.name} は無効化されています` }]);
  return t;
}

/**
 * エンジン結果の失敗を HttpError に変換する（NO_TARGET_LINES / JOURNAL_UNBALANCED / TAX_ACCOUNT_MISSING → 422）。
 * @param {{code: string, message: string, details: *}} error
 * @returns {HttpError}
 */
function engineError(error) {
  return new HttpError(422, error.code, error.message, error.details ?? []);
}

/**
 * エンジンの行を journal_lines へ INSERT する。
 * @param {object} db
 * @param {number} entryId
 * @param {object[]} lines
 */
function insertLines(db, entryId, lines) {
  for (const l of lines) {
    db.run(
      `INSERT INTO journal_lines(entry_id, seq, side, account_code, account_name, department_id, department_code, department_name,
                                 partner_user_id, partner_name, tax_code, tax_rate, tax_amount, tax_calc_kind, amount, description, source_line_ids_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      entryId, l.seq, l.side, l.account_code, l.account_name ?? null, l.department_id ?? null, l.department_code ?? null, l.department_name ?? null,
      l.partner_user_id ?? null, l.partner_name ?? null, l.tax_code ?? null, l.tax_rate ?? null, l.tax_amount ?? 0, l.tax_calc_kind ?? 'NA',
      l.amount, l.description ?? null, JSON.stringify(l.source_line_ids ?? []));
  }
}

/**
 * journal_lines の行を API 形に整える。
 * @param {object} row
 * @returns {object}
 */
function lineOut(row) {
  const l = plain(row);
  l.source_line_ids = parseJson(l.source_line_ids_json, []);
  delete l.source_line_ids_json;
  return l;
}

/**
 * 有効仕訳（DRAFT / CONFIRMED / EXPORTED、反対仕訳を除く）を 申請×event で探す。
 * @param {object} db
 * @param {number} reportId
 * @param {string} event
 * @returns {object|null}
 */
function findActiveEntry(db, reportId, event) {
  return plain(db.get(
    `SELECT * FROM journal_entries
      WHERE report_id = ? AND event = ? AND status IN ('DRAFT','CONFIRMED','EXPORTED') AND reversal_of_id IS NULL`, reportId, event));
}

/**
 * 同申請に CANCELLED / REVERSED 以外の PAYMENT 仕訳（反対仕訳を除く）があれば 409 PAYMENT_EXISTS。
 * @param {object} db
 * @param {number} reportId
 */
function assertNoActivePayment(db, reportId) {
  const p = plain(db.get(
    `SELECT id, entry_no, status FROM journal_entries
      WHERE report_id = ? AND event = 'PAYMENT' AND status NOT IN ('CANCELLED','REVERSED') AND reversal_of_id IS NULL`, reportId));
  if (p) {
    throw new HttpError(409, 'PAYMENT_EXISTS',
      `支払仕訳 ${p.entry_no ?? `(下書き #${p.id})`} が存在します。先に支払仕訳を取り消してください`,
      { entry_id: p.id, entry_no: p.entry_no, status: p.status });
  }
}

/* ------------------------------------------------------------------ */
/* 仕訳待ち・支払待ち                                                   */
/* ------------------------------------------------------------------ */

/**
 * 仕訳待ち（APPROVED → event=APPROVAL）と支払待ち（JOURNALIZED かつ requires_payment=1 → event=PAYMENT）の申請。
 * query.kind = 'journal' | 'payment'（省略時は両方）。各行に draft_entry_id（下書きあり #id）。
 * @param {object} ctx
 * @param {object} [query]
 * @returns {{items: object[], total: number}}
 */
export function pendingReports(ctx, query = {}) {
  const { db } = ctx;
  const kind = query.kind ?? null;
  const base = `SELECT r.id, r.report_no, r.title, r.status, r.total_amount, r.total_tax, r.round, r.version,
                       r.applicant_id, u.name AS applicant_name, r.department_id, d.code AS department_code, d.name AS department_name,
                       r.submitted_at, r.decided_at, r.journalized_at,
                       (SELECT COALESCE(SUM(l.amount), 0) FROM expense_lines l JOIN payment_methods pm ON pm.id = l.payment_method_id
                         WHERE l.report_id = r.id AND pm.settlement_type = 'REIMBURSE') AS reimburse_amount,
                       (SELECT je.id FROM journal_entries je WHERE je.report_id = r.id AND je.event = ? AND je.status = 'DRAFT' AND je.reversal_of_id IS NULL) AS draft_entry_id
                  FROM expense_reports r JOIN users u ON u.id = r.applicant_id LEFT JOIN departments d ON d.id = r.department_id
                 WHERE r.status = ? ORDER BY COALESCE(r.decided_at, r.submitted_at), r.id`;
  let items = [];
  if (kind === null || kind === 'journal') {
    items.push(...db.all(base, 'APPROVAL', 'APPROVED').map((r) => ({ ...plain(r), event: 'APPROVAL', kind: 'journal' })));
  }
  if (kind === null || kind === 'payment') {
    items.push(...db.all(base, 'PAYMENT', 'JOURNALIZED').map((r) => ({ ...plain(r), event: 'PAYMENT', kind: 'payment' }))
      .filter((r) => Number(r.reimburse_amount) > 0));
  }
  items = items.map((r) => ({
    ...r,
    reimburse_amount: Number(r.reimburse_amount),
    requires_payment: Number(r.reimburse_amount) > 0 ? 1 : 0,
    draft_entry_id: r.draft_entry_id ?? null,
    days_elapsed: daysBetween(r.event === 'APPROVAL' ? (r.decided_at ?? r.submitted_at) : r.journalized_at, ctx.now),
  }));
  const total = items.length;
  const { limit, offset } = paginate(query);
  return { items: items.slice(offset, offset + limit), total };
}

/**
 * 仕訳テンプレート一覧（経理向け。仕訳作成モーダルの選択肢用。I0 追加）。
 *   query.event = 'APPROVAL' | 'PAYMENT'（省略時は全件）、query.is_active = '1'（既定・有効のみ）| '0' | 'all'
 *   応答: { items: [{ id, code, name, event, tax_mode, entry_date_source, description_template, lines_json(パース済み), is_default, is_active, updated_at }], total }
 * @param {object} ctx
 * @param {object} [query]
 * @returns {{items: object[], total: number}}
 */
export function templates(ctx, query = {}) {
  const { db } = ctx;
  const where = [];
  const params = [];
  if (query.event !== undefined && query.event !== '') {
    if (!['APPROVAL', 'PAYMENT'].includes(query.event)) throw validation([{ path: 'event', message: 'event は APPROVAL / PAYMENT です' }]);
    where.push('event = ?'); params.push(query.event);
  }
  const isActive = query.is_active === undefined || query.is_active === null || query.is_active === '' ? '1' : String(query.is_active);
  if (isActive !== 'all') { where.push('is_active = ?'); params.push(isActive === '0' ? 0 : 1); }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const items = db.all(
    `SELECT id, code, name, event, tax_mode, entry_date_source, description_template, lines_json, is_default, is_active, updated_at
       FROM journal_templates ${whereSql} ORDER BY event, is_default DESC, code`, ...params)
    .map((row) => { const t = plain(row); t.lines_json = parseJson(t.lines_json, []); return t; });
  return { items, total: items.length };
}

/**
 * 日数差（切り捨て。不明なら null）。
 * @param {string|null} from
 * @param {string} to
 * @returns {number|null}
 */
function daysBetween(from, to) {
  const a = Date.parse(from ?? ''); const b = Date.parse(to ?? '');
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((b - a) / 86400000));
}

/* ------------------------------------------------------------------ */
/* プレビュー・生成                                                     */
/* ------------------------------------------------------------------ */

/**
 * 生成入力を組み立て、エンジンを実行する（共通部）。
 * @param {object} ctx
 * @param {object} report
 * @param {object} template
 * @param {string|undefined} entryDate
 * @returns {{result: object, lines: object[], pay: object}}
 */
function runEngine(ctx, report, template, entryDate) {
  const { db } = ctx;
  const lines = loadReportLines(db, report.id);
  const pay = paymentInfo(db, report.id);
  const result = generateJournal({
    report,
    lines,
    template,
    masters: engineMasters(db),
    applicant: { id: report.applicant_id, name: report.applicant_name, department_id: report.applicant_department_id },
    entryDate,
    now: ctx.now,
  });
  if (result.ok && result.lines.length > MAX_JOURNAL_LINES) {
    throw validation([{ path: 'template', message: `生成された仕訳行が ${MAX_JOURNAL_LINES} 行を超えます（${result.lines.length} 行）。テンプレートの行ルール（group_by）を見直してください` }],
      `仕訳行は ${MAX_JOURNAL_LINES} 行までです`);
  }
  return { result, lines, pay };
}

/**
 * entry_date の入力検査（任意。指定時は日付形式）。
 * @param {*} v
 * @returns {string|undefined}
 */
function optionalEntryDate(v) {
  if (v === undefined || v === null || v === '') return undefined;
  if (!isDateStr(v)) throw validation([{ path: 'entry_date', message: '計上日は YYYY-MM-DD 形式で指定してください' }]);
  return v;
}

/**
 * プレビュー（保存しない。SPEC 7.5）。template 指定時は未保存定義を validateTemplate で検証してから評価する。
 * 生成失敗（NO_TARGET_LINES / JOURNAL_UNBALANCED / TAX_ACCOUNT_MISSING）は 422 で details にヒントと生成行を含む。
 * @param {object} ctx
 * @param {{report_id: number, template_id?: number, template?: object, entry_date?: string}} body
 * @returns {object}
 */
export function preview(ctx, body = {}) {
  const { db } = ctx;
  if (!isInt(body.report_id) || body.report_id <= 0) throw validation([{ path: 'report_id', message: '申請を選択してください' }]);
  const report = requireReport(db, body.report_id);
  const entryDate = optionalEntryDate(body.entry_date);

  let template;
  let templateInfo;
  let warnings = [];
  if (body.template && typeof body.template === 'object') {
    const v = validateTemplate(body.template, loadMasters(db));
    if (!v.ok) throw new HttpError(422, 'VALIDATION', 'テンプレート定義に誤りがあります', v.errors.map((e) => ({ path: `template.${e.path}`, field: `template.${e.path}`, message: e.message })));
    warnings = v.warnings;
    template = body.template;
    templateInfo = { id: null, code: body.template.code ?? null, name: body.template.name ?? '(未保存)', event: template.event, tax_mode: template.tax_mode, entry_date_source: template.entry_date_source };
  } else {
    template = requireTemplate(db, body.template_id);
    templateInfo = { id: template.id, code: template.code, name: template.name, event: template.event, tax_mode: template.tax_mode, entry_date_source: template.entry_date_source };
  }

  const { result, pay } = runEngine(ctx, report, template, entryDate);
  if (!result.ok) throw engineError(result.error);
  return {
    ok: true,
    report: reportSummary(report, pay),
    template: templateInfo,
    entry: result.entry,
    lines: result.lines,
    totals: { debit: result.entry.total_debit, credit: result.entry.total_credit, difference: result.entry.total_debit - result.entry.total_credit },
    warnings,
  };
}

/**
 * 仕訳を生成して DRAFT で保存する。
 *   - 申請 APPROVED → APPROVAL テンプレート、JOURNALIZED（要支払）→ PAYMENT テンプレート。それ以外は 409 STATE_CHANGED
 *   - 既存 DRAFT があれば 409 JOURNAL_DRAFT_EXISTS（details.entry_id）
 * @param {object} ctx
 * @param {{report_id: number, template_id: number, entry_date?: string}} body
 * @returns {object} get() の形
 */
export function generate(ctx, body = {}) {
  const { db, tx } = ctx;
  if (!isInt(body.report_id) || body.report_id <= 0) throw validation([{ path: 'report_id', message: '申請を選択してください' }]);
  const entryDate = optionalEntryDate(body.entry_date);
  return tx(() => {
    const report = requireReport(db, body.report_id);
    const template = requireTemplate(db, body.template_id);
    const pay = paymentInfo(db, report.id);

    const expectedEvent = report.status === 'APPROVED' ? 'APPROVAL' : report.status === 'JOURNALIZED' ? 'PAYMENT' : null;
    if (!expectedEvent) {
      throw new HttpError(409, 'STATE_CHANGED', `申請の状態が仕訳対象ではありません（現在: ${REPORT_STATUS_LABEL[report.status] ?? report.status}）`, { status: report.status });
    }
    if (expectedEvent === 'PAYMENT' && !pay.requires_payment) {
      throw new HttpError(409, 'STATE_CHANGED', 'この申請は支払不要（立替払いの明細なし）のため支払仕訳は作成できません', { status: report.status });
    }
    if (template.event !== expectedEvent) {
      throw validation([{ path: 'template_id', message: expectedEvent === 'APPROVAL'
        ? '承認済の申請には承認仕訳（APPROVAL）のテンプレートを選択してください'
        : '仕訳済の申請には支払仕訳（PAYMENT）のテンプレートを選択してください' }]);
    }
    const existing = findActiveEntry(db, report.id, expectedEvent);
    if (existing) {
      if (existing.status === 'DRAFT') {
        throw new HttpError(409, 'JOURNAL_DRAFT_EXISTS', `この申請には下書きの仕訳（#${existing.id}）があります。下書きを開くか破棄してください`, { entry_id: existing.id });
      }
      throw new HttpError(409, 'STATE_CHANGED', `この申請には確定済の仕訳 ${existing.entry_no ?? ''} があります`, { entry_id: existing.id, status: existing.status });
    }

    const { result } = runEngine(ctx, report, template, entryDate);
    if (!result.ok) throw engineError(result.error);

    const r = db.run(
      `INSERT INTO journal_entries(entry_no, report_id, template_id, event, entry_date, description, status, total_debit, total_credit,
                                   reversal_of_id, reversed_by_id, created_by, created_at, version)
       VALUES (NULL, ?, ?, ?, ?, ?, 'DRAFT', ?, ?, NULL, NULL, ?, ?, 1)`,
      report.id, template.id, template.event, result.entry.entry_date, result.entry.description,
      result.entry.total_debit, result.entry.total_credit, ctx.user?.id ?? null, ctx.now);
    const entryId = Number(r.lastInsertRowid);
    insertLines(db, entryId, result.lines);
    audit(ctx, 'JOURNAL_GENERATE', 'journal_entries', entryId, { report_id: report.id, report_no: report.report_no, template_id: template.id, template_code: template.code, event: template.event, line_count: result.lines.length });
    return get(ctx, entryId);
  });
}

/* ------------------------------------------------------------------ */
/* 一覧・詳細                                                          */
/* ------------------------------------------------------------------ */

/**
 * 仕訳一覧。query: status（カンマ区切り可）/ from / to（entry_date）/ event / report_id / q / limit / offset。
 * @param {object} ctx
 * @param {object} [query]
 * @returns {{items: object[], total: number}}
 */
export function list(ctx, query = {}) {
  const { db } = ctx;
  const where = [];
  const params = [];
  if (query.status) {
    const sts = String(query.status).split(',').map((s) => s.trim()).filter(Boolean);
    const bad = sts.filter((s) => !JOURNAL_STATUSES.includes(s));
    if (bad.length) throw validation([{ path: 'status', message: `status が不正です: ${bad.join(', ')}` }]);
    if (sts.length) { where.push(`je.status IN (${sts.map(() => '?').join(',')})`); params.push(...sts); }
  }
  if (query.from) { if (!isDateStr(query.from)) throw validation([{ path: 'from', message: 'from は YYYY-MM-DD 形式です' }]); where.push('je.entry_date >= ?'); params.push(query.from); }
  if (query.to) { if (!isDateStr(query.to)) throw validation([{ path: 'to', message: 'to は YYYY-MM-DD 形式です' }]); where.push('je.entry_date <= ?'); params.push(query.to); }
  if (query.event) { if (!['APPROVAL', 'PAYMENT'].includes(query.event)) throw validation([{ path: 'event', message: 'event は APPROVAL / PAYMENT です' }]); where.push('je.event = ?'); params.push(query.event); }
  if (query.report_id) { const rid = Number(query.report_id); if (!Number.isInteger(rid) || rid <= 0) throw validation([{ path: 'report_id', message: 'report_id が不正です' }]); where.push('je.report_id = ?'); params.push(rid); }
  if (query.q) {
    const like = `%${String(query.q).replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    where.push(`(je.entry_no LIKE ? ESCAPE '\\' OR r.report_no LIKE ? ESCAPE '\\' OR r.title LIKE ? ESCAPE '\\' OR je.description LIKE ? ESCAPE '\\' OR u.name LIKE ? ESCAPE '\\')`);
    params.push(like, like, like, like, like);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const fromSql = `FROM journal_entries je
                    JOIN expense_reports r ON r.id = je.report_id
                    JOIN users u ON u.id = r.applicant_id
                    LEFT JOIN journal_templates t ON t.id = je.template_id`;
  const total = Number(db.get(`SELECT COUNT(*) AS n ${fromSql} ${whereSql}`, ...params).n);
  const { limit, offset } = paginate(query);
  const items = db.all(
    `SELECT je.*, r.report_no, r.title, r.status AS report_status, r.applicant_id, u.name AS applicant_name,
            t.code AS template_code, t.name AS template_name,
            (SELECT COUNT(*) FROM journal_lines jl WHERE jl.entry_id = je.id) AS line_count
       ${fromSql} ${whereSql}
      ORDER BY je.entry_date DESC, je.id DESC LIMIT ? OFFSET ?`, ...params, limit, offset)
    .map((row) => { const e = plain(row); e.kind = entryKindLabel(e); e.status_label = JOURNAL_STATUS_LABEL[e.status] ?? e.status; return e; });
  return { items, total };
}

/**
 * 仕訳詳細（lines・申請要約・テンプレート・反対仕訳リンク付き）。
 * @param {object} ctx
 * @param {number} id
 * @returns {object}
 */
export function get(ctx, id) {
  const { db } = ctx;
  const e = plain(db.get(
    `SELECT je.*, cu.name AS created_by_name, fu.name AS confirmed_by_name, xu.name AS cancelled_by_name,
            t.code AS template_code, t.name AS template_name
       FROM journal_entries je
       LEFT JOIN users cu ON cu.id = je.created_by
       LEFT JOIN users fu ON fu.id = je.confirmed_by
       LEFT JOIN users xu ON xu.id = je.cancelled_by
       LEFT JOIN journal_templates t ON t.id = je.template_id
      WHERE je.id = ?`, id));
  if (!e) throw new HttpError(404, 'NOT_FOUND', '仕訳が見つかりません');
  const report = requireReport(db, e.report_id);
  const pay = paymentInfo(db, e.report_id);
  const lines = db.all('SELECT * FROM journal_lines WHERE entry_id = ? ORDER BY seq', id).map(lineOut);
  const link = (eid) => (eid === null || eid === undefined ? null : plain(db.get('SELECT id, entry_no, status FROM journal_entries WHERE id = ?', eid)));
  const { template_code: templateCode, template_name: templateName, ...rest } = e;
  return {
    ...rest,
    kind: entryKindLabel(e),
    status_label: JOURNAL_STATUS_LABEL[e.status] ?? e.status,
    template: e.template_id === null ? null : { id: e.template_id, code: templateCode, name: templateName },
    report: reportSummary(report, pay),
    reversal_of: link(e.reversal_of_id),
    reversed_by: link(e.reversed_by_id),
    lines,
    totals: { debit: e.total_debit, credit: e.total_credit, difference: e.total_debit - e.total_credit },
  };
}

/* ------------------------------------------------------------------ */
/* 行編集                                                              */
/* ------------------------------------------------------------------ */

/**
 * PUT 用の行入力を検証し、スナップショット名称を解決して INSERT 可能な形にする。
 * @param {object} db
 * @param {object[]} inputLines
 * @returns {object[]}
 */
function normalizeInputLines(db, inputLines) {
  if (!Array.isArray(inputLines)) throw validation([{ path: 'lines', message: 'lines は配列で指定してください' }]);
  if (inputLines.length > MAX_JOURNAL_LINES) throw validation([{ path: 'lines', message: `仕訳行は ${MAX_JOURNAL_LINES} 行までです` }]);
  const errors = [];
  const out = [];
  const accounts = new Map(db.all('SELECT code, name, is_active FROM accounts').map((a) => [String(a.code), plain(a)]));
  const departments = new Map(db.all('SELECT id, code, name FROM departments').map((d) => [Number(d.id), plain(d)]));
  const taxCodes = new Map(db.all('SELECT code, name, rate FROM tax_codes').map((t) => [String(t.code), plain(t)]));
  const users = new Map(db.all('SELECT id, name FROM users').map((u) => [Number(u.id), plain(u)]));
  // 仮払消費税科目（tax_codes.tax_account_code）の行は tax_calc_kind 省略時に NA（対象外）とする（エンジンの TAX 行と同じ。SPEC 7.2 / 7.4）
  const taxAccounts = new Set(db.all('SELECT DISTINCT tax_account_code FROM tax_codes WHERE tax_account_code IS NOT NULL').map((t) => String(t.tax_account_code)));

  inputLines.forEach((l, i) => {
    const p = (k) => `lines[${i}].${k}`;
    if (!l || typeof l !== 'object') { errors.push({ path: `lines[${i}]`, message: '行がオブジェクトではありません' }); return; }
    const row = {};
    if (!['DR', 'CR'].includes(l.side)) errors.push({ path: p('side'), message: '貸借は DR / CR のいずれかです' });
    row.side = l.side;
    const acc = accounts.get(String(l.account_code ?? ''));
    if (!acc) errors.push({ path: p('account_code'), message: '科目コードが存在しません' });
    else if (Number(acc.is_active) !== 1) errors.push({ path: p('account_code'), message: `科目 ${acc.code} ${acc.name} は無効化されています` });
    row.account_code = l.account_code ?? null;
    row.account_name = acc?.name ?? null;
    if (l.department_id === null || l.department_id === undefined || l.department_id === '') {
      row.department_id = null; row.department_code = null; row.department_name = null;
    } else {
      const d = departments.get(Number(l.department_id));
      if (!isInt(l.department_id) || !d) errors.push({ path: p('department_id'), message: '部門が存在しません' });
      row.department_id = d ? d.id : null; row.department_code = d?.code ?? null; row.department_name = d?.name ?? null;
    }
    if (l.partner_user_id === null || l.partner_user_id === undefined || l.partner_user_id === '') {
      row.partner_user_id = null;
      row.partner_name = typeof l.partner_name === 'string' && l.partner_name.trim() !== '' ? l.partner_name.trim().slice(0, 100) : null;
    } else {
      const u = users.get(Number(l.partner_user_id));
      if (!isInt(l.partner_user_id) || !u) errors.push({ path: p('partner_user_id'), message: '相手先ユーザーが存在しません' });
      row.partner_user_id = u ? u.id : null;
      row.partner_name = typeof l.partner_name === 'string' && l.partner_name.trim() !== '' ? l.partner_name.trim().slice(0, 100) : (u?.name ?? null);
    }
    if (l.tax_code === null || l.tax_code === undefined || l.tax_code === '') {
      row.tax_code = null; row.tax_rate = null;
    } else {
      const t = taxCodes.get(String(l.tax_code));
      if (!t) errors.push({ path: p('tax_code'), message: '税区分が存在しません' });
      row.tax_code = t ? t.code : null; row.tax_rate = t ? Number(t.rate) : null;
    }
    if (!inRange(l.amount, 1, 99999999)) errors.push({ path: p('amount'), message: '金額は 1〜99,999,999 の整数です' });
    row.amount = l.amount;
    const taxAmount = l.tax_amount === undefined || l.tax_amount === null || l.tax_amount === '' ? 0 : l.tax_amount;
    if (!isInt(taxAmount) || taxAmount < 0 || (isInt(l.amount) && taxAmount > l.amount)) errors.push({ path: p('tax_amount'), message: '税額は 0 以上かつ金額以下の整数です' });
    row.tax_amount = isInt(taxAmount) ? taxAmount : 0;
    if (l.tax_calc_kind === undefined || l.tax_calc_kind === null || l.tax_calc_kind === '') {
      // 既定: 税区分なし → NA、仮払消費税科目 → NA、税額 > 0 → INCLUDED（内税）、他 → SEPARATE（別記）
      row.tax_calc_kind = !row.tax_code ? 'NA' : taxAccounts.has(String(row.account_code)) ? 'NA' : (row.tax_amount > 0 ? 'INCLUDED' : 'SEPARATE');
    } else if (!TAX_CALC_KINDS.includes(l.tax_calc_kind)) {
      errors.push({ path: p('tax_calc_kind'), message: '税計算区分は SEPARATE / INCLUDED / NA のいずれかです' });
    } else row.tax_calc_kind = l.tax_calc_kind;
    if (l.description !== undefined && l.description !== null && typeof l.description !== 'string') errors.push({ path: p('description'), message: '摘要は文字列です' });
    row.description = typeof l.description === 'string' ? l.description.trim().slice(0, 200) : null;
    const src = l.source_line_ids ?? [];
    if (!Array.isArray(src) || !src.every((x) => isInt(x))) errors.push({ path: p('source_line_ids'), message: 'source_line_ids は整数の配列です' });
    row.source_line_ids = Array.isArray(src) ? src.filter((x) => isInt(x)) : [];
    row.seq = i + 1;
    out.push(row);
  });
  if (errors.length) throw validation(errors);
  return out;
}

/**
 * DRAFT 仕訳の編集（全置換）。{version, entry_date, description, lines}。
 * @param {object} ctx
 * @param {number} id
 * @param {object} body
 * @returns {object} get() の形
 */
export function update(ctx, id, body = {}) {
  const { db, tx } = ctx;
  return tx(() => {
    const e = requireEntry(db, id);
    if (e.status !== 'DRAFT') throw new HttpError(409, 'STATE_CHANGED', `下書き以外の仕訳は編集できません（現在: ${JOURNAL_STATUS_LABEL[e.status] ?? e.status}）`, { status: e.status });
    checkVersion(e, body.version);
    const errors = [];
    const entryDate = body.entry_date === undefined ? e.entry_date : body.entry_date;
    if (!isDateStr(entryDate)) errors.push({ path: 'entry_date', message: '計上日は YYYY-MM-DD 形式で指定してください' });
    const description = body.description === undefined ? e.description : body.description;
    if (description !== null && typeof description !== 'string') errors.push({ path: 'description', message: '摘要は文字列です' });
    if (typeof description === 'string' && description.length > 200) errors.push({ path: 'description', message: '摘要は 200 文字以内です' });
    if (errors.length) throw validation(errors);
    const lines = body.lines === undefined
      ? db.all('SELECT * FROM journal_lines WHERE entry_id = ? ORDER BY seq', id).map(lineOut)
      : normalizeInputLines(db, body.lines);
    const totalDebit = lines.filter((l) => l.side === 'DR').reduce((s, l) => s + Number(l.amount), 0);
    const totalCredit = lines.filter((l) => l.side === 'CR').reduce((s, l) => s + Number(l.amount), 0);

    db.run('DELETE FROM journal_lines WHERE entry_id = ?', id);
    insertLines(db, id, lines.map((l, i) => ({ ...l, seq: i + 1 })));
    db.run(
      `UPDATE journal_entries SET entry_date = ?, description = ?, total_debit = ?, total_credit = ?, version = version + 1 WHERE id = ?`,
      entryDate, typeof description === 'string' ? description.trim() : null, totalDebit, totalCredit, id);
    audit(ctx, 'JOURNAL_UPDATE', 'journal_entries', id, { line_count: lines.length, total_debit: totalDebit, total_credit: totalCredit });
    return get(ctx, id);
  });
}

/* ------------------------------------------------------------------ */
/* 確定・取消・反対仕訳・破棄                                            */
/* ------------------------------------------------------------------ */

/**
 * 年度開始月（app_settings.fiscal_year_start_month。既定 4）。
 * @param {object} db
 * @returns {number}
 */
function fiscalStartMonth(db) {
  const r = db.get("SELECT value FROM app_settings WHERE key = 'fiscal_year_start_month'");
  const n = Number(r?.value ?? 4);
  return Number.isInteger(n) && n >= 1 && n <= 12 ? n : 4;
}

/**
 * entry_no を採番する（同一 tx 内）。
 * @param {object} db
 * @param {string} entryDate
 * @returns {string}
 */
function issueEntryNo(db, entryDate) {
  const fy = fiscalYear(entryDate, fiscalStartMonth(db));
  return formatEntryNo(fy, nextSequence(db, `entry_no:${fy}`));
}

/**
 * 仕訳確定に伴う申請の状態遷移（SPEC 7.3 / 5 章）。
 *   APPROVAL: APPROVED → JOURNALIZED（履歴 JOURNALIZE）。支払要否なしなら同 tx で PAID（履歴 AUTO_PAID）
 *   PAYMENT : JOURNALIZED かつ要支払 → PAID（履歴 PAY）
 * @param {object} ctx
 * @param {object} entry 確定した仕訳（entry_no 設定済）
 * @param {object} report
 * @returns {string} 遷移後の申請状態
 */
function advanceReport(ctx, entry, report) {
  const pay = paymentInfo(ctx.db, report.id);
  const detail = { entry_id: entry.id, entry_no: entry.entry_no, entry_date: entry.entry_date };
  if (entry.event === 'APPROVAL') {
    if (report.status !== 'APPROVED') {
      throw new HttpError(409, 'STATE_CHANGED', `申請が承認済ではありません（現在: ${REPORT_STATUS_LABEL[report.status] ?? report.status}）`, { status: report.status });
    }
    if (pay.requires_payment) {
      updateReportStatus(ctx, report.id, { status: 'JOURNALIZED', journalized_at: ctx.now });
      addHistory(ctx, report, 'JOURNALIZE', null, detail);
      return 'JOURNALIZED';
    }
    updateReportStatus(ctx, report.id, { status: 'PAID', journalized_at: ctx.now, paid_at: ctx.now });
    addHistory(ctx, report, 'JOURNALIZE', null, detail);
    addHistory(ctx, report, 'AUTO_PAID', '支払不要（立替払いの明細なし）', detail);
    return 'PAID';
  }
  // PAYMENT
  if (report.status !== 'JOURNALIZED') {
    throw new HttpError(409, 'STATE_CHANGED', `申請が仕訳済ではありません（現在: ${REPORT_STATUS_LABEL[report.status] ?? report.status}）`, { status: report.status });
  }
  if (!pay.requires_payment) throw new HttpError(409, 'STATE_CHANGED', 'この申請は支払不要のため支払仕訳は確定できません', { status: report.status });
  updateReportStatus(ctx, report.id, { status: 'PAID', paid_at: ctx.now });
  addHistory(ctx, report, 'PAY', null, detail);
  return 'PAID';
}

/**
 * 確定取消・反対仕訳に伴う申請の巻き戻し（SPEC 5 章 / 7.3）。
 *   APPROVAL: JOURNALIZED / PAID(AUTO_PAID) → APPROVED（journalized_at = paid_at = NULL）。PAYMENT 仕訳が残っていれば PAYMENT_EXISTS
 *   PAYMENT : PAID → JOURNALIZED（paid_at = NULL）
 * @param {object} ctx
 * @param {object} entry
 * @param {object} report
 * @param {'CANCEL_JOURNAL'|'REVERSE_JOURNAL'} action
 * @param {string} reason
 * @param {object} [extraDetail]
 * @returns {string} 遷移後の申請状態
 */
function rollbackReport(ctx, entry, report, action, reason, extraDetail = {}) {
  const detail = { entry_id: entry.id, entry_no: entry.entry_no, reason, ...extraDetail };
  if (entry.event === 'APPROVAL') {
    assertNoActivePayment(ctx.db, report.id);
    if (!['JOURNALIZED', 'PAID'].includes(report.status)) {
      throw new HttpError(409, 'STATE_CHANGED', `申請の状態が仕訳済/支払済ではありません（現在: ${REPORT_STATUS_LABEL[report.status] ?? report.status}）`, { status: report.status });
    }
    updateReportStatus(ctx, report.id, { status: 'APPROVED', journalized_at: null, paid_at: null });
    addHistory(ctx, report, action, reason, detail);
    return 'APPROVED';
  }
  if (report.status !== 'PAID') {
    throw new HttpError(409, 'STATE_CHANGED', `申請の状態が支払済ではありません（現在: ${REPORT_STATUS_LABEL[report.status] ?? report.status}）`, { status: report.status });
  }
  updateReportStatus(ctx, report.id, { status: 'JOURNALIZED', paid_at: null });
  addHistory(ctx, report, action, reason, detail);
  return 'JOURNALIZED';
}

/**
 * 確定（SPEC 7.3）: 貸借一致・全行 amount>0・科目有効 → entry_no 採番 → CONFIRMED → 申請状態遷移。
 * @param {object} ctx
 * @param {number} id
 * @param {{version: number}} body
 * @returns {object} get() の形
 */
export function confirm(ctx, id, body = {}) {
  const { db, tx } = ctx;
  return tx(() => {
    const e = requireEntry(db, id);
    if (e.status !== 'DRAFT') throw new HttpError(409, 'STATE_CHANGED', `下書き以外の仕訳は確定できません（現在: ${JOURNAL_STATUS_LABEL[e.status] ?? e.status}）`, { status: e.status });
    checkVersion(e, body.version);
    const lines = db.all('SELECT jl.*, a.is_active AS account_is_active FROM journal_lines jl LEFT JOIN accounts a ON a.code = jl.account_code WHERE jl.entry_id = ? ORDER BY jl.seq', id).map(plain);
    if (!lines.length) throw validation([{ path: 'lines', message: '仕訳行がありません' }], '仕訳行が 1 行もありません');
    const errors = [];
    lines.forEach((l, i) => {
      if (!(Number(l.amount) > 0)) errors.push({ path: `lines[${i}].amount`, message: '金額は 1 以上です' });
      if (Number(l.account_is_active ?? 0) !== 1) errors.push({ path: `lines[${i}].account_code`, message: `科目 ${l.account_code} は存在しないか無効です` });
    });
    if (errors.length) throw validation(errors);
    const totalDebit = lines.filter((l) => l.side === 'DR').reduce((s, l) => s + Number(l.amount), 0);
    const totalCredit = lines.filter((l) => l.side === 'CR').reduce((s, l) => s + Number(l.amount), 0);
    if (totalDebit !== totalCredit) {
      throw new HttpError(422, 'JOURNAL_UNBALANCED', `借方合計 ${totalDebit} と貸方合計 ${totalCredit} が一致しません（差額 ${totalDebit - totalCredit}）`,
        { difference: totalDebit - totalCredit, total_debit: totalDebit, total_credit: totalCredit });
    }
    const report = requireReport(db, e.report_id);
    const entryNo = issueEntryNo(db, e.entry_date);
    db.run(
      `UPDATE journal_entries SET entry_no = ?, status = 'CONFIRMED', total_debit = ?, total_credit = ?, confirmed_by = ?, confirmed_at = ?, version = version + 1 WHERE id = ?`,
      entryNo, totalDebit, totalCredit, ctx.user?.id ?? null, ctx.now, id);
    const reportStatus = advanceReport(ctx, { ...e, entry_no: entryNo }, report);
    audit(ctx, 'JOURNAL_CONFIRM', 'journal_entries', id, { entry_no: entryNo, event: e.event, report_id: report.id, report_no: report.report_no, report_status: reportStatus, total: totalDebit });
    return get(ctx, id);
  });
}

/**
 * 確定取消（CONFIRMED のみ。EXPORTED は反対仕訳）。{version, reason}
 * @param {object} ctx
 * @param {number} id
 * @param {{version: number, reason: string}} body
 * @returns {object} get() の形
 */
export function cancel(ctx, id, body = {}) {
  const { db, tx } = ctx;
  return tx(() => {
    const e = requireEntry(db, id);
    if (e.status !== 'CONFIRMED') {
      const msg = e.status === 'EXPORTED' ? '出力済の仕訳は確定取消できません。反対仕訳を使ってください' : `確定済の仕訳のみ取消できます（現在: ${JOURNAL_STATUS_LABEL[e.status] ?? e.status}）`;
      throw new HttpError(409, 'STATE_CHANGED', msg, { status: e.status });
    }
    if (e.reversal_of_id !== null) throw new HttpError(409, 'STATE_CHANGED', '反対仕訳は確定取消できません', { status: e.status });
    checkVersion(e, body.version);
    if (typeof body.reason !== 'string' || body.reason.trim() === '') throw validation([{ path: 'reason', message: '取消理由を入力してください' }]);
    const reason = body.reason.trim().slice(0, 500);
    const report = requireReport(db, e.report_id);
    const reportStatus = rollbackReport(ctx, e, report, 'CANCEL_JOURNAL', reason);
    db.run(
      `UPDATE journal_entries SET status = 'CANCELLED', cancelled_by = ?, cancelled_at = ?, cancel_reason = ?, version = version + 1 WHERE id = ?`,
      ctx.user?.id ?? null, ctx.now, reason, id);
    audit(ctx, 'JOURNAL_CANCEL', 'journal_entries', id, { entry_no: e.entry_no, event: e.event, reason, report_id: report.id, report_status: reportStatus });
    return get(ctx, id);
  });
}

/**
 * 反対仕訳（EXPORTED のみ）。{version, entry_date, reason}
 * 全行の DR/CR を反転した新仕訳を CONFIRMED（採番済・reversal_of_id）で作成し、元仕訳を REVERSED にする。申請は巻き戻す。
 * @param {object} ctx
 * @param {number} id
 * @param {{version: number, entry_date: string, reason: string}} body
 * @returns {object} 新仕訳の get() の形（original: 元仕訳の要約 付き）
 */
export function reverse(ctx, id, body = {}) {
  const { db, tx } = ctx;
  return tx(() => {
    const e = requireEntry(db, id);
    if (e.status !== 'EXPORTED') {
      const msg = e.status === 'CONFIRMED' ? '未出力の仕訳は反対仕訳ではなく確定取消を使ってください' : `出力済の仕訳のみ反対仕訳を作成できます（現在: ${JOURNAL_STATUS_LABEL[e.status] ?? e.status}）`;
      throw new HttpError(409, 'STATE_CHANGED', msg, { status: e.status });
    }
    if (e.reversal_of_id !== null) throw new HttpError(409, 'STATE_CHANGED', '反対仕訳をさらに反転することはできません', { status: e.status });
    checkVersion(e, body.version);
    const errors = [];
    if (!isDateStr(body.entry_date)) errors.push({ path: 'entry_date', message: '計上日は YYYY-MM-DD 形式で指定してください' });
    if (typeof body.reason !== 'string' || body.reason.trim() === '') errors.push({ path: 'reason', message: '理由を入力してください' });
    if (errors.length) throw validation(errors);
    const reason = body.reason.trim().slice(0, 500);
    const report = requireReport(db, e.report_id);

    const srcLines = db.all('SELECT * FROM journal_lines WHERE entry_id = ? ORDER BY seq', id).map(lineOut);
    const entryNo = issueEntryNo(db, body.entry_date);
    const r = db.run(
      `INSERT INTO journal_entries(entry_no, report_id, template_id, event, entry_date, description, status, total_debit, total_credit,
                                   reversal_of_id, reversed_by_id, created_by, created_at, confirmed_by, confirmed_at, version)
       VALUES (?, ?, NULL, ?, ?, ?, 'CONFIRMED', ?, ?, ?, NULL, ?, ?, ?, ?, 1)`,
      entryNo, e.report_id, e.event, body.entry_date, `反対仕訳: ${e.entry_no} ${reason}`, e.total_credit, e.total_debit,
      id, ctx.user?.id ?? null, ctx.now, ctx.user?.id ?? null, ctx.now);
    const newId = Number(r.lastInsertRowid);
    insertLines(db, newId, srcLines.map((l) => ({ ...l, side: l.side === 'DR' ? 'CR' : 'DR' })));
    db.run('UPDATE journal_entries SET status = ?, reversed_by_id = ?, version = version + 1 WHERE id = ?', 'REVERSED', newId, id);

    const reportStatus = rollbackReport(ctx, e, report, 'REVERSE_JOURNAL', reason, { reversal_entry_id: newId, reversal_entry_no: entryNo });
    audit(ctx, 'JOURNAL_REVERSE', 'journal_entries', id, { entry_no: e.entry_no, reversal_entry_id: newId, reversal_entry_no: entryNo, event: e.event, reason, report_id: report.id, report_status: reportStatus });
    const out = get(ctx, newId);
    out.original = { id: e.id, entry_no: e.entry_no, status: 'REVERSED' };
    return out;
  });
}

/**
 * DRAFT 仕訳の破棄（物理削除。行は CASCADE）。version は任意（指定時は一致必須）。
 * @param {object} ctx
 * @param {number} id
 * @param {{version?: number}} [body]
 * @returns {{id: number, deleted: true}}
 */
export function remove(ctx, id, body = {}) {
  const { db, tx } = ctx;
  return tx(() => {
    const e = requireEntry(db, id);
    if (e.status !== 'DRAFT') throw new HttpError(409, 'STATE_CHANGED', `下書き以外の仕訳は破棄できません（現在: ${JOURNAL_STATUS_LABEL[e.status] ?? e.status}）`, { status: e.status });
    if (body && body.version !== undefined && body.version !== null) checkVersion(e, body.version);
    audit(ctx, 'JOURNAL_DELETE', 'journal_entries', id, { report_id: e.report_id, event: e.event, entry_date: e.entry_date, total_debit: e.total_debit });
    db.run('DELETE FROM journal_entries WHERE id = ?', id);
    return { id, deleted: true };
  });
}

/* ------------------------------------------------------------------ */
/* CSV 出力                                                            */
/* ------------------------------------------------------------------ */

/**
 * ファイル名用の日付 `YYYYMMDD`。
 * @param {string} now ISO
 * @returns {string}
 */
function ymd(now) {
  return String(now ?? '').slice(0, 10).replace(/-/g, '');
}

/**
 * CSV 出力（SPEC 7.4）。
 *   body: { from, to, status?: ['CONFIRMED','EXPORTED'], mark_exported?: boolean（既定 true） }
 *   対象は entry_date ∈ [from, to] かつ status ∈ 指定（既定 CONFIRMED のみ）。反対仕訳を含む。
 *   mark_exported=true のとき対象の CONFIRMED を EXPORTED に、対象全件の exported_at を now に更新。監査 JOURNAL_EXPORT。
 * @param {object} ctx
 * @param {object} body
 * @returns {{csvText: string, filename: string, filenameUtf8: string, count: number, line_count: number, entry_ids: number[], marked: number}}
 */
export function exportCsv(ctx, body = {}) {
  const { db, tx } = ctx;
  const errors = [];
  if (!isDateStr(body.from)) errors.push({ path: 'from', message: '開始日は YYYY-MM-DD 形式で指定してください' });
  if (!isDateStr(body.to)) errors.push({ path: 'to', message: '終了日は YYYY-MM-DD 形式で指定してください' });
  if (!errors.length && body.from > body.to) errors.push({ path: 'to', message: '終了日は開始日以降を指定してください' });
  let statuses = ['CONFIRMED'];
  if (body.status !== undefined && body.status !== null) {
    const arr = Array.isArray(body.status) ? body.status : String(body.status).split(',').map((s) => s.trim()).filter(Boolean);
    const bad = arr.filter((s) => !EXPORTABLE_STATUSES.includes(s));
    if (bad.length) errors.push({ path: 'status', message: `出力対象にできない状態です: ${bad.join(', ')}（CONFIRMED / EXPORTED のみ）` });
    if (!arr.length) errors.push({ path: 'status', message: '出力対象の状態を 1 つ以上指定してください' });
    statuses = [...new Set(arr)];
  }
  if (errors.length) throw validation(errors);
  // 文字列 'false' / '0' / 'no' / 'off' も false として扱う（reports.js の has_qualified_invoice と同じ流儀）
  const markExported = body.mark_exported === undefined || body.mark_exported === null ? true : parseBool(body.mark_exported, true);

  return tx(() => {
    const entries = db.all(
      `SELECT je.*, r.report_no, u.name AS applicant_name
         FROM journal_entries je JOIN expense_reports r ON r.id = je.report_id JOIN users u ON u.id = r.applicant_id
        WHERE je.entry_date >= ? AND je.entry_date <= ? AND je.status IN (${statuses.map(() => '?').join(',')})
        ORDER BY je.entry_date, je.entry_no, je.id`, body.from, body.to, ...statuses).map(plain);
    const ids = entries.map((e) => e.id);
    const linesByEntry = new Map();
    const invoiceByLineId = new Map();
    if (ids.length) {
      const ph = ids.map(() => '?').join(',');
      for (const row of db.all(`SELECT * FROM journal_lines WHERE entry_id IN (${ph}) ORDER BY entry_id, seq`, ...ids)) {
        const l = lineOut(row);
        if (!linesByEntry.has(l.entry_id)) linesByEntry.set(l.entry_id, []);
        linesByEntry.get(l.entry_id).push(l);
      }
      const reportIds = [...new Set(entries.map((e) => e.report_id))];
      for (const row of db.all(`SELECT id, invoice_no FROM expense_lines WHERE report_id IN (${reportIds.map(() => '?').join(',')})`, ...reportIds)) {
        invoiceByLineId.set(Number(row.id), row.invoice_no ?? '');
      }
    }

    const rows = [CSV_COLUMNS.map(csvText).join(',')];
    let lineCount = 0;
    for (const e of entries) {
      const kind = entryKindLabel(e);
      for (const l of linesByEntry.get(e.id) ?? []) {
        const invoiceNos = (l.source_line_ids ?? []).map((lid) => invoiceByLineId.get(Number(lid)) ?? '');
        rows.push([
          csvText(e.entry_no),
          csvText(e.entry_date),
          String(l.seq),
          csvText(l.side === 'DR' ? '借方' : '貸方'),
          csvText(l.account_code),
          csvText(l.account_name ?? ''),
          csvText(''),
          csvText(l.department_code ?? ''),
          csvText(l.department_name ?? ''),
          csvText(l.partner_name ?? ''),
          csvText(l.tax_code ?? ''),
          l.tax_rate === null || l.tax_rate === undefined ? '' : String(l.tax_rate),
          String(l.tax_amount ?? 0),
          csvText(TAX_CALC_LABEL[l.tax_calc_kind] ?? '対象外'),
          String(l.amount),
          csvText(l.description && l.description !== '' ? l.description : (e.description ?? '')),
          csvText(e.report_no ?? ''),
          csvText(e.applicant_name ?? ''),
          csvText(kind),
          csvText(aggregateInvoice(invoiceNos)),
        ].join(','));
        lineCount++;
      }
    }
    const text = rows.join('\r\n') + '\r\n';

    let marked = 0;
    if (markExported && ids.length) {
      const ph = ids.map(() => '?').join(',');
      marked = Number(db.run(`UPDATE journal_entries SET status = 'EXPORTED', exported_at = ? WHERE id IN (${ph})`, ctx.now, ...ids).changes);
    }
    audit(ctx, 'JOURNAL_EXPORT', 'journal_entries', null, { count: entries.length, from: body.from, to: body.to, status: statuses, mark_exported: markExported, line_count: lineCount });
    const stamp = ymd(ctx.now);
    return {
      csvText: text,
      filename: `journal_${stamp}.csv`,
      filenameUtf8: `仕訳_${stamp}.csv`,
      count: entries.length,
      line_count: lineCount,
      entry_ids: ids,
      marked,
    };
  });
}

/**
 * インボイス登録番号の集約（先頭 + 「 他N件」。N = 他の値の種類数。空は除外）。
 * @param {string[]} values
 * @returns {string}
 */
function aggregateInvoice(values) {
  const distinct = [];
  for (const v of values) { const s = v == null ? '' : String(v); if (s && !distinct.includes(s)) distinct.push(s); }
  if (!distinct.length) return '';
  return distinct.length === 1 ? distinct[0] : `${distinct[0]} 他${distinct.length - 1}件`;
}
