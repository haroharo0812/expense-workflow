/**
 * src/services/admin.js — 管理機能の業務ロジック（SPEC 3 章 / 4.5 / 6.6 / 8 章 /admin / 11.8）
 *
 * 役割:
 *   - 9 マスタ（users / departments / accounts / tax_codes / categories / payment_methods / roles /
 *     approval_routes / journal_templates）の list（ページング・is_active 絞り込み）/ get / create / update / remove
 *       * 応答は非有効（is_active=0）も含む（管理画面用）
 *       * remove = 参照なしなら物理削除、参照あり（FK 参照 or JSON 参照 = refs.js）は 409 IN_USE。users は削除せず無効化のみ
 *       * update で is_active を 1→0 にするときは JSON 参照（有効なルート・テンプレート）があれば 409 IN_USE（SPEC 4.5）
 *       * payment_methods の settlement_type は提出済み申請明細から参照されていると変更不可 409 IN_USE（支払要否の事後反転防止。v1.3）
 *   - users 固有: roles 配列・委任（delegate_*）・LAST_ADMIN（SPEC 3 章）・無効化時の affected_tasks（6.6）と
 *     セッション全削除・ロール変更時のセッション削除（11.3）・login_id 重複・パスワード初期化（PASSWORD_RESET）
 *   - departments 固有: 自己参照・循環（深さ上限 20）は 422、部門長は有効ユーザー
 *   - approval_routes: validators.mjs の validateRoute を通し、既定値補完済みオブジェクトを再 stringify して保存。
 *     is_default は有効ルートで 1 件（自動解除）、priority 重複は warnings
 *   - journal_templates: validateTemplate を通し completeLineRule で既定値を明示保存。is_default は event ごと
 *   - settings get / put（許可キー 5 つ。SETTINGS_UPDATE に before/after）、audit_logs 検索、backup（VACUUM INTO）
 *   - 監査: MASTER_CREATE / MASTER_UPDATE / MASTER_DISABLE（target_type = テーブル名、detail は before/after。
 *     パスワード系は含めない）
 *
 * すべての関数は ctx = { db, tx, user, ip, now, config?, sessionId? } を第 1 引数に取る（16.2）。
 * createUser / resetPassword のみ scrypt のため async（ハッシュ化は tx の外で await し、tx 内は同期）。
 * 422 の details は [{ path, field, message }]（path と field は同じ値。フロントはどちらでも読める）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { HttpError, audit, isDateStr, notFound, paginate, parseJson, toInt, validationError } from '../util.js';
import { deleteUserSessions, generatePassword, hashPassword, passwordPolicy } from '../auth.js';
import { loadMasters } from '../api/masters.js';
import { validateRoute } from '../../public/js/shared/validate-route.mjs';
import { completeLineRule, parseLinesJson, validateTemplate } from '../../public/js/shared/validate-template.mjs';
import { findJsonRefs } from '../refs.js';

/* ------------------------------------------------------------------ */
/* 定数                                                                */
/* ------------------------------------------------------------------ */

/** 管理 API が扱うマスタのキー（API パスの名前 → 内部キー） */
export const MASTER_KEYS = ['users', 'departments', 'accounts', 'tax_codes', 'categories', 'payment_methods', 'roles', 'approval_routes', 'journal_templates'];

/** 設定の許可キー（SPEC 4.1 app_settings） */
export const SETTING_KEYS = ['company_name', 'tax_rounding', 'fiscal_year_start_month', 'small_amount_special', 'show_demo_hint'];

/** 監査ログの action 一覧（SPEC 8.2。画面の絞り込み候補用） */
export const AUDIT_ACTIONS = [
  'LOGIN_OK', 'LOGIN_FAIL', 'LOGIN_LOCKED', 'LOGOUT', 'PASSWORD_CHANGE', 'PASSWORD_RESET',
  'REPORT_CREATE', 'REPORT_UPDATE', 'REPORT_DELETE', 'REPORT_SUBMIT', 'REPORT_WITHDRAW', 'REPORT_CANCEL', 'REPORT_COPY',
  'APPROVE', 'REJECT', 'RETURN',
  'JOURNAL_GENERATE', 'JOURNAL_UPDATE', 'JOURNAL_CONFIRM', 'JOURNAL_CANCEL', 'JOURNAL_REVERSE', 'JOURNAL_DELETE', 'JOURNAL_EXPORT',
  'MASTER_CREATE', 'MASTER_UPDATE', 'MASTER_DISABLE', 'SETTINGS_UPDATE', 'BACKUP', 'ACCESS_DENIED',
];

const ACCOUNT_KINDS = ['ASSET', 'LIABILITY', 'EXPENSE', 'REVENUE', 'EQUITY'];
const SETTLEMENT_TYPES = ['REIMBURSE', 'EXTERNAL', 'NONE'];
const DEDUCTIBLE_RATES = [100, 80, 50, 0];
const TAX_ROUNDINGS = ['FLOOR', 'ROUND'];
const CODE_PATTERN = /^[A-Za-z0-9_\-]{1,50}$/;
const CODE_PATTERN_MSG = 'コードは英数字・_・- のみ（50 文字以内）で指定してください';
const ROLE_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,29}$/;
const MAX_DEPTH = 20;

/**
 * 物理削除前に確認する FK 参照（マスタキー → [参照テーブル, 参照列, 表示名]）。
 * 参照が 1 件でもあれば 409 IN_USE（削除できない。無効化は PUT で行う）。
 */
const FK_REFS = {
  departments: [
    ['users', 'department_id', 'ユーザー（所属部門）'],
    ['departments', 'parent_id', '部門（上位部門として）'],
    ['expense_reports', 'department_id', '申請（申請部門）'],
    ['expense_lines', 'department_id', '申請明細（負担部門）'],
    ['journal_lines', 'department_id', '仕訳行'],
  ],
  accounts: [
    ['expense_categories', 'account_code', '経費区分'],
    ['payment_methods', 'credit_account_code', '支払方法（貸方科目）'],
    ['tax_codes', 'tax_account_code', '税区分（仮払消費税科目）'],
    ['journal_lines', 'account_code', '仕訳行'],
  ],
  tax_codes: [
    ['expense_categories', 'default_tax_code', '経費区分（既定税区分）'],
    ['expense_lines', 'tax_code', '申請明細'],
    ['journal_lines', 'tax_code', '仕訳行'],
  ],
  categories: [['expense_lines', 'category_id', '申請明細']],
  payment_methods: [['expense_lines', 'payment_method_id', '申請明細']],
  roles: [['user_roles', 'role_code', 'ユーザーのロール割当']],
  approval_routes: [['expense_reports', 'route_id', '申請（適用ルート）']],
  journal_templates: [['journal_entries', 'template_id', '仕訳伝票']],
};

/* ------------------------------------------------------------------ */
/* 検証ヘルパ                                                          */
/* ------------------------------------------------------------------ */

/** 422 details を集める */
class Details {
  constructor() { /** @type {Array<{path:string, field:string, message:string}>} */ this.items = []; }
  /** @param {string} path @param {string} message */
  add(path, message) { this.items.push({ path, field: path, message }); }
  get any() { return this.items.length > 0; }
  /** 1 件でもあれば 422 VALIDATION を投げる @param {string} [message] */
  throwIfAny(message) { if (this.items.length) throw validationError(this.items, message); }
}

/** @param {string} path @param {string} message @returns {{path:string, field:string, message:string}} */
function detail(path, message) { return { path, field: path, message }; }

/**
 * 文字列項目を読む。未指定は undefined、任意項目の空は null。
 * @param {object} b 入力
 * @param {string} key
 * @param {Details} d
 * @param {{label:string, required?:boolean, create?:boolean, max?:number, pattern?:RegExp, patternMsg?:string}} o
 * @returns {string|null|undefined}
 */
function readString(b, key, d, o) {
  const { label, required = false, create = false, max = 100, pattern = null, patternMsg = '' } = o;
  if (!(key in b)) { if (required && create) d.add(key, `${label}は必須です`); return undefined; }
  let v = b[key];
  if (v === null || v === undefined) v = '';
  if (typeof v !== 'string') { d.add(key, `${label}は文字列で指定してください`); return undefined; }
  v = v.trim();
  if (v === '') { if (required) { d.add(key, `${label}は必須です`); return undefined; } return null; }
  if (v.length > max) { d.add(key, `${label}は ${max} 文字以内で指定してください`); return undefined; }
  if (pattern && !pattern.test(v)) { d.add(key, patternMsg || `${label}の形式が不正です`); return undefined; }
  return v;
}

/**
 * 0/1 フラグを読む（true/false・'0'/'1' も受ける）。
 * @param {object} b @param {string} key @param {Details} d @param {{label:string, def?:number}} o
 * @returns {number|undefined}
 */
function readFlag(b, key, d, o) {
  if (!(key in b)) return o.def;
  const v = b[key];
  if (v === null || v === '' || v === undefined) return o.def;          // 空は「未指定」扱い（既定値 / 変更なし）
  if (v === 0 || v === 1) return v;
  if (v === true || v === '1' || v === 'true') return 1;
  if (v === false || v === '0' || v === 'false') return 0;
  d.add(key, `${o.label}は 0 / 1 で指定してください`);
  return undefined;
}

/**
 * 整数項目を読む。
 * @param {object} b @param {string} key @param {Details} d
 * @param {{label:string, def?:*, min?:number, max?:number, nullable?:boolean}} o
 * @returns {number|null|undefined}
 */
function readInt(b, key, d, o) {
  if (!(key in b)) return o.def;
  const v = b[key];
  if (v === null || v === '' || v === undefined) {
    if (o.nullable) return null;
    d.add(key, `${o.label}は必須です`); return undefined;
  }
  const n = toInt(v);
  if (n === null || (o.min !== undefined && n < o.min) || (o.max !== undefined && n > o.max)) {
    const range = o.min !== undefined && o.max !== undefined ? `${o.min}〜${o.max} の` : o.min !== undefined ? `${o.min} 以上の` : '';
    d.add(key, `${o.label}は${range}整数で指定してください`); return undefined;
  }
  return n;
}

/**
 * 日付項目（YYYY-MM-DD / null）を読む。
 * @param {object} b @param {string} key @param {Details} d @param {{label:string, def?:*}} o
 * @returns {string|null|undefined}
 */
