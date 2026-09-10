/**
 * src/db.js — DB オープン・トランザクションヘルパ・マイグレーション・初期データ投入
 *
 * 役割:
 *   - openDb(dbPath): node:sqlite で開き PRAGMA（SPEC 11.1）を適用。foreign_keys=1 を assert。
 *     戻り値の db には次の便利メソッドを付与する:
 *       db.tx(fn)                 … 同期トランザクション（BEGIN IMMEDIATE / COMMIT / ROLLBACK。入れ子は参加）
 *       db.run(sql, ...params)    … prepare().run()  （params は util.bind() で正規化）
 *       db.get(sql, ...params)    … prepare().get()
 *       db.all(sql, ...params)    … prepare().all()
 *   - migrate(db): PRAGMA user_version による版管理。v1 = SPEC 4.1 / 4.2 の全テーブル・制約・インデックス、
 *     v2 = approval_task_candidates.delegate_user_id（委任先スナップショット。v1.3）
 *   - initDatabase(db, { demoMode }): 新規 DB（users が空）のとき seed.js の seedMasters と
 *     src/seed-samples.js（存在すれば）の seedSamples を 1 トランザクションで投入
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { bind } from './util.js';

/**
 * 同期トランザクションヘルパを db にバインドして生成する（SPEC 11.1 のコードそのまま）。
 * @param {DatabaseSync} db
 * @returns {<T>(fn: () => T) => T}
 */
export function createTx(db) {
  return function tx(fn) {
    if (db.isTransaction) return fn();                       // 入れ子は参加
    db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      if (r && typeof r.then === 'function') throw new Error('tx callback must be sync');
      db.exec('COMMIT'); return r;
    } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e; }
  };
}

/**
 * DB を開き、PRAGMA を適用し、ヘルパメソッドを付与して返す。
 * @param {string} dbPath ファイルパス（':memory:' も可）
 * @returns {DatabaseSync & {tx: Function, run: Function, get: Function, all: Function}}
 */
export function openDb(dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath, { enableForeignKeyConstraints: true });
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
  const fk = db.prepare('PRAGMA foreign_keys').get();
  assert.equal(Number(fk.foreign_keys), 1, 'PRAGMA foreign_keys が有効になっていません');

  db.tx = createTx(db);
  /** @param {string} sql @param {...*} params */
  db.run = (sql, ...params) => db.prepare(sql).run(...bind(params));
  /** @param {string} sql @param {...*} params */
  db.get = (sql, ...params) => db.prepare(sql).get(...bind(params));
  /** @param {string} sql @param {...*} params */
  db.all = (sql, ...params) => db.prepare(sql).all(...bind(params));
  return db;
}

/* ------------------------------------------------------------------ */
/* マイグレーション                                                    */
/* ------------------------------------------------------------------ */