function readDate(b, key, d, o) {
  if (!(key in b)) return o.def;
  const v = b[key];
  if (v === null || v === '' || v === undefined) return null;
  if (!isDateStr(v)) { d.add(key, `${o.label}は YYYY-MM-DD で指定してください`); return undefined; }
  return v;
}

/**
 * 列挙項目を読む。
 * @param {object} b @param {string} key @param {Details} d
 * @param {{label:string, values:string[], required?:boolean, create?:boolean, def?:*}} o
 * @returns {string|undefined}
 */
function readEnum(b, key, d, o) {
  if (!(key in b)) { if (o.required && o.create && o.def === undefined) d.add(key, `${o.label}は必須です`); return o.def; }
  const v = b[key];
  if (!o.values.includes(v)) { d.add(key, `${o.label}は ${o.values.join(' / ')} のいずれかを指定してください`); return undefined; }
  return v;
}

/**
 * LIKE 用にエスケープして前後に % を付ける（ESCAPE '\' と併用）。
 * @param {string} q
 * @returns {string}
 */
function likeParam(q) {
  return '%' + String(q).replace(/[\\%_]/g, (c) => '\\' + c) + '%';
}

/**
 * 参照先マスタの存在・有効性を確認する。値が変わったときのみ有効性を要求する（既存値の据え置きは許す）。
 * @param {object} db
 * @param {string} table
 * @param {string} pkCol
 * @param {*} value
 * @param {{changed:boolean, key:string, label:string, d:Details, activeCol?:string|null}} o
 * @returns {object|null} 行（無ければ null。エラーは d に積む）
 */
function checkRef(db, table, pkCol, value, o) {
  const row = db.get(`SELECT * FROM ${table} WHERE ${pkCol} = ?`, value);
  if (!row) { o.d.add(o.key, `${o.label}が存在しません: ${value}`); return null; }
  const activeCol = o.activeCol === undefined ? 'is_active' : o.activeCol;
  if (o.changed && activeCol && Number(row[activeCol]) !== 1) { o.d.add(o.key, `${o.label}「${row.name ?? value}」は無効化されています`); return null; }
  return row;
}

/**
 * FK 参照の件数を数える。
 * @param {string} key マスタキー
 * @param {object} db
 * @param {*} value PK 値
 * @returns {Array<{table:string, column:string, label:string, count:number}>} 参照のあるものだけ
 */