/** v1: SPEC 4.1 のテーブルと 4.2 のインデックス */
const SQL_V1 = `
-- ロール（ADMIN / ACCOUNTING / EXECUTIVE + 任意追加）
CREATE TABLE roles (
  code       TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  is_system  INTEGER NOT NULL DEFAULT 0 CHECK(is_system IN (0,1))
);

-- 部門（manager_user_id は users を参照。users → departments と循環するため DEFERRABLE）
CREATE TABLE departments (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  code             TEXT NOT NULL UNIQUE,
  name             TEXT NOT NULL,
  parent_id        INTEGER REFERENCES departments(id),
  manager_user_id  INTEGER REFERENCES users(id) DEFERRABLE INITIALLY DEFERRED,
  sort_order       INTEGER NOT NULL DEFAULT 0,
  is_active        INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1))
);

-- ユーザー
CREATE TABLE users (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  login_id              TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash         TEXT NOT NULL,
  password_salt         TEXT NOT NULL,
  name                  TEXT NOT NULL,
  email                 TEXT,
  department_id         INTEGER REFERENCES departments(id),
  is_active             INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1)),
  must_change_password  INTEGER NOT NULL DEFAULT 0 CHECK(must_change_password IN (0,1)),
  delegate_user_id      INTEGER REFERENCES users(id),
  delegate_from         TEXT,
  delegate_to           TEXT,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL
);

CREATE TABLE user_roles (
  user_id    INTEGER NOT NULL REFERENCES users(id),
  role_code  TEXT NOT NULL REFERENCES roles(code),
  PRIMARY KEY (user_id, role_code)
);

-- 勘定科目
CREATE TABLE accounts (
  code        TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK(kind IN ('ASSET','LIABILITY','EXPENSE','REVENUE','EQUITY')),
  is_active   INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1)),
  sort_order  INTEGER NOT NULL DEFAULT 0
);

-- 税区分
CREATE TABLE tax_codes (
  code              TEXT PRIMARY KEY,
  name              TEXT NOT NULL,
  rate              INTEGER NOT NULL CHECK(rate BETWEEN 0 AND 100),
  deductible_rate   INTEGER NOT NULL DEFAULT 100 CHECK(deductible_rate IN (100,80,50,0)),
  tax_account_code  TEXT REFERENCES accounts(code),
  valid_from        TEXT,
  valid_to          TEXT,
  is_active         INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1)),
  sort_order        INTEGER NOT NULL DEFAULT 0
);

-- 経費区分
CREATE TABLE expense_categories (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  code              TEXT NOT NULL UNIQUE,
  name              TEXT NOT NULL,
  account_code      TEXT NOT NULL REFERENCES accounts(code),
  default_tax_code  TEXT NOT NULL REFERENCES tax_codes(code),
  is_active         INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1)),
  sort_order        INTEGER NOT NULL DEFAULT 0
);

-- 支払方法
CREATE TABLE payment_methods (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  code                 TEXT NOT NULL UNIQUE,
  name                 TEXT NOT NULL,
  credit_account_code  TEXT NOT NULL REFERENCES accounts(code),
  settlement_type      TEXT NOT NULL CHECK(settlement_type IN ('REIMBURSE','EXTERNAL','NONE')),
  is_active            INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1)),
  sort_order           INTEGER NOT NULL DEFAULT 0
);

-- 承認ルート
CREATE TABLE approval_routes (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  code            TEXT NOT NULL UNIQUE,
  name            TEXT NOT NULL,
  priority        INTEGER NOT NULL,
  is_default      INTEGER NOT NULL DEFAULT 0 CHECK(is_default IN (0,1)),
  is_active       INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1)),
  condition_json  TEXT CHECK(json_valid(condition_json)),
  steps_json      TEXT NOT NULL CHECK(json_valid(steps_json)),
  description     TEXT,
  updated_at      TEXT NOT NULL
);

-- 経費申請
CREATE TABLE expense_reports (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  report_no            TEXT UNIQUE,
  applicant_id         INTEGER NOT NULL REFERENCES users(id),
  department_id        INTEGER REFERENCES departments(id),
  title                TEXT NOT NULL,
  purpose              TEXT,
  total_amount         INTEGER NOT NULL DEFAULT 0,
  total_tax            INTEGER NOT NULL DEFAULT 0,
  status               TEXT NOT NULL CHECK(status IN ('DRAFT','PENDING','RETURNED','WITHDRAWN','REJECTED','CANCELLED','APPROVED','JOURNALIZED','PAID')),
  route_id             INTEGER REFERENCES approval_routes(id),
  route_snapshot_json  TEXT,
  current_step         INTEGER,
  round                INTEGER NOT NULL DEFAULT 0,
  submitted_at         TEXT,
  decided_at           TEXT,
  journalized_at       TEXT,
  paid_at              TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  version              INTEGER NOT NULL DEFAULT 1
);

-- 申請明細（申請の物理削除に備え ON DELETE CASCADE）
CREATE TABLE expense_lines (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  report_id              INTEGER NOT NULL REFERENCES expense_reports(id) ON DELETE CASCADE,
  seq                    INTEGER NOT NULL,
  expense_date           TEXT NOT NULL,
  category_id            INTEGER NOT NULL REFERENCES expense_categories(id),
  payment_method_id      INTEGER NOT NULL REFERENCES payment_methods(id),
  tax_code               TEXT NOT NULL REFERENCES tax_codes(code),
  department_id          INTEGER REFERENCES departments(id),
  amount                 INTEGER NOT NULL CHECK(amount BETWEEN 1 AND 99999999),
  tax_amount             INTEGER NOT NULL DEFAULT 0 CHECK(tax_amount BETWEEN 0 AND amount),
  tax_amount_is_manual   INTEGER NOT NULL DEFAULT 0 CHECK(tax_amount_is_manual IN (0,1)),
  has_qualified_invoice  INTEGER NOT NULL DEFAULT 1 CHECK(has_qualified_invoice IN (0,1)),
  payee                  TEXT,
  description            TEXT,
  invoice_no             TEXT,
  UNIQUE (report_id, seq)
);

-- 承認タスク（提出時に実体化）
CREATE TABLE approval_tasks (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  report_id      INTEGER NOT NULL REFERENCES expense_reports(id) ON DELETE CASCADE,
  round          INTEGER NOT NULL,
  seq            INTEGER NOT NULL,
  step_name      TEXT NOT NULL,
  approver_type  TEXT NOT NULL,
  approver_ref   TEXT,
  mode           TEXT NOT NULL CHECK(mode IN ('ANY','ALL')),
  status         TEXT NOT NULL CHECK(status IN ('PENDING','APPROVED','REJECTED','RETURNED','SKIPPED','CANCELLED')),
  skip_reason    TEXT CHECK(skip_reason IN ('AMOUNT_BELOW','SELF','NO_CANDIDATE','SAME_APPROVER')),
  acted_by       INTEGER REFERENCES users(id),
  acted_at       TEXT,
  comment        TEXT,
  UNIQUE (report_id, round, seq)
);

-- 承認候補者
CREATE TABLE approval_task_candidates (
  task_id      INTEGER NOT NULL REFERENCES approval_tasks(id) ON DELETE CASCADE,
  user_id      INTEGER NOT NULL REFERENCES users(id),
  is_delegate  INTEGER NOT NULL DEFAULT 0 CHECK(is_delegate IN (0,1)),
  acted_at     TEXT,
  acted_by     INTEGER REFERENCES users(id),
  action       TEXT CHECK(action IN ('APPROVE','REJECT','RETURN')),
  PRIMARY KEY (task_id, user_id)
);

-- 承認履歴
CREATE TABLE approval_history (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  report_id             INTEGER NOT NULL REFERENCES expense_reports(id) ON DELETE CASCADE,
  round                 INTEGER NOT NULL,
  seq                   INTEGER,
  action                TEXT NOT NULL,
  actor_id              INTEGER REFERENCES users(id),
  on_behalf             INTEGER NOT NULL DEFAULT 0 CHECK(on_behalf IN (0,1)),
  on_behalf_of_user_id  INTEGER REFERENCES users(id),
  comment               TEXT,
  detail_json           TEXT,
  created_at            TEXT NOT NULL
);

-- 仕訳テンプレート
CREATE TABLE journal_templates (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  code                  TEXT NOT NULL UNIQUE,
  name                  TEXT NOT NULL,
  event                 TEXT NOT NULL CHECK(event IN ('APPROVAL','PAYMENT')),
  tax_mode              TEXT NOT NULL CHECK(tax_mode IN ('EXCLUSIVE','INCLUSIVE')),
  entry_date_source     TEXT NOT NULL CHECK(entry_date_source IN ('APPROVED_AT','LINE_DATE_MAX','SUBMITTED_AT','TODAY')),
  description_template  TEXT,
  lines_json            TEXT NOT NULL CHECK(json_valid(lines_json)),
  is_default            INTEGER NOT NULL DEFAULT 0 CHECK(is_default IN (0,1)),
  is_active             INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1)),
  updated_at            TEXT NOT NULL
);

-- 仕訳伝票
CREATE TABLE journal_entries (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_no        TEXT UNIQUE,
  report_id       INTEGER NOT NULL REFERENCES expense_reports(id),
  template_id     INTEGER REFERENCES journal_templates(id),
  event           TEXT NOT NULL CHECK(event IN ('APPROVAL','PAYMENT')),
  entry_date      TEXT NOT NULL,
  description     TEXT,
  status          TEXT NOT NULL CHECK(status IN ('DRAFT','CONFIRMED','EXPORTED','CANCELLED','REVERSED')),
  total_debit     INTEGER NOT NULL DEFAULT 0,
  total_credit    INTEGER NOT NULL DEFAULT 0,
  reversal_of_id  INTEGER REFERENCES journal_entries(id),
  reversed_by_id  INTEGER REFERENCES journal_entries(id),
  created_by      INTEGER REFERENCES users(id),
  created_at      TEXT NOT NULL,
  confirmed_by    INTEGER REFERENCES users(id),
  confirmed_at    TEXT,
  exported_at     TEXT,
  cancelled_by    INTEGER REFERENCES users(id),
  cancelled_at    TEXT,
  cancel_reason   TEXT,
  version         INTEGER NOT NULL DEFAULT 1
);

-- 仕訳行（名称類はスナップショット。伝票の破棄に備え ON DELETE CASCADE）
CREATE TABLE journal_lines (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id              INTEGER NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
  seq                   INTEGER NOT NULL,
  side                  TEXT NOT NULL CHECK(side IN ('DR','CR')),
  account_code          TEXT NOT NULL REFERENCES accounts(code),
  account_name          TEXT,
  department_id         INTEGER REFERENCES departments(id),
  department_code       TEXT,
  department_name       TEXT,
  partner_user_id       INTEGER REFERENCES users(id),
  partner_name          TEXT,
  tax_code              TEXT REFERENCES tax_codes(code),
  tax_rate              INTEGER,
  tax_amount            INTEGER,
  tax_calc_kind         TEXT CHECK(tax_calc_kind IN ('SEPARATE','INCLUDED','NA')),
  amount                INTEGER NOT NULL CHECK(amount > 0),
  description           TEXT,
  source_line_ids_json  TEXT,
  UNIQUE (entry_id, seq)
);

-- セッション（id = sha256(token) hex）
CREATE TABLE sessions (
  id            TEXT PRIMARY KEY,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at    TEXT NOT NULL,
  expires_at    TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL,
  user_agent    TEXT
);

-- 監査ログ（追記専用）
CREATE TABLE audit_logs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER REFERENCES users(id),
  ip           TEXT,
  action       TEXT NOT NULL,
  target_type  TEXT,
  target_id    TEXT,
  detail_json  TEXT,
  created_at   TEXT NOT NULL
);

-- 採番
CREATE TABLE sequences (
  name   TEXT PRIMARY KEY,
  value  INTEGER NOT NULL DEFAULT 0
);

-- アプリ設定
CREATE TABLE app_settings (
  key    TEXT PRIMARY KEY,
  value  TEXT
);

-- インデックス（SPEC 4.2）
CREATE INDEX ix_reports_applicant ON expense_reports(applicant_id, status);
CREATE INDEX ix_reports_status    ON expense_reports(status, submitted_at);
CREATE INDEX ix_lines_report      ON expense_lines(report_id);
CREATE INDEX ix_tasks_pending     ON approval_tasks(status, report_id);
CREATE INDEX ix_cand_user         ON approval_task_candidates(user_id, acted_at);
CREATE INDEX ix_hist_report       ON approval_history(report_id, created_at);
CREATE UNIQUE INDEX ux_route_default ON approval_routes(is_default) WHERE is_default = 1 AND is_active = 1;
CREATE UNIQUE INDEX ux_tmpl_default  ON journal_templates(event)     WHERE is_default = 1 AND is_active = 1;
CREATE UNIQUE INDEX ux_je_active ON journal_entries(report_id, event)
  WHERE status IN ('DRAFT','CONFIRMED','EXPORTED') AND reversal_of_id IS NULL;
CREATE INDEX ix_je_date   ON journal_entries(entry_date, status);
CREATE INDEX ix_sess_user ON sessions(user_id);
CREATE INDEX ix_sess_exp  ON sessions(expires_at);
CREATE INDEX ix_audit_created ON audit_logs(created_at);
CREATE INDEX ix_audit_user    ON audit_logs(user_id, created_at);
CREATE INDEX ix_audit_target  ON audit_logs(target_type, target_id);
`;

/**
 * v2: 承認候補者に委任先のスナップショット列を追加（SPEC 6.3 ③ / 6.4。v1.3）。
 *   本来の候補者（is_delegate=0）の行に「提出時点でこの候補者の承認権を引き継ぐ委任先」を保存する。
 *   承認操作はこの列だけを見て委任元の行を埋める（users.delegate_user_id の後発変更・期間満了に影響されない）。
 *   既存 DB の進行中タスクについては、同じタスクに委任先行（is_delegate=1）があり、それが現在の users.delegate_user_id と
 *   一致する場合に限り補完する（ベストエフォート。それ以外の委任先行は以後行動できない）。
 */
const SQL_V2 = `
ALTER TABLE approval_task_candidates ADD COLUMN delegate_user_id INTEGER NULL REFERENCES users(id);
UPDATE approval_task_candidates
   SET delegate_user_id = (SELECT u.delegate_user_id FROM users u WHERE u.id = approval_task_candidates.user_id)
 WHERE is_delegate = 0 AND acted_at IS NULL
   AND EXISTS (SELECT 1 FROM approval_task_candidates d
                WHERE d.task_id = approval_task_candidates.task_id AND d.is_delegate = 1
                  AND d.user_id = (SELECT u.delegate_user_id FROM users u WHERE u.id = approval_task_candidates.user_id));
`;