function fkRefs(db, key, value) {
  const out = [];
  for (const [table, column, label] of FK_REFS[key] ?? []) {
    const n = Number(db.get(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`, value).n);
    if (n > 0) out.push({ table, column, label, count: n });
  }
  return out;
}

/**
 * 409 IN_USE を生成する。
 * @param {string} label 対象の表示名（例: 部門「営業部」）
 * @param {Array} refs FK 参照と JSON 参照の混在配列
 * @param {'削除'|'無効化'} verb
 * @returns {HttpError}
 */
function inUseError(label, refs, verb) {
  const summary = refs.map((r) => (r.count !== undefined ? `${r.label} ${r.count} 件` : `${r.table === 'approval_routes' ? '承認ルート' : '仕訳テンプレート'}「${r.code}」`));
  const hint = verb === '削除'
    ? '参照がある間は削除できません。使用を止める場合は無効化（is_active=0）してください'
    : '先に参照している承認ルート／仕訳テンプレートを無効化または修正してください';
  return new HttpError(409, 'IN_USE', `${label}は使用中のため${verb}できません（${summary.join('、')}）。${hint}`, refs);
}

/**
 * 有効なルート・テンプレートからの JSON 参照があれば 409 IN_USE を投げる（無効化前の検査。SPEC 4.5）。
 * @param {object} db
 * @param {string} kind refs.js の kind
 * @param {*} id
 * @param {string} label
 */
function throwIfJsonRefs(db, kind, id, label) {
  const refs = findJsonRefs(db, kind, id);
  if (refs.length) throw inUseError(label, refs, '無効化');
}

/**
 * 同じ集合か（順序無視）。
 * @param {Array} a @param {Array} b
 * @returns {boolean}
 */
function sameSet(a, b) {
  if (a.length !== b.length) return false;
  const s = new Set(a);
  return b.every((x) => s.has(x));
}

/**
 * 一覧の共通処理（WHERE 組み立て・件数・ページング）。
 * @param {object} db
 * @param {{select:string, from:string, alias:string, order:string, qCols:string[]}} m
 * @param {object} query
 * @param {{where?:string[], params?:*[]}} [extra]
 * @returns {{items:object[], total:number, limit:number, offset:number}}
 */
function listRows(db, m, query = {}, extra = {}) {
  const where = [...(extra.where ?? [])];
  const params = [...(extra.params ?? [])];
  if (query.is_active !== undefined && query.is_active !== '' && m.hasActive) {
    const f = toInt(query.is_active);
    if (f === 0 || f === 1) { where.push(`${m.alias}.is_active = ?`); params.push(f); }
  }
  if (query.q && String(query.q).trim() !== '' && m.qCols?.length) {
    where.push(`(${m.qCols.map((c) => `${c} LIKE ? ESCAPE '\\'`).join(' OR ')})`);
    for (let i = 0; i < m.qCols.length; i++) params.push(likeParam(String(query.q).trim()));
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const { limit, offset } = paginate(query);
  const total = Number(db.get(`SELECT COUNT(*) AS n ${m.from} ${whereSql}`, ...params).n);
  const rows = db.all(`${m.select} ${m.from} ${whereSql} ORDER BY ${m.order} LIMIT ? OFFSET ?`, ...params, limit, offset).map((r) => ({ ...r }));
  return { items: rows, total, limit, offset };
}

/* ------------------------------------------------------------------ */
/* users                                                               */
/* ------------------------------------------------------------------ */

const USER_SELECT = `SELECT u.id, u.login_id, u.name, u.email, u.department_id, d.code AS department_code, d.name AS department_name,
       u.is_active, u.must_change_password, u.delegate_user_id, du.name AS delegate_user_name,
       u.delegate_from, u.delegate_to, u.created_at, u.updated_at`;
const USER_FROM = 'FROM users u LEFT JOIN departments d ON d.id = u.department_id LEFT JOIN users du ON du.id = u.delegate_user_id';
const USER_LIST = { select: USER_SELECT, from: USER_FROM, alias: 'u', order: 'u.id', qCols: ['u.login_id', 'u.name', 'u.email'], hasActive: true };

/**
 * ユーザー行に roles / is_manager_of を付ける。
 * @param {object} db
 * @param {object[]} rows
 * @returns {object[]}
 */
function attachUserExtras(db, rows) {
  if (!rows.length) return rows;
  const ids = rows.map((r) => r.id);
  const ph = ids.map(() => '?').join(', ');
  const roles = new Map();
  for (const r of db.all(`SELECT user_id, role_code FROM user_roles WHERE user_id IN (${ph}) ORDER BY role_code`, ...ids)) {
    if (!roles.has(r.user_id)) roles.set(r.user_id, []);
    roles.get(r.user_id).push(r.role_code);
  }
  const mgr = new Map();
  for (const r of db.all(`SELECT id, manager_user_id FROM departments WHERE is_active = 1 AND manager_user_id IN (${ph}) ORDER BY id`, ...ids)) {
    if (!mgr.has(r.manager_user_id)) mgr.set(r.manager_user_id, []);
    mgr.get(r.manager_user_id).push(Number(r.id));
  }
  return rows.map((r) => ({ ...r, roles: roles.get(r.id) ?? [], is_manager_of: mgr.get(r.id) ?? [] }));
}

/**
 * ユーザー詳細（無ければ null）。
 * @param {object} db
 * @param {number} id
 * @returns {object|null}
 */
function userDetail(db, id) {
  const row = db.get(`${USER_SELECT} ${USER_FROM} WHERE u.id = ?`, id);
  return row ? attachUserExtras(db, [{ ...row }])[0] : null;
}

/**
 * 監査用のユーザースナップショット（パスワード系・表示用の名称は含めない）。
 * @param {object} u
 * @returns {object}
 */
function auditUser(u) {
  return {
    id: u.id, login_id: u.login_id, name: u.name, email: u.email, department_id: u.department_id, is_active: u.is_active,
    must_change_password: u.must_change_password, delegate_user_id: u.delegate_user_id, delegate_from: u.delegate_from, delegate_to: u.delegate_to,
    roles: u.roles,
  };
}

/**
 * パスワード系のキーが含まれていれば 422（PUT では password も不可。SPEC 8.1）。
 * @param {object} b
 * @param {string[]} keys
 */
function rejectPasswordFields(b, keys) {
  const found = keys.filter((k) => k in b);
  if (found.length) {
    throw validationError(found.map((k) => detail(k, 'パスワードはこの API では変更できません（POST /admin/users/:id/reset-password を使用してください）')));
  }
}

/**
 * roles 配列を検証する。
 * @param {object} db
 * @param {*} v
 * @param {Details} d
 * @returns {string[]|undefined}
 */
function normalizeRoles(db, v, d) {
  if (v === null || v === undefined) return [];
  if (!Array.isArray(v)) { d.add('roles', 'roles はロールコードの配列で指定してください'); return undefined; }
  const out = [];
  let ok = true;
  v.forEach((code, i) => {
    if (typeof code !== 'string' || code.trim() === '') { d.add(`roles[${i}]`, 'ロールコードは文字列で指定してください'); ok = false; return; }
    const c = code.trim();
    if (!db.get('SELECT code FROM roles WHERE code = ?', c)) { d.add(`roles[${i}]`, `ロール「${c}」は存在しません`); ok = false; return; }
    if (!out.includes(c)) out.push(c);
  });
  return ok ? out : undefined;
}

/**
 * ユーザーの入力を検証・正規化する（指定されたキーだけを fields に入れる）。
 * @param {object} db
 * @param {object} b
 * @param {object|null} existing 更新時の現在値
 * @param {Details} d
 * @param {{create:boolean}} o
 * @returns {{fields: object}}
 */
function normalizeUser(db, b, existing, d, { create }) {
  const fields = {};
  const login = readString(b, 'login_id', d, { label: 'ログインID', required: true, create, max: 50, pattern: /^[A-Za-z0-9._@\-]+$/, patternMsg: 'ログインIDは英数字と . _ @ - のみ使用できます' });
  if (login !== undefined) {
    const dup = db.get('SELECT id FROM users WHERE login_id = ? COLLATE NOCASE AND id <> ?', login, existing?.id ?? 0);
    if (dup) d.add('login_id', 'このログインIDは既に使われています');
    else fields.login_id = login;
  }
  const name = readString(b, 'name', d, { label: '氏名', required: true, create, max: 100 });
  if (name !== undefined) fields.name = name;
  const email = readString(b, 'email', d, { label: 'メールアドレス', max: 200, pattern: /^[^\s@]+@[^\s@]+$/, patternMsg: 'メールアドレスの形式が不正です' });
  if (email !== undefined) fields.email = email;

  const deptId = readInt(b, 'department_id', d, { label: '所属部門', nullable: true, def: create ? null : undefined });
  if (deptId !== undefined) {
    if (deptId === null) fields.department_id = null;
    else if (checkRef(db, 'departments', 'id', deptId, { changed: existing?.department_id !== deptId, key: 'department_id', label: '所属部門', d })) fields.department_id = deptId;
  }
  const active = readFlag(b, 'is_active', d, { label: '有効', def: create ? 1 : undefined });
  if (active !== undefined) fields.is_active = active;

  const delegate = readInt(b, 'delegate_user_id', d, { label: '委任先', nullable: true, def: create ? null : undefined });
  if (delegate !== undefined) {
    if (delegate === null) fields.delegate_user_id = null;
    else if (existing && delegate === existing.id) d.add('delegate_user_id', '自分自身は委任先に指定できません');
    else if (checkRef(db, 'users', 'id', delegate, { changed: existing?.delegate_user_id !== delegate, key: 'delegate_user_id', label: '委任先ユーザー', d })) fields.delegate_user_id = delegate;
  }
  const from = readDate(b, 'delegate_from', d, { label: '委任開始日', def: create ? null : undefined });
  if (from !== undefined) fields.delegate_from = from;
  const to = readDate(b, 'delegate_to', d, { label: '委任終了日', def: create ? null : undefined });
  if (to !== undefined) fields.delegate_to = to;

  const merged = { ...(existing ?? {}), ...fields };
  if (merged.delegate_user_id === null || merged.delegate_user_id === undefined) {
    if (merged.delegate_from || merged.delegate_to) { fields.delegate_from = null; fields.delegate_to = null; }
  } else if (merged.delegate_from && merged.delegate_to && merged.delegate_from > merged.delegate_to) {
    d.add('delegate_to', '委任終了日は開始日以降を指定してください');
  }
  return { fields };
}

/**
 * 指定ユーザー以外の有効な ADMIN の人数。
 * @param {object} db @param {number} exceptId
 * @returns {number}
 */
function countOtherActiveAdmins(db, exceptId) {
  return Number(db.get(
    `SELECT COUNT(*) AS n FROM users u JOIN user_roles ur ON ur.user_id = u.id AND ur.role_code = 'ADMIN' WHERE u.is_active = 1 AND u.id <> ?`, exceptId).n);
}

/**
 * ユーザーが未行動候補になっている PENDING タスク（SPEC 6.6 affected_tasks）。
 * @param {object} db
 * @param {number} userId
 * @returns {Array<{task_id:number, report_id:number, report_no:string, title:string, round:number, seq:number, step_name:string, mode:string, is_current:number, remaining_active_candidates:number}>}
 */
export function affectedTasks(db, userId) {
  return db.all(
    `SELECT t.id AS task_id, t.report_id, r.report_no, r.title, t.round, t.seq, t.step_name, t.mode,
            CASE WHEN t.seq = r.current_step THEN 1 ELSE 0 END AS is_current,
            (SELECT COUNT(*) FROM approval_task_candidates c2 JOIN users u2 ON u2.id = c2.user_id
              WHERE c2.task_id = t.id AND c2.user_id <> ? AND c2.acted_at IS NULL AND u2.is_active = 1) AS remaining_active_candidates
       FROM approval_task_candidates c
       JOIN approval_tasks t ON t.id = c.task_id
       JOIN expense_reports r ON r.id = t.report_id
      WHERE c.user_id = ? AND c.acted_at IS NULL AND t.status = 'PENDING' AND r.status = 'PENDING' AND t.round = r.round
      ORDER BY r.submitted_at, r.id, t.seq`, userId, userId).map((r) => ({ ...r }));
}

/**
 * ユーザー一覧（非有効を含む）。query: is_active / q / department_id / role / limit / offset
 * @param {object} ctx
 * @param {object} [query]
 * @returns {{items:object[], total:number, limit:number, offset:number}}
 */
export function listUsers(ctx, query = {}) {
  const { db } = ctx;
  const where = []; const params = [];
  const deptId = toInt(query.department_id);
  if (deptId !== null) { where.push('u.department_id = ?'); params.push(deptId); }
  if (query.role && String(query.role).trim()) { where.push('EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role_code = ?)'); params.push(String(query.role).trim()); }
  const r = listRows(db, USER_LIST, query, { where, params });
  r.items = attachUserExtras(db, r.items);
  return r;
}

/**
 * ユーザー取得。
 * @param {object} ctx @param {number} id
 * @returns {object}
 */
export function getUser(ctx, id) {
  const u = userDetail(ctx.db, id);
  if (!u) throw notFound('ユーザーが見つかりません');
  return u;
}

/**
 * ユーザー作成。password 省略時は 12 文字を生成して initial_password で 1 回だけ返す。作成直後は must_change_password=1。
 * @param {object} ctx
 * @param {{login_id:string, name:string, password?:string, email?:string, department_id?:number|null, is_active?:number, roles?:string[],
 *   delegate_user_id?:number|null, delegate_from?:string|null, delegate_to?:string|null}} body
 * @returns {Promise<object>} ユーザー詳細 + initial_password / password_generated
 */
export async function createUser(ctx, body = {}) {
  const { db, tx, now } = ctx;
  const b = body ?? {};
  rejectPasswordFields(b, ['password_hash', 'password_salt']);
  const d = new Details();
  const { fields } = normalizeUser(db, b, null, d, { create: true });
  const roles = normalizeRoles(db, b.roles, d);
  let password = b.password;
  let generated = false;
  if (password === undefined || password === null || password === '') { password = generatePassword(12); generated = true; }
  else if (typeof password !== 'string') d.add('password', 'パスワードは文字列で指定してください');
  else { const pe = passwordPolicy(password, fields.login_id ?? ''); if (pe) d.add('password', pe); }
  d.throwIfAny();
  const { salt, hash } = await hashPassword(password);            // tx の外で await
  return tx(() => {
    // tx 内で重複を再確認（await の間に作られた可能性）
    if (db.get('SELECT id FROM users WHERE login_id = ? COLLATE NOCASE', fields.login_id)) throw validationError([detail('login_id', 'このログインIDは既に使われています')]);
    const r = db.run(
      `INSERT INTO users(login_id, password_hash, password_salt, name, email, department_id, is_active, must_change_password,
                         delegate_user_id, delegate_from, delegate_to, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
      fields.login_id, hash, salt, fields.name, fields.email ?? null, fields.department_id ?? null, fields.is_active ?? 1,
      fields.delegate_user_id ?? null, fields.delegate_from ?? null, fields.delegate_to ?? null, now, now);
    const id = Number(r.lastInsertRowid);
    for (const rc of roles) db.run('INSERT INTO user_roles(user_id, role_code) VALUES (?, ?)', id, rc);
    const user = userDetail(db, id);
    audit(ctx, 'MASTER_CREATE', 'users', id, { after: auditUser(user), password_generated: generated ? 1 : 0 });
    return { ...user, initial_password: password, password_generated: generated ? 1 : 0, warnings: [] };
  });
}

/**
 * ユーザー更新（許可フィールド: login_id, name, email, department_id, is_active, roles, delegate_user_id, delegate_from, delegate_to）。
 *   - 自分自身の無効化 / 最後の有効 ADMIN の無効化・ADMIN 剥奪 → 409 LAST_ADMIN
 *   - 無効化時は有効ルートからの参照（USER ステップ / applicant_user_ids）があれば 409 IN_USE
 *   - 無効化時は affected_tasks を集計しセッションを全削除。ロール変更時もセッション削除（自分自身のときは現セッションを残す）
 * @param {object} ctx @param {number} id @param {object} body
 * @returns {object} ユーザー詳細 + affected_tasks + warnings
 */
export function updateUser(ctx, id, body = {}) {
  const { db, tx, user: actor, now } = ctx;
  const b = body ?? {};
  rejectPasswordFields(b, ['password', 'new_password', 'password_hash', 'password_salt']);
  return tx(() => {
    const before = userDetail(db, id);
    if (!before) throw notFound('ユーザーが見つかりません');
    const d = new Details();
    const { fields } = normalizeUser(db, b, before, d, { create: false });
    const roles = 'roles' in b ? normalizeRoles(db, b.roles, d) : null;
    d.throwIfAny();

    const nextActive = fields.is_active ?? before.is_active;
    const nextRoles = roles ?? before.roles;
    const deactivating = before.is_active === 1 && nextActive === 0;
    if (deactivating && actor && id === actor.id) throw new HttpError(409, 'LAST_ADMIN', '自分自身を無効化することはできません');
    const wasAdmin = before.is_active === 1 && before.roles.includes('ADMIN');
    const willBeAdmin = nextActive === 1 && nextRoles.includes('ADMIN');
    if (wasAdmin && !willBeAdmin && countOtherActiveAdmins(db, id) === 0) {
      throw new HttpError(409, 'LAST_ADMIN', '最後の有効な管理者のため、無効化や ADMIN ロールの解除はできません');
    }
    if (deactivating) throwIfJsonRefs(db, 'user', id, `ユーザー「${before.name}」`);

    const sets = Object.keys(fields).map((k) => `${k} = ?`);
    const params = Object.keys(fields).map((k) => fields[k]);
    db.run(`UPDATE users SET ${[...sets, 'updated_at = ?'].join(', ')} WHERE id = ?`, ...params, now, id);
    const rolesChanged = roles !== null && !sameSet(roles, before.roles);
    if (rolesChanged) {
      db.run('DELETE FROM user_roles WHERE user_id = ?', id);
      for (const rc of roles) db.run('INSERT INTO user_roles(user_id, role_code) VALUES (?, ?)', id, rc);
    }
    const affected = deactivating ? affectedTasks(db, id) : [];
    if (deactivating) deleteUserSessions(db, id);
    else if (rolesChanged) deleteUserSessions(db, id, actor && id === actor.id ? ctx.sessionId ?? null : null);

    const after = userDetail(db, id);
    const warnings = [];
    if (deactivating && affected.length) {
      const stuck = affected.filter((t) => Number(t.remaining_active_candidates) === 0);
      warnings.push({ path: 'is_active', message: `承認待ちタスク ${affected.length} 件の候補者です` + (stuck.length ? `（うち ${stuck.length} 件は他に有効な候補者がいません。代理承認（#/admin/approval-tasks）で処理してください）` : '') });
    }
    if (JSON.stringify(auditUser(before)) !== JSON.stringify(auditUser(after))) {
      audit(ctx, deactivating ? 'MASTER_DISABLE' : 'MASTER_UPDATE', 'users', id, { before: auditUser(before), after: auditUser(after) });
    }
    return { ...after, affected_tasks: affected, warnings };
  });
}

/**
 * ユーザー無効化（DELETE /admin/users/:id。物理削除はしない）。
 * @param {object} ctx @param {number} id
 * @returns {object} updateUser と同じ形
 */
export function disableUser(ctx, id) {
  const { db, tx } = ctx;
  return tx(() => {
    const u = userDetail(db, id);
    if (!u) throw notFound('ユーザーが見つかりません');
    if (u.is_active === 0) return { ...u, affected_tasks: [], warnings: [{ path: 'is_active', message: '既に無効化されています' }] };
    return updateUser(ctx, id, { is_active: 0 });
  });
}

/**
 * パスワード初期化（SPEC 11.2）。new_password 省略時は 12 文字を生成。must_change_password=1、当該ユーザーのセッション削除、監査 PASSWORD_RESET。
 * @param {object} ctx @param {number} id @param {{new_password?:string}} [body]
 * @returns {Promise<{id:number, login_id:string, name:string, must_change_password:number, password_generated:number, new_password:string}>}
 */
export async function resetPassword(ctx, id, body = {}) {
  const { db, tx, now } = ctx;
  const target = db.get('SELECT id, login_id, name FROM users WHERE id = ?', id);
  if (!target) throw notFound('ユーザーが見つかりません');
  let pw = body?.new_password;
  let generated = false;
  if (pw === undefined || pw === null || pw === '') { pw = generatePassword(12); generated = true; }
  else {
    const pe = passwordPolicy(pw, target.login_id);
    if (pe) throw validationError([detail('new_password', pe)]);
  }
  const { salt, hash } = await hashPassword(pw);                  // tx の外で await
  return tx(() => {
    db.run('UPDATE users SET password_hash = ?, password_salt = ?, must_change_password = 1, updated_at = ? WHERE id = ?', hash, salt, now, id);
    deleteUserSessions(db, id, ctx.user && ctx.user.id === Number(target.id) ? ctx.sessionId ?? null : null);
    audit(ctx, 'PASSWORD_RESET', 'users', id, { login_id: target.login_id, password_generated: generated ? 1 : 0 });
    return { id: Number(target.id), login_id: target.login_id, name: target.name, must_change_password: 1, password_generated: generated ? 1 : 0, new_password: pw };
  });
}

/* ------------------------------------------------------------------ */
/* departments                                                         */
/* ------------------------------------------------------------------ */

const DEPT_SELECT = `SELECT d.id, d.code, d.name, d.parent_id, p.code AS parent_code, p.name AS parent_name,
       d.manager_user_id, m.name AS manager_name, m.login_id AS manager_login_id, m.is_active AS manager_is_active,
       d.sort_order, d.is_active,
       (SELECT COUNT(*) FROM users u WHERE u.department_id = d.id AND u.is_active = 1) AS user_count,
       (SELECT COUNT(*) FROM departments c WHERE c.parent_id = d.id AND c.is_active = 1) AS child_count`;
const DEPT_FROM = 'FROM departments d LEFT JOIN departments p ON p.id = d.parent_id LEFT JOIN users m ON m.id = d.manager_user_id';

/**
 * parent_id を辿って循環・深さ超過を検出する。
 * @param {object} db
 * @param {number|null} selfId 保存対象の部門 ID（作成時 null）
 * @param {number|null} parentId
 * @returns {'cycle'|'too_deep'|null}
 */
function departmentChainProblem(db, selfId, parentId) {
  let cur = parentId;
  let depth = 0;
  const seen = new Set();
  while (cur !== null && cur !== undefined) {
    if (selfId !== null && cur === selfId) return 'cycle';
    if (seen.has(cur)) return 'cycle';                            // 既存データが循環している場合の保険
    seen.add(cur);
    if (++depth > MAX_DEPTH) return 'too_deep';
    const row = db.get('SELECT parent_id FROM departments WHERE id = ?', cur);
    if (!row) return null;
    cur = row.parent_id == null ? null : Number(row.parent_id);
  }
  return null;
}

/**
 * 部門の入力を検証・正規化する。
 * @param {object} db @param {object} b @param {object|null} existing @param {Details} d @param {{create:boolean}} o
 * @returns {{fields:object, warnings:object[]}}
 */
function normalizeDepartment(db, b, existing, d, { create }) {
  const fields = {}; const warnings = [];
  const code = readString(b, 'code', d, { label: '部門コード', required: true, create, max: 50, pattern: CODE_PATTERN, patternMsg: CODE_PATTERN_MSG });
  if (code !== undefined) {
    if (db.get('SELECT id FROM departments WHERE code = ? AND id <> ?', code, existing?.id ?? 0)) d.add('code', 'この部門コードは既に使われています');
    else fields.code = code;
  }
  const name = readString(b, 'name', d, { label: '部門名', required: true, create, max: 100 });
  if (name !== undefined) fields.name = name;
  const parent = readInt(b, 'parent_id', d, { label: '上位部門', nullable: true, def: create ? null : undefined });
  if (parent !== undefined) {
    if (parent === null) fields.parent_id = null;
    else if (existing && parent === existing.id) d.add('parent_id', '自部門を上位部門に指定することはできません');
    else if (checkRef(db, 'departments', 'id', parent, { changed: existing?.parent_id !== parent, key: 'parent_id', label: '上位部門', d })) {
      const problem = departmentChainProblem(db, existing?.id ?? null, parent);
      if (problem === 'cycle') d.add('parent_id', '上位部門の指定が循環しています（配下の部門は上位部門にできません）');
      else if (problem === 'too_deep') d.add('parent_id', `部門階層が深すぎます（上限 ${MAX_DEPTH} 階層）`);
      else fields.parent_id = parent;
    }
  }
  const mgr = readInt(b, 'manager_user_id', d, { label: '部門長', nullable: true, def: create ? null : undefined });
  if (mgr !== undefined) {
    if (mgr === null) fields.manager_user_id = null;
    else if (checkRef(db, 'users', 'id', mgr, { changed: existing?.manager_user_id !== mgr, key: 'manager_user_id', label: '部門長ユーザー', d })) fields.manager_user_id = mgr;
  }
  const sort = readInt(b, 'sort_order', d, { label: '表示順', min: -999999, max: 999999, def: create ? 0 : undefined });
  if (sort !== undefined) fields.sort_order = sort;
  const active = readFlag(b, 'is_active', d, { label: '有効', def: create ? 1 : undefined });
  if (active !== undefined) fields.is_active = active;
  const merged = { ...(existing ?? {}), ...fields };
  if (merged.is_active === 1 && (merged.manager_user_id === null || merged.manager_user_id === undefined)) {
    warnings.push({ path: 'manager_user_id', message: '部門長が未設定です（DEPT_MANAGER ステップは上位部門の部門長に解決されます）' });
  }
  return { fields, warnings };
}

/* ------------------------------------------------------------------ */
/* accounts / tax_codes / categories / payment_methods / roles          */
/* ------------------------------------------------------------------ */

/** @type {(db:object, b:object, existing:object|null, d:Details, o:{create:boolean}) => {fields:object, warnings:object[]}} */
function normalizeAccount(db, b, existing, d, { create }) {
  const fields = {}; const warnings = [];
  if (create) {
    const code = readString(b, 'code', d, { label: '科目コード', required: true, create, max: 20, pattern: /^[A-Za-z0-9_\-]{1,20}$/, patternMsg: '科目コードは英数字・_・-（20 文字以内）で指定してください' });
    if (code !== undefined) { if (db.get('SELECT code FROM accounts WHERE code = ?', code)) d.add('code', 'この科目コードは既に使われています'); else fields.code = code; }
  } else if ('code' in b && String(b.code ?? '').trim() !== existing.code) d.add('code', '科目コードは変更できません');
  const name = readString(b, 'name', d, { label: '科目名', required: true, create, max: 100 });
  if (name !== undefined) fields.name = name;
  const kind = readEnum(b, 'kind', d, { label: '科目区分', values: ACCOUNT_KINDS, required: true, create });
  if (kind !== undefined) fields.kind = kind;
  const sort = readInt(b, 'sort_order', d, { label: '表示順', min: -999999, max: 999999, def: create ? 0 : undefined });
  if (sort !== undefined) fields.sort_order = sort;
  const active = readFlag(b, 'is_active', d, { label: '有効', def: create ? 1 : undefined });
  if (active !== undefined) fields.is_active = active;
  return { fields, warnings };
}

function normalizeTaxCode(db, b, existing, d, { create }) {
  const fields = {}; const warnings = [];
  if (create) {
    const code = readString(b, 'code', d, { label: '税区分コード', required: true, create, max: 20, pattern: /^[A-Za-z0-9_\-]{1,20}$/, patternMsg: '税区分コードは英数字・_・-（20 文字以内）で指定してください' });
    if (code !== undefined) { if (db.get('SELECT code FROM tax_codes WHERE code = ?', code)) d.add('code', 'この税区分コードは既に使われています'); else fields.code = code; }
  } else if ('code' in b && String(b.code ?? '').trim() !== existing.code) d.add('code', '税区分コードは変更できません');
  const name = readString(b, 'name', d, { label: '税区分名', required: true, create, max: 100 });
  if (name !== undefined) fields.name = name;
  const rate = readInt(b, 'rate', d, { label: '税率（%）', min: 0, max: 100, def: create ? undefined : undefined });
  if (rate !== undefined) fields.rate = rate;
  else if (create && !('rate' in b)) d.add('rate', '税率（%）は必須です');
  if ('deductible_rate' in b) {
    const dr = toInt(b.deductible_rate);
    if (dr === null || !DEDUCTIBLE_RATES.includes(dr)) d.add('deductible_rate', `控除割合は ${DEDUCTIBLE_RATES.join(' / ')} のいずれかを指定してください`);
    else fields.deductible_rate = dr;
  } else if (create) fields.deductible_rate = 100;
  const acc = readString(b, 'tax_account_code', d, { label: '仮払消費税科目', max: 20 });
  if (acc !== undefined) {
    if (acc === null) fields.tax_account_code = null;
    else if (checkRef(db, 'accounts', 'code', acc, { changed: existing?.tax_account_code !== acc, key: 'tax_account_code', label: '仮払消費税科目', d })) fields.tax_account_code = acc;
  } else if (create) fields.tax_account_code = null;
  const from = readDate(b, 'valid_from', d, { label: '有効開始日', def: create ? null : undefined });
  if (from !== undefined) fields.valid_from = from;
  const to = readDate(b, 'valid_to', d, { label: '有効終了日', def: create ? null : undefined });
  if (to !== undefined) fields.valid_to = to;
  const sort = readInt(b, 'sort_order', d, { label: '表示順', min: -999999, max: 999999, def: create ? 0 : undefined });
  if (sort !== undefined) fields.sort_order = sort;
  const active = readFlag(b, 'is_active', d, { label: '有効', def: create ? 1 : undefined });
  if (active !== undefined) fields.is_active = active;
  const merged = { ...(existing ?? {}), ...fields };
  if (merged.valid_from && merged.valid_to && merged.valid_from > merged.valid_to) d.add('valid_to', '有効終了日は開始日以降を指定してください');
  if (Number(merged.rate) > 0 && !merged.tax_account_code) {
    warnings.push({ path: 'tax_account_code', message: '課税の税区分に仮払消費税科目が未設定です（税抜経理テンプレートの仮払消費税行を生成できません）' });
  }
  if (Number(merged.rate) === 0 && Number(merged.deductible_rate) !== 100) {
    warnings.push({ path: 'deductible_rate', message: '税率 0% の税区分では控除割合は使われません' });
  }
  return { fields, warnings };
}

function normalizeCategory(db, b, existing, d, { create }) {
  const fields = {}; const warnings = [];
  const code = readString(b, 'code', d, { label: '区分コード', required: true, create, max: 50, pattern: CODE_PATTERN, patternMsg: CODE_PATTERN_MSG });
  if (code !== undefined) {
    if (db.get('SELECT id FROM expense_categories WHERE code = ? AND id <> ?', code, existing?.id ?? 0)) d.add('code', 'この区分コードは既に使われています');
    else fields.code = code;
  }
  const name = readString(b, 'name', d, { label: '区分名', required: true, create, max: 100 });
  if (name !== undefined) fields.name = name;
  const acc = readString(b, 'account_code', d, { label: '勘定科目', required: true, create, max: 20 });
  if (acc !== undefined && acc !== null) {
    const row = checkRef(db, 'accounts', 'code', acc, { changed: existing?.account_code !== acc, key: 'account_code', label: '勘定科目', d });
    if (row) { fields.account_code = acc; if (row.kind !== 'EXPENSE') warnings.push({ path: 'account_code', message: `科目「${row.name}」は費用科目（EXPENSE）ではありません` }); }
  }
  const tax = readString(b, 'default_tax_code', d, { label: '既定税区分', required: true, create, max: 20 });
  if (tax !== undefined && tax !== null) {
    if (checkRef(db, 'tax_codes', 'code', tax, { changed: existing?.default_tax_code !== tax, key: 'default_tax_code', label: '既定税区分', d })) fields.default_tax_code = tax;
  }
  const sort = readInt(b, 'sort_order', d, { label: '表示順', min: -999999, max: 999999, def: create ? 0 : undefined });
  if (sort !== undefined) fields.sort_order = sort;
  const active = readFlag(b, 'is_active', d, { label: '有効', def: create ? 1 : undefined });
  if (active !== undefined) fields.is_active = active;
  return { fields, warnings };
}

function normalizePaymentMethod(db, b, existing, d, { create }) {
  const fields = {}; const warnings = [];
  const code = readString(b, 'code', d, { label: '支払方法コード', required: true, create, max: 50, pattern: CODE_PATTERN, patternMsg: CODE_PATTERN_MSG });
  if (code !== undefined) {
    if (db.get('SELECT id FROM payment_methods WHERE code = ? AND id <> ?', code, existing?.id ?? 0)) d.add('code', 'この支払方法コードは既に使われています');
    else fields.code = code;
  }
  const name = readString(b, 'name', d, { label: '支払方法名', required: true, create, max: 100 });
  if (name !== undefined) fields.name = name;
  const acc = readString(b, 'credit_account_code', d, { label: '貸方科目', required: true, create, max: 20 });
  if (acc !== undefined && acc !== null) {
    const row = checkRef(db, 'accounts', 'code', acc, { changed: existing?.credit_account_code !== acc, key: 'credit_account_code', label: '貸方科目', d });
    if (row) { fields.credit_account_code = acc; if (!['LIABILITY', 'ASSET'].includes(row.kind)) warnings.push({ path: 'credit_account_code', message: `科目「${row.name}」は負債・資産科目ではありません` }); }
  }
  const st = readEnum(b, 'settlement_type', d, { label: '精算種別', values: SETTLEMENT_TYPES, required: true, create });
  if (st !== undefined) fields.settlement_type = st;
  const sort = readInt(b, 'sort_order', d, { label: '表示順', min: -999999, max: 999999, def: create ? 0 : undefined });
  if (sort !== undefined) fields.sort_order = sort;
  const active = readFlag(b, 'is_active', d, { label: '有効', def: create ? 1 : undefined });
  if (active !== undefined) fields.is_active = active;
  return { fields, warnings };
}

function normalizeRole(db, b, existing, d, { create }) {
  const fields = {}; const warnings = [];
  if (create) {
    const code = readString(b, 'code', d, { label: 'ロールコード', required: true, create, max: 30, pattern: ROLE_CODE_PATTERN, patternMsg: 'ロールコードは英大文字で始まり、英大文字・数字・_ のみ（30 文字以内）で指定してください' });
    if (code !== undefined) { if (db.get('SELECT code FROM roles WHERE code = ?', code)) d.add('code', 'このロールコードは既に使われています'); else fields.code = code; }
    fields.is_system = 0;
  } else {
    if ('code' in b && String(b.code ?? '').trim() !== existing.code) d.add('code', 'ロールコードは変更できません');
    if ('is_system' in b && Number(b.is_system) !== Number(existing.is_system)) d.add('is_system', 'システムロール区分は変更できません');
  }
  const name = readString(b, 'name', d, { label: 'ロール名', required: true, create, max: 100 });
  if (name !== undefined) fields.name = name;
  return { fields, warnings };
}

/**
 * 無効化時の補足警告（参照している有効マスタの件数）。
 */
const DEACTIVATE_WARNINGS = {
  departments: (db, row) => {
    const w = [];
    if (Number(row.user_count) > 0) w.push({ path: 'is_active', message: `この部門に所属する有効ユーザーが ${row.user_count} 人います（提出時に部門が無効だと承認ルートの部門条件・部門長解決に影響します）` });
    if (Number(row.child_count) > 0) w.push({ path: 'is_active', message: `配下に有効な部門が ${row.child_count} 件あります` });
    return w;
  },
  accounts: (db, row) => {
    const w = [];
    const c = Number(db.get('SELECT COUNT(*) AS n FROM expense_categories WHERE account_code = ? AND is_active = 1', row.code).n);
    const p = Number(db.get('SELECT COUNT(*) AS n FROM payment_methods WHERE credit_account_code = ? AND is_active = 1', row.code).n);
    const t = Number(db.get('SELECT COUNT(*) AS n FROM tax_codes WHERE tax_account_code = ? AND is_active = 1', row.code).n);
    if (c) w.push({ path: 'is_active', message: `有効な経費区分 ${c} 件がこの科目を使っています（仕訳の確定時に科目無効でエラーになります）` });
    if (p) w.push({ path: 'is_active', message: `有効な支払方法 ${p} 件がこの科目を貸方科目にしています` });
    if (t) w.push({ path: 'is_active', message: `有効な税区分 ${t} 件がこの科目を仮払消費税科目にしています` });
    return w;
  },
  tax_codes: (db, row) => {
    const c = Number(db.get('SELECT COUNT(*) AS n FROM expense_categories WHERE default_tax_code = ? AND is_active = 1', row.code).n);
    return c ? [{ path: 'is_active', message: `有効な経費区分 ${c} 件がこの税区分を既定にしています（明細入力時の自動設定が無効な税区分になります）` }] : [];
  },
};

/**
 * 支払方法の精算種別（settlement_type）変更ガード（SPEC 5 章 支払要否は派生値 / 7.3 / v1.3）。
 * 提出済み（DRAFT / REJECTED / CANCELLED 以外。PAID も含む = 確定取消で JOURNALIZED / APPROVED に戻り再判定されるため）の
 * 申請明細から参照されている支払方法の精算種別は変更できない（409 IN_USE）。
 * 変えると支払要否が事後に反転し、支払待ちの申請が支払仕訳を作れなくなる／支払仕訳なしの PAID が生じるため。
 * DRAFT のみが参照している場合は提出時に再評価されるので許可する。
 * @param {object} db
 * @param {object} before 更新前の行
 * @param {object} fields 更新するフィールド
 */
function guardPaymentMethodUpdate(db, before, fields) {
  if (fields.settlement_type === undefined || fields.settlement_type === before.settlement_type) return;
  const row = db.get(
    `SELECT COUNT(*) AS n, MIN(r.report_no) AS example FROM expense_lines l JOIN expense_reports r ON r.id = l.report_id
      WHERE l.payment_method_id = ? AND r.status NOT IN ('DRAFT', 'REJECTED', 'CANCELLED')`, before.id);
  const n = Number(row?.n ?? 0);
  if (n === 0) return;
  throw new HttpError(409, 'IN_USE',
    `支払方法「${before.name}」は提出済みの申請明細 ${n} 件（例: ${row.example ?? '—'}）から参照されているため精算種別を変更できません。` +
    '精算種別を変える場合はこの支払方法を無効化し、新しい支払方法を作成してください',
    [{ table: 'expense_lines', column: 'payment_method_id', label: '申請明細（提出済・仕訳済・支払済）', count: n, example_report_no: row.example ?? null }]);
}

/**
 * 単純マスタの定義。
 *   table / pk / label / refKind（refs.js の kind。無効化・削除時の JSON 参照検査）/ hasActive / list 用 SQL / normalize
 *   / guardUpdate（任意。検証後・更新前に呼ぶ追加ガード。409 を投げてよい）
 */
const REGISTRY = {
  departments: {
    table: 'departments', pk: 'id', label: '部門', refKind: 'department', hasActive: true,
    select: DEPT_SELECT, from: DEPT_FROM, alias: 'd', order: 'd.sort_order, d.id', qCols: ['d.code', 'd.name'],
    normalize: normalizeDepartment,
  },
  accounts: {
    table: 'accounts', pk: 'code', label: '勘定科目', refKind: 'account', hasActive: true,
    select: 'SELECT a.code, a.name, a.kind, a.is_active, a.sort_order', from: 'FROM accounts a', alias: 'a', order: 'a.sort_order, a.code', qCols: ['a.code', 'a.name'],
    normalize: normalizeAccount,
    extraFilters: (query) => (ACCOUNT_KINDS.includes(query.kind) ? { where: ['a.kind = ?'], params: [query.kind] } : {}),
  },
  tax_codes: {
    table: 'tax_codes', pk: 'code', label: '税区分', refKind: 'tax_code', hasActive: true,
    select: `SELECT t.code, t.name, t.rate, t.deductible_rate, t.tax_account_code, a.name AS tax_account_name, t.valid_from, t.valid_to, t.is_active, t.sort_order`,
    from: 'FROM tax_codes t LEFT JOIN accounts a ON a.code = t.tax_account_code', alias: 't', order: 't.sort_order, t.code', qCols: ['t.code', 't.name'],
    normalize: normalizeTaxCode,
  },
  categories: {
    table: 'expense_categories', pk: 'id', label: '経費区分', refKind: 'category', hasActive: true,
    select: `SELECT c.id, c.code, c.name, c.account_code, a.name AS account_name, c.default_tax_code, t.name AS default_tax_code_name, c.is_active, c.sort_order`,
    from: 'FROM expense_categories c LEFT JOIN accounts a ON a.code = c.account_code LEFT JOIN tax_codes t ON t.code = c.default_tax_code',
    alias: 'c', order: 'c.sort_order, c.id', qCols: ['c.code', 'c.name'],
    normalize: normalizeCategory,
  },
  payment_methods: {
    table: 'payment_methods', pk: 'id', label: '支払方法', refKind: 'payment_method', hasActive: true,
    select: `SELECT p.id, p.code, p.name, p.credit_account_code, a.name AS credit_account_name, p.settlement_type, p.is_active, p.sort_order`,
    from: 'FROM payment_methods p LEFT JOIN accounts a ON a.code = p.credit_account_code', alias: 'p', order: 'p.sort_order, p.id', qCols: ['p.code', 'p.name'],
    normalize: normalizePaymentMethod,
    guardUpdate: guardPaymentMethodUpdate,
  },
  roles: {
    table: 'roles', pk: 'code', label: 'ロール', refKind: 'role', hasActive: false,
    select: `SELECT r.code, r.name, r.is_system,
       (SELECT COUNT(*) FROM user_roles ur JOIN users u ON u.id = ur.user_id WHERE ur.role_code = r.code AND u.is_active = 1) AS user_count`,
    from: 'FROM roles r', alias: 'r', order: 'r.is_system DESC, r.code', qCols: ['r.code', 'r.name'],
    normalize: normalizeRole,
  },
};

/**
 * 単純マスタの 1 件取得（無ければ null）。
 * @param {object} db @param {object} m @param {*} pk
 * @returns {object|null}
 */
function simpleDetail(db, m, pk) {
  const row = db.get(`${m.select} ${m.from} WHERE ${m.alias}.${m.pk} = ?`, pk);
  return row ? { ...row } : null;
}

/* ------------------------------------------------------------------ */
/* approval_routes                                                     */
/* ------------------------------------------------------------------ */

/**
 * ルート行を応答形にする（JSON 列はパース済みオブジェクトで返す）。
 * @param {object} r
 * @returns {object}
 */
function shapeRoute(r) {
  return {
    id: Number(r.id), code: r.code, name: r.name, priority: Number(r.priority), is_default: Number(r.is_default), is_active: Number(r.is_active),
    condition_json: parseJson(r.condition_json, null), steps_json: parseJson(r.steps_json, []),
    description: r.description ?? null, updated_at: r.updated_at, report_count: Number(r.report_count ?? 0),
  };
}

const ROUTE_SELECT = 'SELECT r.*, (SELECT COUNT(*) FROM expense_reports e WHERE e.route_id = r.id) AS report_count';
const ROUTE_LIST = { select: ROUTE_SELECT, from: 'FROM approval_routes r', alias: 'r', order: 'r.priority, r.id', qCols: ['r.code', 'r.name', 'r.description'], hasActive: true };

/** @param {object} db @param {number} id @returns {object|null} */
function routeDetail(db, id) {
  const r = db.get(`${ROUTE_SELECT} FROM approval_routes r WHERE r.id = ?`, id);
  return r ? shapeRoute(r) : null;
}

/**
 * validateRoute / validateTemplate の errors を 422（TOO_LARGE / PAYLOAD_TOO_LARGE は 413）に変換して投げる。
 * @param {Array<{path:string, message:string, code?:string}>} errors
 * @param {string} message
 */
function throwValidatorErrors(errors, message) {
  const items = errors.map((e) => detail(e.path, e.message));
  if (errors.some((e) => e.code === 'TOO_LARGE' || e.code === 'PAYLOAD_TOO_LARGE')) {
    throw new HttpError(413, 'VALIDATION', 'JSON 定義が 64 KB を超えています', items);
  }
  throw validationError(items, message);
}

/**
 * 承認ルートの保存（作成・更新共通）。
 * @param {object} ctx @param {number|null} id 更新対象（作成時 null） @param {object} body
 * @returns {object} ルート詳細 + warnings
 */
function saveRoute(ctx, id, body) {
  const { db, tx, now } = ctx;
  const b = body ?? {};
  const create = id === null;
  return tx(() => {
    const existing = create ? null : routeDetail(db, id);
    if (!create && !existing) throw notFound('承認ルートが見つかりません');
    const d = new Details();
    const isDefault = readFlag(b, 'is_default', d, { label: '既定ルート', def: create ? 0 : existing.is_default });
    const isActive = readFlag(b, 'is_active', d, { label: '有効', def: create ? 1 : existing.is_active });
    const description = readString(b, 'description', d, { label: '説明', max: 500 });
    d.throwIfAny();

    const jsonTouched = ['condition_json', 'condition', 'steps_json', 'steps'].some((k) => k in b);
    const candidate = {
      id: existing?.id ?? null,
      code: 'code' in b ? b.code : existing?.code,
      name: 'name' in b ? b.name : existing?.name,
      priority: 'priority' in b ? b.priority : existing?.priority,
      condition_json: 'condition_json' in b ? b.condition_json : 'condition' in b ? b.condition : existing?.condition_json ?? null,
      steps_json: 'steps_json' in b ? b.steps_json : 'steps' in b ? b.steps : existing?.steps_json,
    };
    const masters = loadMasters(db);
    masters.approval_routes = db.all('SELECT id, code, name, priority, is_active FROM approval_routes').map((r) => ({ ...r }));
    const v = validateRoute(candidate, masters);
    // 無効化だけの操作（JSON に触れていない）は、定義が古くて検証に落ちても通す（無効化は常に可能にする）。
    // その場合は定義に関する警告（priority 重複等）も出さない（無効化するルートには意味が無いため。I0 調整）
    const tolerate = !create && !jsonTouched && isActive === 0;
    const warnings = tolerate ? [] : [...v.warnings];
    if (!v.ok) {
      if (!tolerate) throwValidatorErrors(v.errors, '承認ルートの定義に誤りがあります');
      for (const e of v.errors) warnings.push({ path: e.path, message: `（無効化のため無視）${e.message}` });
    }
    const code = String(candidate.code).trim();
    const dup = db.get('SELECT id FROM approval_routes WHERE code = ? AND id <> ?', code, existing?.id ?? 0);
    if (dup) throw validationError([detail('code', 'このルートコードは既に使われています')]);

    const condJson = tolerate && !v.ok ? JSON.stringify(existing.condition_json) : JSON.stringify(v.normalized.condition);
    const stepsJson = tolerate && !v.ok ? JSON.stringify(existing.steps_json) : JSON.stringify(v.normalized.steps);
    if (isDefault === 1 && isActive === 1) {
      db.run('UPDATE approval_routes SET is_default = 0 WHERE is_default = 1 AND is_active = 1 AND id <> ?', existing?.id ?? 0);
    }
    let savedId = id;
    if (create) {
      const r = db.run(
        `INSERT INTO approval_routes(code, name, priority, is_default, is_active, condition_json, steps_json, description, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        code, String(candidate.name).trim(), toInt(candidate.priority), isDefault, isActive, condJson, stepsJson, description ?? null, now);
      savedId = Number(r.lastInsertRowid);
    } else {
      db.run(
        `UPDATE approval_routes SET code = ?, name = ?, priority = ?, is_default = ?, is_active = ?, condition_json = ?, steps_json = ?, description = ?, updated_at = ?
          WHERE id = ?`,
        code, String(candidate.name).trim(), toInt(candidate.priority), isDefault, isActive, condJson, stepsJson,
        description === undefined ? existing.description : description, now, id);
    }
    const after = routeDetail(db, savedId);
    const defaults = Number(db.get('SELECT COUNT(*) AS n FROM approval_routes WHERE is_default = 1 AND is_active = 1').n);
    if (defaults === 0) warnings.push({ path: 'is_default', message: '有効な既定ルートがありません。条件に一致しない申請は提出時に NO_ROUTE になります' });
    if (create) audit(ctx, 'MASTER_CREATE', 'approval_routes', savedId, { after });
    else {
      const deactivating = existing.is_active === 1 && after.is_active === 0;
      audit(ctx, deactivating ? 'MASTER_DISABLE' : 'MASTER_UPDATE', 'approval_routes', savedId, { before: existing, after });
    }
    return { ...after, warnings };
  });
}

/* ------------------------------------------------------------------ */
/* journal_templates                                                   */
/* ------------------------------------------------------------------ */

/**
 * テンプレート行を応答形にする（lines_json はパース済み配列）。
 * @param {object} t
 * @returns {object}
 */
function shapeTemplate(t) {
  return {
    id: Number(t.id), code: t.code, name: t.name, event: t.event, tax_mode: t.tax_mode, entry_date_source: t.entry_date_source,
    description_template: t.description_template ?? null, lines_json: parseJson(t.lines_json, []),
    is_default: Number(t.is_default), is_active: Number(t.is_active), updated_at: t.updated_at, entry_count: Number(t.entry_count ?? 0),
  };
}

const TEMPLATE_SELECT = 'SELECT t.*, (SELECT COUNT(*) FROM journal_entries e WHERE e.template_id = t.id) AS entry_count';
const TEMPLATE_LIST = { select: TEMPLATE_SELECT, from: 'FROM journal_templates t', alias: 't', order: 't.event, t.is_default DESC, t.id', qCols: ['t.code', 't.name'], hasActive: true };

/** @param {object} db @param {number} id @returns {object|null} */
function templateDetail(db, id) {
  const t = db.get(`${TEMPLATE_SELECT} FROM journal_templates t WHERE t.id = ?`, id);
  return t ? shapeTemplate(t) : null;
}

/**
 * 仕訳テンプレートの保存（作成・更新共通）。
 * @param {object} ctx @param {number|null} id @param {object} body
 * @returns {object} テンプレート詳細 + warnings
 */
function saveTemplate(ctx, id, body) {
  const { db, tx, now } = ctx;
  const b = body ?? {};
  const create = id === null;
  return tx(() => {
    const existing = create ? null : templateDetail(db, id);
    if (!create && !existing) throw notFound('仕訳テンプレートが見つかりません');
    const d = new Details();
    const isDefault = readFlag(b, 'is_default', d, { label: '既定テンプレート', def: create ? 0 : existing.is_default });
    const isActive = readFlag(b, 'is_active', d, { label: '有効', def: create ? 1 : existing.is_active });
    d.throwIfAny();

    const jsonTouched = 'lines_json' in b || 'lines' in b;
    const pick = (k, alt) => (k in b ? b[k] : alt !== undefined && alt in b ? b[alt] : existing?.[k]);
    const candidate = {
      code: pick('code'), name: pick('name'), event: pick('event'), tax_mode: pick('tax_mode'), entry_date_source: pick('entry_date_source'),
      description_template: pick('description_template'), lines_json: pick('lines_json', 'lines'),
    };
    if (typeof candidate.code === 'string') candidate.code = candidate.code.trim();
    if (typeof candidate.name === 'string') candidate.name = candidate.name.trim();
    const v = validateTemplate(candidate, loadMasters(db));
    const errors = [...v.errors];
    if (typeof candidate.code === 'string' && candidate.code !== '' && !CODE_PATTERN.test(candidate.code)) errors.push({ path: 'code', message: CODE_PATTERN_MSG });
    // 無効化だけの操作は古い定義でも通し、定義に関する警告も出さない（I0 調整）
    const tolerate = !create && !jsonTouched && isActive === 0;
    const warnings = tolerate ? [] : [...v.warnings];
    if (errors.length) {
      if (!tolerate) throwValidatorErrors(errors, '仕訳テンプレートの定義に誤りがあります');
      for (const e of errors) warnings.push({ path: e.path, message: `（無効化のため無視）${e.message}` });
    }
    const dup = db.get('SELECT id FROM journal_templates WHERE code = ? AND id <> ?', candidate.code, existing?.id ?? 0);
    if (dup) throw validationError([detail('code', 'このテンプレートコードは既に使われています')]);

    let linesJson;
    if (tolerate && errors.length) linesJson = JSON.stringify(existing.lines_json);
    else linesJson = JSON.stringify(parseLinesJson(candidate.lines_json).rules.map(completeLineRule));
    if (isDefault === 1 && isActive === 1) {
      db.run('UPDATE journal_templates SET is_default = 0 WHERE event = ? AND is_default = 1 AND is_active = 1 AND id <> ?', candidate.event, existing?.id ?? 0);
    }
    let savedId = id;
    if (create) {
      const r = db.run(
        `INSERT INTO journal_templates(code, name, event, tax_mode, entry_date_source, description_template, lines_json, is_default, is_active, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        candidate.code, candidate.name, candidate.event, candidate.tax_mode, candidate.entry_date_source, candidate.description_template ?? null,
        linesJson, isDefault, isActive, now);
      savedId = Number(r.lastInsertRowid);
    } else {
      db.run(
        `UPDATE journal_templates SET code = ?, name = ?, event = ?, tax_mode = ?, entry_date_source = ?, description_template = ?, lines_json = ?,
                is_default = ?, is_active = ?, updated_at = ? WHERE id = ?`,
        candidate.code, candidate.name, candidate.event, candidate.tax_mode, candidate.entry_date_source, candidate.description_template ?? null,
        linesJson, isDefault, isActive, now, id);
    }
    const after = templateDetail(db, savedId);
    for (const ev of ['APPROVAL', 'PAYMENT']) {
      const n = Number(db.get('SELECT COUNT(*) AS n FROM journal_templates WHERE event = ? AND is_default = 1 AND is_active = 1', ev).n);
      if (n === 0 && (ev === after.event || (existing && ev === existing.event))) {
        warnings.push({ path: 'is_default', message: `${ev === 'APPROVAL' ? '承認仕訳' : '支払仕訳'}（${ev}）の有効な既定テンプレートがありません` });
      }
    }
    if (create) audit(ctx, 'MASTER_CREATE', 'journal_templates', savedId, { after });
    else {
      const deactivating = existing.is_active === 1 && after.is_active === 0;
      audit(ctx, deactivating ? 'MASTER_DISABLE' : 'MASTER_UPDATE', 'journal_templates', savedId, { before: existing, after });
    }
    return { ...after, warnings };
  });
}

/* ------------------------------------------------------------------ */
/* 汎用エントリ（API 層はこれを呼ぶ）                                    */
/* ------------------------------------------------------------------ */

/**
 * マスタキーを検証する。
 * @param {string} key
 * @returns {string}
 */
function requireKey(key) {
  if (!MASTER_KEYS.includes(key)) throw notFound(`マスタが見つかりません: ${key}`);
  return key;
}

/**
 * マスタ一覧（非有効を含む）。query: is_active=0|1 / q / limit / offset（users は department_id / role、accounts は kind も可）
 * @param {object} ctx @param {string} key @param {object} [query]
 * @returns {{items:object[], total:number, limit:number, offset:number}}
 */
export function list(ctx, key, query = {}) {
  requireKey(key);
  const { db } = ctx;
  if (key === 'users') return listUsers(ctx, query);
  if (key === 'approval_routes') { const r = listRows(db, ROUTE_LIST, query); r.items = r.items.map(shapeRoute); return r; }
  if (key === 'journal_templates') {
    const extra = ['APPROVAL', 'PAYMENT'].includes(query.event) ? { where: ['t.event = ?'], params: [query.event] } : {};
    const r = listRows(db, TEMPLATE_LIST, query, extra); r.items = r.items.map(shapeTemplate); return r;
  }
  const m = REGISTRY[key];
  return listRows(db, m, query, m.extraFilters ? m.extraFilters(query) : {});
}

/**
 * マスタ 1 件取得。
 * @param {object} ctx @param {string} key @param {number|string} pk
 * @returns {object}
 */
export function get(ctx, key, pk) {
  requireKey(key);
  const { db } = ctx;
  let row;
  if (key === 'users') row = userDetail(db, pk);
  else if (key === 'approval_routes') row = routeDetail(db, pk);
  else if (key === 'journal_templates') row = templateDetail(db, pk);
  else row = simpleDetail(db, REGISTRY[key], pk);
  if (!row) throw notFound(`${labelOf(key)}が見つかりません`);
  return row;
}

/** @param {string} key @returns {string} */
function labelOf(key) {
  return key === 'users' ? 'ユーザー' : key === 'approval_routes' ? '承認ルート' : key === 'journal_templates' ? '仕訳テンプレート' : REGISTRY[key].label;
}

/**
 * マスタ作成（users のみ Promise を返す）。
 * @param {object} ctx @param {string} key @param {object} body
 * @returns {object|Promise<object>} 作成後の行 + warnings
 */
export function create(ctx, key, body = {}) {
  requireKey(key);
  if (key === 'users') return createUser(ctx, body);
  if (key === 'approval_routes') return saveRoute(ctx, null, body);
  if (key === 'journal_templates') return saveTemplate(ctx, null, body);
  const m = REGISTRY[key];
  const { db, tx } = ctx;
  const b = body ?? {};
  return tx(() => {
    const d = new Details();
    const { fields, warnings } = m.normalize(db, b, null, d, { create: true });
    d.throwIfAny();
    const cols = Object.keys(fields);
    const r = db.run(`INSERT INTO ${m.table}(${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, ...cols.map((c) => fields[c]));
    const pk = m.pk === 'id' ? Number(r.lastInsertRowid) : fields.code;
    const after = simpleDetail(db, m, pk);
    audit(ctx, 'MASTER_CREATE', m.table, pk, { after });
    return { ...after, warnings };
  });
}

/**
 * マスタ更新。is_active 1→0 のときは有効なルート・テンプレートからの JSON 参照があれば 409 IN_USE。
 * @param {object} ctx @param {string} key @param {number|string} pk @param {object} body
 * @returns {object} 更新後の行 + warnings
 */
export function update(ctx, key, pk, body = {}) {
  requireKey(key);
  if (key === 'users') return updateUser(ctx, pk, body);
  if (key === 'approval_routes') return saveRoute(ctx, pk, body);
  if (key === 'journal_templates') return saveTemplate(ctx, pk, body);
  const m = REGISTRY[key];
  const { db, tx } = ctx;
  const b = body ?? {};
  return tx(() => {
    const before = simpleDetail(db, m, pk);
    if (!before) throw notFound(`${m.label}が見つかりません`);
    const d = new Details();
    const { fields, warnings } = m.normalize(db, b, before, d, { create: false });
    d.throwIfAny();
    if (m.guardUpdate) m.guardUpdate(db, before, fields);
    const deactivating = m.hasActive && Number(before.is_active) === 1 && fields.is_active === 0;
    if (deactivating && m.refKind) throwIfJsonRefs(db, m.refKind, pk, `${m.label}「${before.name}」`);
    const cols = Object.keys(fields);
    if (cols.length) db.run(`UPDATE ${m.table} SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE ${m.pk} = ?`, ...cols.map((c) => fields[c]), pk);
    const after = simpleDetail(db, m, pk);
    if (deactivating && DEACTIVATE_WARNINGS[key]) warnings.push(...DEACTIVATE_WARNINGS[key](db, after));
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      audit(ctx, deactivating ? 'MASTER_DISABLE' : 'MASTER_UPDATE', m.table, pk, { before, after });
    }
    return { ...after, warnings };
  });
}

/**
 * マスタ削除。参照（FK / JSON）があれば 409 IN_USE、無ければ物理削除。users は無効化のみ（disableUser）。
 * システムロールは削除不可（409 IN_USE）。
 * @param {object} ctx @param {string} key @param {number|string} pk
 * @returns {object} users: ユーザー詳細 + affected_tasks / 他: { deleted:1, table, id|code, code, name }
 */
export function remove(ctx, key, pk) {
  requireKey(key);
  if (key === 'users') return disableUser(ctx, pk);
  const { db, tx } = ctx;
  return tx(() => {
    let before; let table; let pkCol; let refKind;
    if (key === 'approval_routes') { before = routeDetail(db, pk); table = 'approval_routes'; pkCol = 'id'; refKind = null; }
    else if (key === 'journal_templates') { before = templateDetail(db, pk); table = 'journal_templates'; pkCol = 'id'; refKind = null; }
    else { const m = REGISTRY[key]; before = simpleDetail(db, m, pk); table = m.table; pkCol = m.pk; refKind = m.refKind; }
    const label = `${labelOf(key)}「${before?.name ?? pk}」`;
    if (!before) throw notFound(`${labelOf(key)}が見つかりません`);
    if (key === 'roles' && Number(before.is_system) === 1) {
      throw new HttpError(409, 'IN_USE', `システムロール「${before.code}」は削除できません（ADMIN / ACCOUNTING / EXECUTIVE は本体の権限判定で使用しています）`,
        [{ table: 'roles', code: before.code, name: before.name, reason: 'SYSTEM_ROLE' }]);
    }
    const refs = [...fkRefs(db, key, pk), ...(refKind ? findJsonRefs(db, refKind, pk) : [])];
    if (refs.length) throw inUseError(label, refs, '削除');
    db.run(`DELETE FROM ${table} WHERE ${pkCol} = ?`, pk);
    audit(ctx, 'MASTER_DISABLE', table, pk, { before, after: null, deleted: 1 });
    return { deleted: 1, table, [pkCol]: pkCol === 'id' ? Number(pk) : pk, code: before.code, name: before.name };
  });
}

/* ------------------------------------------------------------------ */
/* settings                                                            */
/* ------------------------------------------------------------------ */

/**
 * 設定を取得する（GET /api/masters の settings と同じ型）。
 * @param {object} ctx
 * @returns {{company_name:string, tax_rounding:string, fiscal_year_start_month:number, small_amount_special:number, show_demo_hint:number}}
 */
export function getSettings(ctx) {
  return loadMasters(ctx.db).settings;
}

/**
 * 設定を更新する（許可キーのみ・部分更新）。変更があれば SETTINGS_UPDATE に before/after（変更キーのみ）を記録。
 * @param {object} ctx
 * @param {object} body
 * @returns {object} 更新後の設定 + changed: string[]
 */
export function updateSettings(ctx, body = {}) {
  const { db, tx } = ctx;
  const b = body ?? {};
  const d = new Details();
  const next = {};
  for (const k of Object.keys(b)) {
    if (!SETTING_KEYS.includes(k)) { d.add(k, `設定キー「${k}」は変更できません（許可: ${SETTING_KEYS.join(' / ')}）`); continue; }
    const v = b[k];
    switch (k) {
      case 'company_name': {
        if (typeof v !== 'string' || v.trim() === '' || v.trim().length > 100) d.add(k, '会社名は 1〜100 文字で指定してください');
        else next[k] = v.trim();
        break;
      }
      case 'tax_rounding': {
        if (!TAX_ROUNDINGS.includes(v)) d.add(k, `税額の丸め方式は ${TAX_ROUNDINGS.join(' / ')} のいずれかを指定してください`);
        else next[k] = v;
        break;
      }
      case 'fiscal_year_start_month': {
        const n = toInt(v);
        if (n === null || n < 1 || n > 12) d.add(k, '年度開始月は 1〜12 の整数で指定してください');
        else next[k] = String(n);
        break;
      }
      case 'small_amount_special':
      case 'show_demo_hint': {
        const f = readFlag({ [k]: v }, k, d, { label: k === 'small_amount_special' ? '少額特例' : 'デモヒント表示' });
        if (f !== undefined) next[k] = String(f);
        break;
      }
      default: break;
    }
  }
  d.throwIfAny();
  return tx(() => {
    const rows = Object.fromEntries(db.all('SELECT key, value FROM app_settings').map((r) => [r.key, r.value]));
    const before = {}; const after = {}; const changed = [];
    for (const [k, v] of Object.entries(next)) {
      if ((rows[k] ?? null) === v) continue;
      before[k] = rows[k] ?? null; after[k] = v; changed.push(k);
      db.run('INSERT INTO app_settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, v);
    }
    if (changed.length) audit(ctx, 'SETTINGS_UPDATE', 'app_settings', changed.join(','), { before, after });
    return { ...loadMasters(db).settings, changed };
  });
}

/* ------------------------------------------------------------------ */
/* audit_logs                                                          */
/* ------------------------------------------------------------------ */

/**
 * 翌日の日付（YYYY-MM-DD）。
 * @param {string} dateStr
 * @returns {string}
 */
function nextDay(dateStr) {
  const [y, m, dd] = dateStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, dd + 1));
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`;
}

/**
 * 監査ログ検索（追記専用テーブル。並びは新しい順）。
 * query: from / to（YYYY-MM-DD。created_at の日付で絞る）/ user_id / action（カンマ区切り可）/ target_type / target_id / q / limit / offset
 * @param {object} ctx @param {object} [query]
 * @returns {{items:object[], total:number, limit:number, offset:number}}
 */
export function auditLogs(ctx, query = {}) {
  const { db } = ctx;
  const d = new Details();
  const where = []; const params = [];
  if (query.from) { if (!isDateStr(query.from)) d.add('from', 'from は YYYY-MM-DD で指定してください'); else { where.push('a.created_at >= ?'); params.push(`${query.from}T00:00:00`); } }
  if (query.to) { if (!isDateStr(query.to)) d.add('to', 'to は YYYY-MM-DD で指定してください'); else { where.push('a.created_at < ?'); params.push(`${nextDay(query.to)}T00:00:00`); } }
  if (query.user_id !== undefined && query.user_id !== '') {
    const uid = toInt(query.user_id);
    if (uid === null) d.add('user_id', 'user_id は整数で指定してください'); else { where.push('a.user_id = ?'); params.push(uid); }
  }
  if (query.action && String(query.action).trim()) {
    const acts = String(query.action).split(',').map((s) => s.trim()).filter(Boolean);
    where.push(`a.action IN (${acts.map(() => '?').join(', ')})`); params.push(...acts);
  }
  if (query.target_type && String(query.target_type).trim()) { where.push('a.target_type = ?'); params.push(String(query.target_type).trim()); }
  if (query.target_id !== undefined && query.target_id !== '') { where.push('a.target_id = ?'); params.push(String(query.target_id)); }
  if (query.q && String(query.q).trim()) {
    where.push(`(a.action LIKE ? ESCAPE '\\' OR a.target_type LIKE ? ESCAPE '\\' OR a.target_id LIKE ? ESCAPE '\\' OR a.detail_json LIKE ? ESCAPE '\\' OR u.login_id LIKE ? ESCAPE '\\' OR u.name LIKE ? ESCAPE '\\')`);
    for (let i = 0; i < 6; i++) params.push(likeParam(String(query.q).trim()));
  }
  d.throwIfAny();
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const { limit, offset } = paginate(query);
  const from = 'FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id';
  const total = Number(db.get(`SELECT COUNT(*) AS n ${from} ${whereSql}`, ...params).n);
  const items = db.all(
    `SELECT a.id, a.user_id, u.login_id AS user_login_id, u.name AS user_name, a.ip, a.action, a.target_type, a.target_id, a.detail_json, a.created_at
       ${from} ${whereSql} ORDER BY a.created_at DESC, a.id DESC LIMIT ? OFFSET ?`, ...params, limit, offset)
    .map((r) => ({
      id: Number(r.id), user_id: r.user_id == null ? null : Number(r.user_id), user_login_id: r.user_login_id ?? null, user_name: r.user_name ?? null,
      ip: r.ip ?? null, action: r.action, target_type: r.target_type ?? null, target_id: r.target_id ?? null,
      detail: parseJson(r.detail_json, null), created_at: r.created_at,
    }));
  return { items, total, limit, offset };
}

/* ------------------------------------------------------------------ */
/* backup                                                              */
/* ------------------------------------------------------------------ */

/**
 * バックアップ（SPEC 11.8）。`VACUUM INTO 'data/backup-YYYYMMDD-HHmmss.db'` を実行しファイル名を返す。
 * VACUUM はトランザクション内で実行できないため tx の外で行い、監査 BACKUP は完了後に別 tx で記録する。
 * @param {object} ctx ctx.config.dataDir（または opts.dir）に出力する
 * @param {{dir?:string}} [opts]
 * @returns {{file_name:string, path:string, size_bytes:number, created_at:string}}
 */
export function backup(ctx, opts = {}) {
  const { db } = ctx;
  const dir = opts.dir ?? ctx.config?.dataDir;
  if (!dir) throw new HttpError(500, 'INTERNAL', 'バックアップ先ディレクトリが設定されていません');
  if (db.isTransaction) throw new Error('backup はトランザクション外で呼び出してください');
  fs.mkdirSync(dir, { recursive: true });
  const digits = String(ctx.now).replace(/\D/g, '');            // 2026-09-05T15:48:14+09:00 → 20260905154814...
  const stamp = `${digits.slice(0, 8)}-${digits.slice(8, 14)}`;
  let fileName = `backup-${stamp}.db`;
  for (let n = 2; fs.existsSync(path.join(dir, fileName)); n++) fileName = `backup-${stamp}-${n}.db`;
  const full = path.join(dir, fileName);
  db.prepare('VACUUM INTO ?').run(full);
  const size = fs.statSync(full).size;
  db.tx(() => audit(ctx, 'BACKUP', 'database', fileName, { file_name: fileName, size_bytes: size }));
  return { file_name: fileName, path: full, size_bytes: size, created_at: ctx.now };
}