/** 版順のマイグレーション SQL。追加するときは末尾に足す（既存は変更しない） */
export const migrations = [SQL_V1, SQL_V2];

/**
 * user_version に基づいて未適用のマイグレーションを順に適用する。
 * @param {ReturnType<typeof openDb>} db
 * @returns {{from:number, to:number}}
 */
export function migrate(db) {
  const from = Number(db.prepare('PRAGMA user_version').get().user_version);
  for (let v = from; v < migrations.length; v++) {
    db.tx(() => {
      db.exec(migrations[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    });
  }
  return { from, to: migrations.length };
}

/**
 * マイグレーションを適用し、新規 DB（users が 0 件）なら初期データを投入する。
 * seed-samples.js の読み込みは動的 import のため非同期。
 * @param {ReturnType<typeof openDb>} db
 * @param {{demoMode?: boolean, seedSamples?: boolean, log?: (msg: string) => void}} [options]
 * @returns {Promise<{seeded: boolean, adminPassword: string|null}>}
 */
export async function initDatabase(db, options = {}) {
  const { demoMode = true, seedSamples = true, log = (m) => console.log(m) } = options;
  migrate(db);
  const userCount = Number(db.prepare('SELECT COUNT(*) AS n FROM users').get().n);
  if (userCount > 0) return { seeded: false, adminPassword: null };

  const { seedMasters } = await import('./seed.js');
  let seedSamplesFn = null;
  if (demoMode && seedSamples) {
    try {
      const m = await import('./seed-samples.js');
      seedSamplesFn = typeof m.seedSamples === 'function' ? m.seedSamples : null;
      if (!seedSamplesFn) console.warn('警告: src/seed-samples.js に seedSamples がエクスポートされていません。サンプル申請は投入しません');
    } catch (e) {
      if (e?.code === 'ERR_MODULE_NOT_FOUND' && /seed-samples\.js/.test(String(e.message))) {
        console.warn('警告: src/seed-samples.js が見つかりません。サンプル申請は投入しません（マスタのみ）');
      } else {
        throw e;
      }
    }
  }

  let adminPassword = null;
  db.tx(() => {
    const r = seedMasters(db, { demoMode });
    adminPassword = r?.adminPassword ?? null;
    if (seedSamplesFn) seedSamplesFn(db);
  });
  if (adminPassword) {
    log('==========================================================');
    log(`初期管理者を作成しました。ログインID: admin  初期パスワード: ${adminPassword}`);
    log('初回ログイン後にパスワードを変更してください（この表示は 1 回限りです）');
    log('==========================================================');
  }
  return { seeded: true, adminPassword };
}
