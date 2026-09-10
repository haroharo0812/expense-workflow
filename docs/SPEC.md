# 経費精算ワークフロー システム仕様書（v1）

> 本書は実装エージェントの契約となる仕様。実装は本書に従うこと。差異が必要な場合は本書を先に更新する。

**改訂履歴**: v0 ドラフト（2026-09-05）→ **v1: 4観点批評（会計・仕訳 / 承認ワークフロー・整合性 / セキュリティ・実装 / 要件充足・UX）を反映。採用 48 件（うち部分採用 2 件: F12 の異種並列承認、UX-F12 の法人カード申請単位支払仕訳）/ 見送り 0 件。部分採用の見送り部分は 13・14 章** → **v1.2（2026-09-05 I0 統合）: 8 章に `GET /auth/config`・`GET /journals/templates` を追記、10.2 #8 と 10.3 を実装（6.3 ⑥）に合わせて修正、16.3 に `admin-design-shared.js` と `tests/seed-samples.test.js` を追記** → **v1.3（2026-09-05 レビュー反映）: 委任を提出時スナップショット（`approval_task_candidates.delegate_user_id`、DB v2）に変更し 4.1 / 6.3 / 6.4 を更新、候補者を兼ねる ADMIN の代理承認（6.4）、経理の閲覧範囲から他人の DRAFT を除外（3 章 / 8 章 / 8.1）、支払方法の精算種別は使用中なら変更不可（5 章 / 8 章）、comment 1,000 文字・仕訳行 1,000 行・login_id 50 文字の上限（7.3 / 8.1 / 11.4）、JSON ボディがオブジェクト以外は 400（8.1）、エラーコード `TAX_ACCOUNT_MISSING` / `INTERNAL` 追記（7.2 / 8.1）、`mark_exported` の文字列解釈（7.4）、8 章 DELETE の記述を 4.5 に合わせ修正、10.1 の `skip_if_same_approver` をシードに合わせ修正、1 章の版検査と `--reset-demo` の失敗条件を明記、9 章の申請作成/編集に明細グリッドの 2 段表示・無効マスタ参照時の表示・保存の多重送信防止を追記（フロントエンド レビュー反映）**

## 0. 目的と要件（ユーザー要件の写し）

- このPC（Windows 11 Pro）で実際に動くこと。ビルド等が必要な場合は無償の範囲と手順も示す
- ローカルで「申請 → 承認 → 仕訳作成」まで完結すること
- 承認フローを自由に設計できること
- 仕訳作成は複合仕訳を含めて自由に設定できること
- ログイン機能を設け、アカウントごとに「自分の申請状況」と「自分の承認対象」を確認できること
- Web ブラウザで動作することが望ましい
- 設計書、ソースコード、解説書を作成すること

### 0.1 要件と本書の対応

| 要件 | 対応章 | 確認方法 |
|---|---|---|
| このPCで動く・他PCへ導入 | 1, 11.8, 12 | `start.cmd` → ブラウザ起動。README の導入手順 |
| 申請→承認→仕訳がローカル完結 | 5, 6, 7 | 10.4 デモウォークスルー ①〜⑤ |
| 承認フローの自由設計 | 6 | `#/admin/routes` で条件・ステップ編集 + 保存前テスト |
| 複合仕訳の自由設定 | 7 | `#/admin/templates` で行ルール編集 + 承認済申請でプレビュー |
| ログイン別に申請状況・承認対象 | 3, 6.4, 8, 9 | `/dashboard` `/approvals/inbox`（候補者テーブルで判定） |
| ブラウザ動作 | 1, 9 | Vanilla JS SPA |
| 設計書・ソース・解説書 | 12 | 成果物一覧 |

## 1. 技術方針（確定）

| 項目 | 決定 | 理由 |
|---|---|---|
| ランタイム | Node.js **v22.16 以上（推奨 v24 LTS。本PCは v24.18.0 導入済）** | `node:sqlite` の `DatabaseSync#isTransaction` 等が v22.16 / v24.0 以降。`server.js` 冒頭で `process.versions.node` を検査し、未満なら日本語メッセージを表示して `process.exit(1)`。ESM では静的 `import` が本体より先に評価されるため、`node:sqlite` に依存する自前モジュール（`src/db.js` 等）は検査後に動的 `import`（トップレベル `await`）する。`node:sqlite` 自体が読み込めない起動（旧版・`--no-experimental-sqlite`）も同じ日本語メッセージで終了する（v1.3） |
| 依存パッケージ | **ゼロ**（`node:http` / `node:sqlite` / `node:crypto` / `node:fs` / `node:path` / `node:child_process` のみ） | npm install・ビルド不要 |
| DB | SQLite ファイル `data/expense.db`（WAL） | 単一ファイル。WAL 使用中は `-wal` / `-shm` が併存するため、コピー・持ち運びは**停止後**または `POST /admin/backup`（`VACUUM INTO`）で行う（11.8） |
| フロント | Vanilla JS の SPA（hash ルーティング）、ES Modules、フレームワーク無し、日本語 UI。外部 CDN・Web フォント参照禁止（オフライン動作） | ビルド不要 |
| 起動 | `start.cmd` ダブルクリック、または `node server.js` → `http://localhost:8787`（待受は `127.0.0.1` 固定、11.5） | |
| 認証 | ログインID + パスワード（scrypt ハッシュ）、Cookie セッション（HttpOnly / SameSite=Lax、11.3） | |
| CSRF | API は `X-Requested-With: fetch` ヘッダ必須 + SameSite=Lax + `Sec-Fetch-Site` 検査（11.5） | |
| 文字コード | 全ファイル UTF-8（BOM なし）。CSV 出力のみ UTF-8 BOM 付き（Excel 対応）。**Shift_JIS（CP932）出力は非対応**（Node 標準にエンコーダが無い。必要な場合は Excel で開いて別名保存する手順を解説書に記載） | |
| タイムゾーン | `server.js` 先頭で `process.env.TZ = 'Asia/Tokyo'`。`util.nowIso()` は `YYYY-MM-DDTHH:mm:ss+09:00` を返し DB 保存は常にこの形式 | OS 設定に依存させない |
| テスト | `node --test "tests/**/*.test.js"`（標準テストランナー）。結果は `docs/test-result.txt` に保存 | 依存ゼロ維持 |

他 PC への導入手順（無償）: nodejs.org から **v24 LTS**（最低 v22.16）をインストールし、フォルダをコピーして `start.cmd` を実行するだけ。

`start.cmd` の内容:

```bat
@echo off
chcp 65001 >nul
cd /d %~dp0
node --disable-warning=ExperimentalWarning server.js
pause
```

- ブラウザ起動は `server.js` が listen 成功後に `child_process.exec('start "" http://localhost:<port>')` で行う（`config.openBrowser=false` で抑止）。
- `EADDRINUSE` は「ポート 8787 は使用中です。config.json の port を変更してください」と表示して終了。
- `data/` は `fs.mkdirSync(dataDir, { recursive: true })` で自動作成。
- `node server.js --reset-demo` は `data/expense.db`（`-wal` / `-shm` 含む）を削除して再シードする。`reset.cmd` はこれを呼ぶ。サーバ稼働中などで DB ファイルを削除できない（または既存 DB が残り再シードされない）場合は「初期化に失敗しました: …（サーバが起動中の可能性があります。先に停止してください）」を表示して `exit 1` する（成功メッセージを出さない。v1.3）。

`config.json`（省略時は既定値）:

```json
{ "host": "127.0.0.1", "port": 8787, "dataDir": "data", "sessionHours": 12,
  "cookieSecure": false, "allowedHosts": ["localhost", "127.0.0.1", "[::1]"],
  "openBrowser": true, "demoMode": true }
```

## 2. ディレクトリ構成

```
expense-workflow/
  start.cmd                 # ダブルクリック起動
  reset.cmd                 # デモデータ初期化（node server.js --reset-demo）
  server.js                 # エントリ: バージョン検査、TZ、HTTP サーバ、静的配信、API ルータ登録、終了処理
  config.json               # 1 章の項目（省略可）
  src/
    db.js                   # DB オープン（PRAGMA）、tx() ヘルパ、user_version マイグレーション、シード呼出
    seed.js                 # デモデータ（マスタ + サンプル申請。エンジン経由で投入）
    auth.js                 # scrypt ハッシュ、ログインガード、セッション、認可ヘルパ
    router.js               # 小型ルータ（メソッド + パスパターン）、共通ミドルウェア（Host 検査、CSRF、ボディ上限）
    util.js                 # JSON ボディ読取、エラー型、bind() 正規化、nowIso()、金額/日付ユーティリティ、CSV セル生成
    refs.js                 # JSON 列（steps_json / lines_json / condition_json）内のマスタ参照検索
    engines/approval.js     # 承認エンジン（純関数: ルート選択・候補者解決・遷移・validateRoute）
    engines/journal.js      # 仕訳エンジン（純関数: テンプレート → 仕訳行生成・貸借検証・validateTemplate）
    api/auth.js  api/masters.js  api/reports.js  api/approvals.js  api/journals.js  api/admin.js  api/dashboard.js
  public/
    index.html  styles.css  # index.html は <link rel="stylesheet"> と <script type="module" src="/js/app.js"> のみ
    js/app.js               # 起動・ルータ・API クライアント・共通 UI（table/form/modal/toast）・esc()
    js/pages/*.js           # 画面ごとのモジュール（login, dashboard, reports, approvals, accounting, admin-*, account）
    js/shared/validators.mjs # ルート定義・テンプレート定義の検証（Node とブラウザの双方から import）
  data/                     # 実行時生成（expense.db、backup-*.db）
  tests/                    # unit（engines）+ e2e（API）。*.test.js
  docs/                     # SPEC.md / 設計書 / 解説書 / README / test-result.txt
```

## 3. ロールと権限

| ロール | コード | 権限 |
|---|---|---|
| 一般（全員） | （なし） | 自分の申請の作成・編集・提出・取下げ・取消・複製、自分の申請状況の閲覧 |
| 承認者 | （ルートで決まる） | 自分が候補となっている承認タスクの承認・却下・差戻し |
| 経理 | `ACCOUNTING` | 提出済み申請の閲覧（全状態。ただし**他人の未提出 DRAFT は除く** = 8.1、v1.3）、仕訳の生成・編集・確定・確定取消・反対仕訳、CSV 出力（支払仕訳の生成・確定を含む） |
| 役員 | `EXECUTIVE` | （承認ステップの対象としてのみ使用） |
| 管理者 | `ADMIN` | 全マスタ保守、承認ルート・仕訳テンプレート設計、監査ログ閲覧、代理承認（6.4）、パスワード初期化、バックアップ |

- 1ユーザーに複数ロール可。ロールは管理者が追加定義できる（承認ステップの対象として使うため）。
- 部門長は `departments.manager_user_id` で表現する（ロールではない）。
- 兼務（複数部門所属）は範囲外（14 章）。
- 最後の有効 ADMIN を無効化・ADMIN ロール剥奪・自分自身の無効化は 409 `LAST_ADMIN`。

## 4. データモデル（SQLite DDL）

### 4.1 テーブル定義

```sql
users(id PK, login_id TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash, password_salt, name, email,
      department_id FK NULL, is_active INT NOT NULL DEFAULT 1 CHECK(is_active IN (0,1)),
      must_change_password INT NOT NULL DEFAULT 0 CHECK(must_change_password IN (0,1)),
      delegate_user_id FK users NULL, delegate_from TEXT NULL, delegate_to TEXT NULL,   -- 承認委任（期間）
      created_at, updated_at)
roles(code PK, name, is_system INT)                   -- ADMIN / ACCOUNTING / EXECUTIVE + 任意追加
user_roles(user_id FK, role_code FK) PK(user_id, role_code)
departments(id PK, code UNIQUE, name, parent_id FK departments NULL,
            manager_user_id INTEGER REFERENCES users(id) DEFERRABLE INITIALLY DEFERRED, sort_order, is_active)
accounts(code PK, name, kind CHECK(kind IN ('ASSET','LIABILITY','EXPENSE','REVENUE','EQUITY')), is_active, sort_order)
tax_codes(code PK, name, rate INTEGER NOT NULL CHECK(rate BETWEEN 0 AND 100),          -- 百分率整数（10, 8, 0）
          deductible_rate INTEGER NOT NULL DEFAULT 100 CHECK(deductible_rate IN (100,80,50,0)),  -- 仕入税額控除割合
          tax_account_code FK accounts NULL, valid_from TEXT NULL, valid_to TEXT NULL, is_active, sort_order)
expense_categories(id PK, code UNIQUE, name, account_code FK, default_tax_code FK, is_active, sort_order)
payment_methods(id PK, code UNIQUE, name, credit_account_code FK,
                settlement_type TEXT NOT NULL CHECK(settlement_type IN ('REIMBURSE','EXTERNAL','NONE')), is_active, sort_order)
approval_routes(id PK, code UNIQUE, name, priority INT NOT NULL, is_default INT NOT NULL DEFAULT 0, is_active INT NOT NULL DEFAULT 1,
                condition_json TEXT CHECK(json_valid(condition_json)), steps_json TEXT NOT NULL CHECK(json_valid(steps_json)),
                description, updated_at)
expense_reports(id PK, report_no TEXT UNIQUE NULL, applicant_id FK, department_id FK NULL, title, purpose,
                total_amount INT NOT NULL DEFAULT 0, total_tax INT NOT NULL DEFAULT 0,
                status TEXT NOT NULL CHECK(status IN ('DRAFT','PENDING','RETURNED','WITHDRAWN','REJECTED','CANCELLED','APPROVED','JOURNALIZED','PAID')),
                route_id FK NULL, route_snapshot_json, current_step INT, round INT NOT NULL DEFAULT 0,
                submitted_at, decided_at, journalized_at, paid_at, created_at, updated_at, version INT NOT NULL DEFAULT 1)
expense_lines(id PK, report_id FK, seq, expense_date, category_id FK, payment_method_id FK, tax_code FK,
              department_id FK NULL,                                   -- 負担部門（既定 = 申請者部門）
              amount INT CHECK(amount BETWEEN 1 AND 99999999), tax_amount INT CHECK(tax_amount BETWEEN 0 AND amount),
              tax_amount_is_manual INT NOT NULL DEFAULT 0, has_qualified_invoice INT NOT NULL DEFAULT 1,
              payee, description, invoice_no, UNIQUE(report_id, seq))
approval_tasks(id PK, report_id FK, round, seq, step_name, approver_type, approver_ref,
               mode TEXT CHECK(mode IN ('ANY','ALL')),
               status TEXT CHECK(status IN ('PENDING','APPROVED','REJECTED','RETURNED','SKIPPED','CANCELLED')),
               skip_reason TEXT NULL CHECK(skip_reason IN ('AMOUNT_BELOW','SELF','NO_CANDIDATE','SAME_APPROVER')),
               acted_by FK NULL, acted_at, comment, UNIQUE(report_id, round, seq))
approval_task_candidates(task_id FK approval_tasks ON DELETE CASCADE, user_id FK users,
               is_delegate INT NOT NULL DEFAULT 0, acted_at TEXT NULL, acted_by FK users NULL,
               action TEXT NULL CHECK(action IN ('APPROVE','REJECT','RETURN')),
               delegate_user_id FK users NULL,   -- 提出時点でこの候補者（is_delegate=0）の承認権を引き継ぐ委任先（6.3 ③ のスナップショット。DB v2 で追加。v1.3）
               PRIMARY KEY(task_id, user_id))
approval_history(id PK, report_id FK, round, seq NULL, action, actor_id FK NULL, on_behalf INT NOT NULL DEFAULT 0,
                 on_behalf_of_user_id FK NULL, comment, detail_json, created_at)
journal_templates(id PK, code UNIQUE, name, event CHECK(event IN ('APPROVAL','PAYMENT')), tax_mode, entry_date_source,
                  description_template, lines_json TEXT NOT NULL CHECK(json_valid(lines_json)), is_default, is_active, updated_at)
journal_entries(id PK, entry_no TEXT UNIQUE NULL, report_id FK, template_id FK NULL, event CHECK(event IN ('APPROVAL','PAYMENT')),
                entry_date, description,
                status TEXT NOT NULL CHECK(status IN ('DRAFT','CONFIRMED','EXPORTED','CANCELLED','REVERSED')),
                total_debit INT, total_credit INT, reversal_of_id FK journal_entries NULL, reversed_by_id FK journal_entries NULL,
                created_by, created_at, confirmed_by, confirmed_at, exported_at, cancelled_by, cancelled_at, cancel_reason,
                version INT NOT NULL DEFAULT 1)
journal_lines(id PK, entry_id FK, seq, side CHECK(side IN ('DR','CR')), account_code FK accounts, account_name,
              department_id FK NULL, department_code, department_name,                 -- スナップショット
              partner_user_id FK NULL, partner_name,                                     -- 相手先スナップショット
              tax_code FK NULL, tax_rate INT NULL, tax_amount INT NULL, tax_calc_kind TEXT NULL CHECK(tax_calc_kind IN ('SEPARATE','INCLUDED','NA')),
              amount INT CHECK(amount > 0), description, source_line_ids_json, UNIQUE(entry_id, seq))
sessions(id PK, user_id FK users ON DELETE CASCADE, created_at, expires_at, last_seen_at, user_agent)   -- id = sha256(token) hex
audit_logs(id PK, user_id FK NULL, ip, action, target_type, target_id, detail_json, created_at)          -- 追記専用
sequences(name PK, value INT)                          -- 'report_no:2026' / 'entry_no:2026'
app_settings(key PK, value)                            -- company_name, tax_rounding(FLOOR/ROUND), fiscal_year_start_month, small_amount_special(0/1), show_demo_hint(0/1)
```

- BOOLEAN 相当の列はすべて `INTEGER NOT NULL DEFAULT n CHECK(col IN (0,1))` で定義する。
- 日時は ISO 8601 文字列（`+09:00`）。日付は `YYYY-MM-DD`。
- `route_snapshot_json` に提出時点のルート定義を保存し、後からルートを変更しても進行中の申請に影響させない。
- `expense_reports.department_id` は**提出／再提出時に `users.department_id` を写して確定**し、以後不変（DRAFT 中は編集画面で表示のみ）。ルート条件 `department_ids`、`DEPT_MANAGER` 解決、仕訳の `department_source=APPLICANT` はすべてこの値を使う。`users.department_id` が NULL のユーザーの提出は 422 `NO_DEPARTMENT`。
- `expense_lines.department_id`（負担部門）の既定は申請者部門。明細グリッドで変更可（他部門負担の経費を表現する）。
- `journal_lines` の `account_name / department_code / department_name / partner_name` はスナップショット。マスタの改廃後も伝票表示を変えない。

### 4.2 制約・インデックス（必須）

```sql
CREATE INDEX ix_reports_applicant ON expense_reports(applicant_id, status);
CREATE INDEX ix_reports_status    ON expense_reports(status, submitted_at);
CREATE INDEX ix_lines_report      ON expense_lines(report_id);
CREATE INDEX ix_tasks_pending     ON approval_tasks(status, report_id);
CREATE INDEX ix_cand_user         ON approval_task_candidates(user_id, acted_at);
CREATE INDEX ix_hist_report       ON approval_history(report_id, created_at);
CREATE UNIQUE INDEX ux_route_default ON approval_routes(is_default) WHERE is_default = 1 AND is_active = 1;
CREATE UNIQUE INDEX ux_tmpl_default  ON journal_templates(event)     WHERE is_default = 1 AND is_active = 1;
-- 有効仕訳（下書き・確定・出力済）は 申請×event ごとに 1 件。反対仕訳（reversal_of_id あり）は対象外
CREATE UNIQUE INDEX ux_je_active ON journal_entries(report_id, event)
  WHERE status IN ('DRAFT','CONFIRMED','EXPORTED') AND reversal_of_id IS NULL;
CREATE INDEX ix_je_date   ON journal_entries(entry_date, status);
CREATE INDEX ix_sess_user ON sessions(user_id);  CREATE INDEX ix_sess_exp ON sessions(expires_at);
CREATE INDEX ix_audit_created ON audit_logs(created_at);
CREATE INDEX ix_audit_user    ON audit_logs(user_id, created_at);
CREATE INDEX ix_audit_target  ON audit_logs(target_type, target_id);
```

- `departments.manager_user_id` は DEFERRABLE。シードは 部門 → ユーザー → `UPDATE departments SET manager_user_id` の順で投入する。
- 部門保存時、自部門を `parent_id` に指定する・循環になる指定は 422。部門階層を辿る関数は深さ上限 20 で打ち切る。

### 4.3 金額・消費税の計算規約

| 項目 | 規約 |
|---|---|
| 単位 | 金額はすべて整数（円）。浮動小数は使わない |
| `expense_lines.amount` | 税込支払額（領収書額面） |
| `tax_codes.rate` | 百分率の整数（10 / 8 / 0） |
| 税額の自動計算 | `n = amount × rate`、`d = 100 + rate` として、`FLOOR = Math.trunc(n / d)`、`ROUND = Math.trunc((2n + d) / (2d))`。その後 `deductible_rate < 100` なら同じ丸めで `× deductible_rate ÷ 100`。丸め方式は `app_settings.tax_rounding`（`FLOOR` 既定 / `ROUND`。CEIL は帳簿積上げ計算で認められないため設けない） |
| 手入力税額 | 明細の `tax_amount` は任意入力可（領収書記載の税額を優先するため）。指定時は `0 ≤ tax_amount ≤ amount`、`rate=0` の税区分は 0 固定、`tax_amount_is_manual=1` を保存。グリッドは自動計算値との差を表示し、差が ±1 円超なら警告（保存は可） |
| NET | `net = amount − tax_amount`（明細の派生値。保存しない） |
| 合計 | `total_amount = Σamount`、`total_tax = Σtax_amount`。**サーバが明細から再計算**し、クライアント送信値は無視する |
| 判定金額 | 承認ルート・ステップの `min_amount / max_amount` は `total_amount`（税込）で判定 |
| 再計算禁止 | 仕訳エンジンは GROSS / NET / TAX を明細値の合算のみで求め、いかなる集約単位でも税を再計算・再丸めしない。よって `ΣNET + ΣTAX = ΣGROSS` が恒等的に成立する。テンプレート側に丸め設定は置かない |
| 設定変更 | `tax_rounding` の変更は以後保存される明細にのみ適用（既存明細は再計算しない）。設定画面に表示し監査ログ `SETTINGS_UPDATE` に before/after を残す |
| 税区分の有効期間 | 明細の `expense_date` が `tax_codes.valid_from`〜`valid_to` の外なら 422 `TAX_CODE_OUT_OF_PERIOD` |
| 適格請求書 | `invoice_no` は空または `^T\d{13}$`。`has_qualified_invoice=0` かつ課税（rate>0）なら UI は経過措置の税区分（deductible_rate 80/50、期間一致）を既定提案する。`app_settings.small_amount_special=1` のとき `amount < 10000` の明細は控除 100% の税区分を既定のままとする |

### 4.4 採番

| 対象 | 形式 | タイミング |
|---|---|---|
| `report_no` | `EXP-{年度}-{5桁連番}`（例 `EXP-2026-00012`） | **初回提出時**（DRAFT は NULL、画面は「未採番」） |
| `entry_no` | `JE-{年度}-{5桁連番}` | **確定時**（DRAFT 仕訳は内部 id を「(下書き #id)」と表示）。反対仕訳も確定時に採番 |

- 年度は `app_settings.fiscal_year_start_month`（既定 4）で決定（提出日／計上日が開始月より前なら前年）。`sequences.name` は `report_no:2026` / `entry_no:2026`。
- 採番は提出／確定と同一トランザクション内で `UPDATE sequences SET value = value + 1 WHERE name = ? RETURNING value`（行が無ければ INSERT 後に再実行）。
- CANCELLED / REVERSED になった仕訳、取消された申請も番号を保持し欠番を作らない。

### 4.5 JSON 列のマスタ参照整合

FK が効かない `approval_routes.steps_json / condition_json`、`journal_templates.lines_json` について、マスタの削除・無効化前に `src/refs.js` の `findJsonRefs(kind, id)` が `json_each / json_tree` で走査する（kind: user / department / role / account / category / payment_method / tax_code）。参照があれば 409 `{code:"IN_USE", details:[{table, code, name}]}` を返し、削除も無効化も行わない。ルート・テンプレートを無効化（`is_active=0`）してから再実行する。

## 5. 申請の状態遷移

```
DRAFT ──submit──▶ PENDING ──(全ステップ承認)──▶ APPROVED ──(承認仕訳 確定)──▶ JOURNALIZED ──(支払仕訳 確定)──▶ PAID
                   │  ├─reject──▶ REJECTED（終了。複製して再申請可）                │
                   │  ├─return──▶ RETURNED ──(修正して再提出=round+1)──▶ PENDING     └─(支払要否なし: 承認仕訳確定と同時に)──▶ PAID
                   │  └─withdraw(申請者)──▶ WITHDRAWN ──(修正して再提出=round+1)──▶ PENDING
                   RETURNED / WITHDRAWN ──cancel(申請者)──▶ CANCELLED（終了）
巻き戻し: JOURNALIZED ──(承認仕訳 確定取消/反対仕訳)──▶ APPROVED、PAID ──(支払仕訳 確定取消/反対仕訳)──▶ JOURNALIZED
```

| 状態 | 表示名 | 申請者が編集可 | 削除可 | 備考 |
|---|---|---|---|---|
| DRAFT | 下書き | ○ | ○（物理削除） | report_no 未採番 |
| PENDING | 承認中（承認者画面のタブ名は「承認待ち」） | × | × | |
| RETURNED | 差戻し | ○ | × | 再提出 or 取消 |
| WITHDRAWN | 取下げ | ○ | × | 再提出 or 取消 |
| REJECTED | 却下 | × | × | 複製で再申請 |
| CANCELLED | 取消 | × | × | RETURNED / WITHDRAWN からのみ。終了状態 |
| APPROVED | 承認済 | × | × | 仕訳待ち |
| JOURNALIZED | 仕訳済 | × | × | 支払要否ありなら支払待ち |
| PAID | 支払済 | × | × | |

- **支払要否**（派生値）: 明細に `payment_methods.settlement_type='REIMBURSE'` の支払方法が 1 件以上あれば「あり」。`GET /reports/:id` と経理画面に `requires_payment` / `reimburse_amount`（REIMBURSE 明細の GROSS 合計）として表示する。派生値が事後に反転しないよう、提出済み（DRAFT / REJECTED / CANCELLED 以外。PAID を含む）の申請明細が参照する支払方法の `settlement_type` は変更できない（`PUT /admin/payment-methods/:id` は 409 `IN_USE`。精算種別を変える場合は無効化して新しい支払方法を作る。v1.3）。
- 支払要否なしの申請は、APPROVAL 仕訳の確定と同一トランザクションで `JOURNALIZED` を経て `PAID` に遷移する（`journalized_at = paid_at = 確定時刻`、`approval_history` に `AUTO_PAID`、コメント「支払不要（立替払いの明細なし）」）。
- 状態を変える全操作（submit / withdraw / cancel / approve / reject / return / 仕訳確定 / 確定取消 / 反対仕訳）は `expense_reports.version` を +1 する。
- `approval_history.action` の値域: `SUBMIT, RESUBMIT, APPROVE, REJECT, RETURN, WITHDRAW, CANCEL, SKIP, AUTO_APPROVE, COPY_FROM, JOURNALIZE, PAY, AUTO_PAID, CANCEL_JOURNAL, REVERSE_JOURNAL`。代理・委任による操作は `on_behalf=1` と `on_behalf_of_user_id` を併記する。
- 複製（`POST /reports/:id/copy`）は全状態から許可。ヘッダ・明細を複製し `status=DRAFT, report_no=NULL, round=0, version=1`、`expense_date` は元のまま、新申請の履歴に `COPY_FROM`（detail に元 report_no）。元が REJECTED のときは `purpose` 末尾に「（再申請元: 元の report_no）」を自動付記。無効化済みの区分／支払方法／税区分を含む場合は複製時に警告し、提出時に 422。

## 6. 承認エンジン（自由設計の中核）

### 6.1 ルート定義 `approval_routes`

`condition_json`（省略したキーは「条件なし」）:

| キー | 型 | 判定 |
|---|---|---|
| `min_amount` / `max_amount` | 整数 / null | `min_amount ≤ total_amount（税込） < max_amount`（半開区間。null は無制限） |
| `department_ids` | 配列 / null | `expense_reports.department_id` が配列のいずれか、**またはその配下**（申請部門の祖先に一致があれば一致） |
| `category_ids` / `payment_method_ids` | 配列 / null | 明細に 1 件でも含まれれば一致 |
| `applicant_role_codes` | 配列 / null | 申請者がいずれかのロールを保持 |
| `applicant_user_ids` | 配列 / null | 申請者がいずれか |

- 複数キーは AND。OR は「複数ルート + priority」で表現する（解説書の設計例に記載）。

`steps_json`: 配列。各ステップ:

| 項目 | 値 | 既定 | 意味 |
|---|---|---|---|
| `seq` | 1.. | 必須 | 順序（1 からの連番） |
| `name` | 文字列 | 必須 | 表示名（例: 部門長承認） |
| `approver_type` | `DEPT_MANAGER` / `DEPT_MANAGER_OF` / `USER` / `ROLE` | 必須 | 申請部門の部門長 / 指定部門の部門長 / 指定ユーザー / 指定ロール保持者全員 |
| `approver_ref` | 部門ID / ユーザーID / ロールコード | 種別に応じ必須 | `DEPT_MANAGER` は不要 |
| `mode` | `ANY` / `ALL` | `ANY` | 候補者の誰か1人 / 有効な候補者全員の承認で完了 |
| `min_amount` | 整数 / null | null | `total_amount（税込）` がこの額以上のときのみ適用（未満はスキップ） |
| `self_action` | `SKIP` / `ALLOW` / `ESCALATE` | `SKIP` | 申請者本人が候補のとき: 本人を除外し空ならスキップ / 本人承認を許可 / 本人を除外し上位部門長へ（6.3） |
| `on_empty` | `SKIP` / `ERROR` | `ERROR` | 候補者 0 人のとき: スキップ / 提出エラー |
| `skip_if_same_approver` | 0 / 1 | 0 | 1 のとき、本ステップの候補者全員が同 round の前ステップで承認済みならスキップ |

- 部門長解決関数 `resolveManager(departmentId, excludeUserId)`: 指定部門の `manager_user_id` が有効（`is_active=1`）かつ `excludeUserId` と異なればそれを返す。そうでなければ `parent_id` を辿って同じ判定を繰り返す（深さ上限 20）。`DEPT_MANAGER` は申請部門から、`DEPT_MANAGER_OF` は `approver_ref` の部門から開始する。
- ルート保存時に既定値を補完して `steps_json` に明示保存する（省略形を DB に残さない）。

**ルート保存時の検証**（`validators.mjs` の `validateRoute`。画面とサーバで同一）:

| 項目 | 違反時 |
|---|---|
| steps が 1 件以上、`seq` が 1 からの連番、`name` 非空 | 422 |
| `approver_type` 列挙、`USER` は有効ユーザー、`ROLE` は roles 存在、`DEPT_MANAGER_OF` は departments 存在 | 422 |
| `mode` / `self_action` / `on_empty` の列挙、`min_amount ≥ 0` | 422 |
| condition の `min_amount ≤ max_amount`、ID 群がマスタに存在 | 422 |
| `is_default=1` は有効ルートで 1 件（新たに default にしたら既存を自動解除） | 自動処理 |
| `priority` が既存の有効ルートと重複 | 警告（保存可。同値は id 昇順で決定的に選択） |
| 候補 0 人で `on_empty=ERROR` になり得るステップ（テスト実行時） | 警告 |
| JSON サイズ 64 KB 超 | 413 |

### 6.2 ルート選択（提出時）

1. `is_active=1` のルートを `priority` 昇順（同値は id 昇順）に走査し、`condition_json` に**すべて**一致する最初のルートを採用
2. 一致なしなら `is_default=1` のルートを採用
3. それも無ければ 422 `NO_ROUTE`「適用できる承認ルートがありません」

### 6.3 ステップ実体化（提出・再提出時）

提出（`POST /reports/:id/submit`）は 1 トランザクションで次を行う。

1. `expense_reports.department_id` に `users.department_id` を写す（NULL なら 422 `NO_DEPARTMENT`）。`total_amount / total_tax` を明細から再計算
2. 6.2 でルートを選択し、`route_snapshot_json` に保存
3. 各ステップを `seq` 順に評価し `approval_tasks` を作成（`round = 前 round + 1`。初回は 1）:

| 順 | 処理 | 結果 |
|---|---|---|
| ① | `min_amount` 判定: `total_amount < min_amount` | 候補解決を行わず `SKIPPED / skip_reason=AMOUNT_BELOW` |
| ② | 候補解決（`users.is_active=1` のみ）。`DEPT_MANAGER` → `resolveManager(申請部門, null)`、`DEPT_MANAGER_OF` → `resolveManager(approver_ref, null)`、`USER` → 当該ユーザー、`ROLE` → 当該ロール保持者全員 | 候補集合 |
| ③ | 委任: 候補者に `delegate_user_id` が設定され、提出日が `delegate_from`〜`delegate_to` 内なら代理人（有効ユーザー）も候補に加える（`is_delegate=1`）。本人は残す。あわせて本来の候補者の行に `delegate_user_id`（提出時点の委任先）を保存する — 委任先が既に候補（本人として）でも保存する。以後の承認操作はこの列だけを見る（`users.delegate_user_id` の後発変更・期間満了は影響しない。v1.3） | 候補集合 |
| ④ | 候補 0 人 | `on_empty=SKIP` → `SKIPPED / NO_CANDIDATE`、`ERROR` → 提出全体をロールバックし 422 `NO_APPROVER`「承認者が設定されていません（ステップ: {name}）。管理者に連絡してください」 |
| ⑤ | 申請者本人が候補に含まれる場合の `self_action`: `ALLOW` → そのまま。`SKIP` → 本人を除外し、空なら `SKIPPED / SELF`。`ESCALATE` → 本人を除外し、`approver_type` が `DEPT_MANAGER(_OF)` なら `resolveManager(開始部門の parent_id, 申請者)` の結果を候補にする（見つからなければ ④ の `on_empty` に従う）。`USER / ROLE` では `SKIP` と同じ | 候補集合 |
| ⑥ | `skip_if_same_approver=1` かつ 候補者全員が同 round の前ステップ（APPROVED）で `acted_by` として承認済み | `SKIPPED / SAME_APPROVER` |
| ⑦ | 残った候補を `approval_task_candidates` に保存、`status=PENDING` | |

4. `SKIPPED` ごとに `approval_history` に `SKIP`（detail に skip_reason）を残す
5. 全ステップが `SKIPPED` なら即 `APPROVED`（履歴 `AUTO_APPROVE`、`decided_at` 設定）。そうでなければ `status=PENDING`、`current_step` = 最初の PENDING タスクの seq、`decided_at=NULL`
6. `report_no` が NULL なら採番。履歴に `SUBMIT`（round=1）または `RESUBMIT`（round≥2。`comment` 任意、detail_json に旧 `route_snapshot_json` を保存）

- 候補者は**スナップショット固定**。以後のマスタ変更（部門長交代・ロール変更・無効化・委任設定）で自動再解決はしない（誰が候補だったかの追跡性を優先）。
- 再提出（RETURNED / WITHDRAWN いずれも）は round+1。ルートを再選択し、常にステップ 1 から開始する（前 round の承認は引き継がない）。前 round のタスクは status を保持したまま残す。

### 6.4 承認操作

| 操作 | 実行者 | 結果 |
|---|---|---|
| approve | 現ステップの候補者（委任先を含む）、または ADMIN の代理 | `ANY`: タスク `APPROVED` → 次ステップ。`ALL`: 候補行に `acted_at / action=APPROVE` を記録し、完了条件を満たせば `APPROVED`。最終ステップ完了で申請 `APPROVED`（`decided_at`） |
| reject | 同上（コメント必須） | タスク `REJECTED`、申請 `REJECTED`、以降タスク `CANCELLED` |
| return | 同上（コメント必須） | タスク `RETURNED`、申請 `RETURNED`、以降タスク `CANCELLED` |
| withdraw | 申請者 | 申請 `WITHDRAWN`、未処理タスク `CANCELLED` |
| cancel | 申請者（RETURNED / WITHDRAWN のみ。他は 409） | 申請 `CANCELLED`、履歴 `CANCEL` |

- **ALL の完了条件**: `candidate_user_ids` のうち判定時点で `users.is_active=1` かつ `is_delegate=0` の全員が行動済み（`acted_at IS NOT NULL`）であること。approve のたびに再判定する（無効化済みの未行動者は完了を妨げない）。
- **委任先の行動**（v1.3）: 実行者が承認・却下・差戻しをしたとき、同タスクで `delegate_user_id = 実行者` の本来の候補者（未行動）の行にも `acted_at / acted_by=委任先 / action` を記録する（実行者が本人として候補を兼ねる場合も同様）。判定は候補行のスナップショットのみで行い `users.delegate_user_id` は参照しない。履歴は `on_behalf=1, on_behalf_of_user_id=委任元`（複数の委任元を 1 回で埋めたときは先頭。全員は `detail_json.credited_principal_ids`、本人としても行動したかは `detail_json.acted_as_principal`）。委任元が自分で処理済みなら委任先の候補行は無効になる（inbox に出ず、操作は 409 `STATE_CHANGED`「委任元が既に処理済みです」）。
- **「自分の承認対象」（inbox）**の判定 SQL（委任先行 `is_delegate=1` は、自分を委任先とする委任元の行が未行動のときだけ有効。v1.3）:

```sql
SELECT t.*, r.* FROM approval_tasks t
  JOIN approval_task_candidates c ON c.task_id = t.id
  JOIN expense_reports r ON r.id = t.report_id
 WHERE c.user_id = :uid AND c.acted_at IS NULL AND t.status = 'PENDING'
   AND (c.is_delegate = 0 OR EXISTS (SELECT 1 FROM approval_task_candidates p
                                      WHERE p.task_id = t.id AND p.is_delegate = 0 AND p.delegate_user_id = c.user_id AND p.acted_at IS NULL))
   AND r.status = 'PENDING' AND t.round = r.round AND t.seq = r.current_step
 ORDER BY r.submitted_at ASC
```

- **代理承認（ADMIN）**: `POST /approvals/:taskId/approve|reject|return` に `on_behalf_of_user_id` を付けて実行する。ADMIN 自身が候補で `on_behalf_of_user_id` を指定しない（または自分自身を指定した）場合は本人として処理し `on_behalf=0`。ADMIN 自身が候補でも他の候補者を `on_behalf_of_user_id` に指定した場合は代理として処理する（本人が行動済みでも可。6.6 の「残りの有効候補 0 人」を代理承認で救済するため。v1.3）。候補外の ADMIN は `on_behalf_of_user_id`（当該タスクの候補者 ID。違えば 422）と `comment` が必須。`ALL` では `on_behalf_of_user_id` の候補行に `acted_at / acted_by=ADMIN` を記録する。`approval_tasks.acted_by` = 実操作者（ADMIN）、`approval_history` は `actor_id=ADMIN, on_behalf=1, on_behalf_of_user_id`。画面は「山田（代理: 管理者）」と表示。申請者本人への代理（`on_behalf_of_user_id = applicant_id`）と、ADMIN 自身の申請への代理は 403 `SELF_APPROVAL_FORBIDDEN`。代理対象は inbox に含めず、`GET /admin/approval-tasks?status=PENDING` と `#/admin/approval-tasks` から実行する。
- **同一トランザクション内の再検証**: approve / reject / return は `BEGIN IMMEDIATE` 内で「`r.status='PENDING' AND t.status='PENDING' AND t.seq=r.current_step AND t.round=r.round AND 実行者（または on_behalf_of_user_id）が候補で未行動`（委任先行は委任元が未行動のときのみ有効）」を SELECT で確認し、失敗は 409 `STATE_CHANGED`（message に現在状態と最終操作者）。同一タスクへの二重操作もこれで 409（本人の二重操作は tx 前に「既にこのタスクを処理済みです」で 409）。
- `submit / withdraw / cancel` はボディに `{version}` 必須。不一致は 409 `STALE_VERSION`。

### 6.5 事前プレビューとルートテスト

- `POST /api/reports/:id/preview-route`（本人）: 提出せずに「選択されるルート」「各ステップの候補者名」「スキップ予定と理由」を返す（申請画面に表示）。
- `POST /api/admin/approval-routes/test`（ADMIN）: `{applicant_id, amount, category_ids, payment_method_ids, department_id?, route?: {condition_json, steps_json}}`。`route` 指定時は保存済み定義の代わりに**未保存の定義**を評価する。返却: `matched_route`、`steps[]`（候補者名・スキップ予定・理由）、`warnings[]`（候補 0 人で ERROR になるステップ）、`shadowed_by`（より小さい priority の既存有効ルートが先に一致する場合、そのルート）。
- 双方とも 6.3 と同じ純関数 `engines/approval.js` を使う。シード投入も同関数経由。

### 6.6 候補者の後発変更

- `PUT/DELETE /admin/users` で `is_active` を 0 にする際、そのユーザーが未行動候補の PENDING タスクを集計し、レスポンス `affected_tasks:[{report_no, step_name, remaining_active_candidates}]` を返す。管理画面は警告表示し、`remaining_active_candidates=0` のものは「代理承認（`#/admin/approval-tasks`）で処理してください」と案内する。
- `GET /reports/:id` は各タスクに `candidates:[{user_id, name, is_active, is_delegate, acted_at, action}]` を返し、無効候補者を申請詳細で明示する。
- 無効化・ロール変更時は当該ユーザーのセッションを全削除する（11.3）。

## 7. 仕訳エンジン（複合仕訳の自由設定）

### 7.1 テンプレート定義 `journal_templates`

| 項目 | 値 |
|---|---|
| `event` | `APPROVAL`（承認時仕訳: 費用計上）/ `PAYMENT`（支払時仕訳: 未払金消込） |
| `tax_mode` | `EXCLUSIVE`（税抜経理: NET + TAX を使う）/ `INCLUSIVE`（税込経理: GROSS のみ）。保存時検証に使う（下表） |
| `entry_date_source` | `APPROVED_AT` / `LINE_DATE_MAX` / `SUBMITTED_AT` / `TODAY`（`TODAY` のときのみ生成時に `entry_date` を指定可。PAYMENT は `TODAY` 固定） |
| `description_template` | 伝票摘要。プレースホルダ `{report_no} {applicant_name} {department_name} {title} {entry_date} {total_amount}` |
| `lines_json` | 行ルールの配列（下表） |

行ルール:

| 項目 | 値 | 既定 | 意味 |
|---|---|---|---|
| `seq` | 1.. | 必須 | 出力順 |
| `side` | `DR` / `CR` | 必須 | 借方 / 貸方 |
| `account_source` | `FIXED` / `CATEGORY` / `PAYMENT_METHOD` / `TAX` | 必須 | 固定科目 / 経費区分の科目 / 支払方法の貸方科目 / 税区分の仮払消費税科目 |
| `account_code` | 科目コード | `FIXED` で必須 | 有効な科目 |
| `amount_source` | `GROSS` / `NET` / `TAX` | 必須 | 税込 / 税抜 / 消費税額（明細値の合算のみ。4.3） |
| `group_by` | `LINE` / `CATEGORY` / `PAYMENT_METHOD` / `TAX_CODE` / `DEPARTMENT` / `REPORT` | `REPORT` | 集約単位。`DEPARTMENT` は明細の負担部門で集約 |
| `filter` | `{category_ids, payment_method_ids, tax_codes, settlement_types}` / null | null | 対象明細の絞り込み（空=全明細）。`settlement_types` は支払方法の `settlement_type` で絞る |
| `department_source` | `APPLICANT` / `LINE` / `FIXED` / `NONE` | `APPLICANT` | 申請部門 / 明細の負担部門 / 固定 / 空 |
| `department_id` | 部門ID | `FIXED` で必須 | |
| `tax_code_source` | `LINE` / `NONE` / `FIXED` | `CATEGORY`→`LINE`、`TAX`→`LINE`、`PAYMENT_METHOD`・`FIXED`→`NONE` | 明細の税区分を引き継ぐ / 空欄（対象外） / 固定 |
| `tax_code` | 税区分コード | `FIXED` で必須 | |
| `partner_source` | `APPLICANT` / `PAYEE` / `NONE` | `PAYMENT_METHOD`→`APPLICANT`、他→`NONE` | 相手先: 申請者 / 明細の支払先（`group_by=LINE` のときのみ許可） / なし |
| `description_template` | 行摘要 | `{category_name}` | `{category_name} {payment_method_name} {line_description} {payee} {expense_date} {expense_date_range} {tax_code_name} {invoice_no} {line_count} {amount}` + 伝票用プレースホルダ |

- プレースホルダ展開は `s.replace(/\{([a-z_]+)\}/g, (m, k) => Object.hasOwn(ctx, k) ? String(ctx[k]) : m)` に固定（`Function` / `eval` 不使用）。未知名はテンプレート保存時にエラー。
- 集約行での明細単位プレースホルダの解決: グループ内で値が一意ならその値、複数なら先頭明細（seq 最小）の値 + 「 他N件」、空なら空文字。`{expense_date_range}` は `min〜max`（同日なら 1 つ）、`{line_count}` は集約明細数、`{amount}` は行金額（3 桁区切り）。

**テンプレート保存時の検証**（`validators.mjs` の `validateTemplate`。画面とサーバで同一）:

| 項目 | 違反時 |
|---|---|
| DR・CR 各 1 行以上、`seq` 連番、列挙値 | 422 |
| `FIXED` は `account_code` 必須かつ `accounts.is_active=1`。`department_source=FIXED` / `tax_code_source=FIXED` も同様 | 422 |
| `partner_source=PAYEE` は `group_by=LINE` のときのみ | 422 |
| `group_by=DEPARTMENT` は `department_source=LINE` を要求 | 422 |
| `tax_mode=INCLUSIVE` で `amount_source ∈ {NET, TAX}` または `account_source=TAX` を含む | 422 |
| `tax_mode=EXCLUSIVE` で NET / TAX を一切使わない | 警告 |
| `account_source=TAX` と `amount_source≠TAX` の組合せ、`event=PAYMENT` で NET / TAX 使用 | 警告 |
| 構造検証: `filter` が同一の行群について `GROSS = NET + TAX` とみなし、DR 側と CR 側の（NET 係数, TAX 係数）の差が 0 でない | 警告「構造的に貸借不一致になります」 |
| プレースホルダ未知名、JSON 64 KB 超 | 422 / 413 |
| `is_default=1` は event ごとに有効テンプレートで 1 件（新たに default にしたら既存を自動解除） | 自動処理 |

### 7.2 生成アルゴリズム（`engines/journal.js`、純関数）

1. 対象明細を `filter` で絞る（各行ルールごと）
2. **実効グループキー** = `group_by` のキー ∪ `account_source` が必要とするキー（`CATEGORY`→category_id、`PAYMENT_METHOD`→payment_method_id、`TAX`→tax_code）∪ `tax_code_source=LINE`→tax_code ∪ `department_source=LINE`→department_id ∪ `partner_source=PAYEE`→line。`group_by=REPORT` でも必要に応じて自動分割する（例: 貸方 `PAYMENT_METHOD/GROSS/REPORT` は支払方法が混在すれば支払方法ごとに分かれる。`CATEGORY` 集約で 10% と 8% が混在すれば税区分ごとに分かれる）
3. 実効グループキーで明細をグループ化し、`amount_source` の金額を**明細値の合算**で求める（GROSS=Σamount、NET=Σ(amount−tax_amount)、TAX=Σtax_amount）
4. `account_source` に従い科目を決定（`TAX` はグループの税区分の `tax_account_code`。NULL なら 422 `TAX_ACCOUNT_MISSING`「税区分 {code} に仮払消費税科目が設定されていません（行ルール {seq}）」、`details: {rule_seq, tax_code, line_seqs}`）。部門・税区分・相手先を各 `*_source` に従い決定し、スナップショット列（名称・コード）を埋める。`tax_rate` = 税区分の rate、`tax_amount` = 行が `GROSS` かつ `tax_code_source≠NONE` ならグループの Σtax_amount、それ以外は 0、`tax_calc_kind` = `NET` 行→`SEPARATE`（別記）、`GROSS` 行かつ税区分あり→`INCLUDED`（内税）、他→`NA`（対象外）
5. 金額 0 の行は出力しない
6. 全行を `seq` → グループキー順に並べ、行番号を付与。`source_line_ids_json` に元明細 id を保存
7. 生成結果が 0 行なら 422 `NO_TARGET_LINES`「対象となる明細がありません（テンプレートの filter を確認してください）」
8. 借方合計 = 貸方合計 を検証。不一致なら 422 `JOURNAL_UNBALANCED`。`details` に「差額」「DR 側 / CR 側それぞれで採用行ルール 0 件だった明細 seq の一覧」「科目×税区分別の差額内訳」を返す
9. `generate` は結果を `journal_entries(status=DRAFT)` + `journal_lines` として保存（既存 DRAFT があれば 409 `JOURNAL_DRAFT_EXISTS`）。`preview` は保存しない。生成結果が 1 伝票 1,000 行（7.3 の上限）を超える場合は `generate` / `preview` とも 422 `VALIDATION`（path `template`。行ルールの `group_by` を見直す。v1.3）

複合仕訳の例（税抜経理・標準テンプレート `J_STD`。明細: 旅費交通費 10,000 円 T10、会議費 5,000 円 T10、いずれも立替払い、税額は明細別 FLOOR）:

```
借方 6110 旅費交通費        9,091  T10 別記  /  貸方 2110 未払金   15,000  対象外  相手先: 山田
借方 6140 会議費            4,546  T10 別記
借方 1310 仮払消費税        1,363  T10 対象外
```

`ΣNET(13,637) + ΣTAX(1,363) = ΣGROSS(15,000)`。グループ合算値から NET を再計算する実装（15,000×100÷110=13,636）は禁止（4.3）。

### 7.3 仕訳の確定・取消・反対仕訳と申請状態

仕訳の状態:

| status | 表示名 | 編集 | 説明 |
|---|---|---|---|
| DRAFT | 下書き | ○（行編集・破棄） | `entry_no` 未採番 |
| CONFIRMED | 確定 | × | 採番済。CSV 未出力 |
| EXPORTED | 出力済 | × | CSV 出力済（`exported_at`） |
| CANCELLED | 取消 | × | 確定取消（未出力の確定仕訳のみ） |
| REVERSED | 反対仕訳済 | × | 出力済仕訳を反対仕訳で打ち消した |

- 経理は DRAFT 仕訳の行を編集（科目・部門・税区分・相手先・金額・摘要の変更、行の追加・削除）できる。`PUT /journals/:id` と `confirm` は `{version}` 必須（409 `STALE_VERSION`）。1 伝票の行数は **1,000 行まで**（`PUT` の `lines` も生成結果も超過は 422。申請明細 200 行 × 明細別テンプレートの NET + TAX + CR を収める値。v1.3）。`PUT` で `tax_calc_kind` を省略した行の既定は 税区分なし → `NA`、仮払消費税科目（`tax_codes.tax_account_code` のいずれか）→ `NA`、税額 > 0 → `INCLUDED`、他 → `SEPARATE`（7.2 のエンジン規則と CSV 列 14 の定義に一致させる。v1.3）。
- 再生成（別テンプレートで作り直し）は DRAFT を破棄してから行う。DRAFT も 申請×event ごとに 1 件（`ux_je_active`）。
- **確定**（`POST /journals/:id/confirm`）: 貸借一致必須（422 `JOURNAL_UNBALANCED`）、全行 `amount > 0`、科目有効。`entry_no` 採番、`status=CONFIRMED`。`APPROVAL` 仕訳 → 申請 `JOURNALIZED`（`journalized_at`、履歴 `JOURNALIZE`）。支払要否なしなら同一 tx で `PAID`（5 章）。`PAYMENT` 仕訳 → 申請 `PAID`（`JOURNALIZED` かつ支払要否ありの申請にのみ許可。履歴 `PAY`）。
- **確定取消**（`POST /journals/:id/cancel`、ACCOUNTING）: `CONFIRMED` のみ（`EXPORTED` は不可）。`{reason}` 必須。`status=CANCELLED`、`cancelled_by / cancelled_at / cancel_reason` を記録し、`entry_no` は保持。申請状態: `APPROVAL` → `JOURNALIZED`（または AUTO_PAID の `PAID`）から `APPROVED` に戻す（`journalized_at = paid_at = NULL`）。`PAYMENT` → `PAID` から `JOURNALIZED`（`paid_at=NULL`）。`APPROVAL` 仕訳の取消は、同申請に `CANCELLED / REVERSED` 以外の `PAYMENT` 仕訳が無いときのみ許可（409 `PAYMENT_EXISTS`。先に支払仕訳を取り消す）。履歴 `CANCEL_JOURNAL`。
- **反対仕訳**（`POST /journals/:id/reverse`、ACCOUNTING）: `EXPORTED` のみ。`{entry_date, reason}` 必須。全行の DR/CR を反転した新仕訳を `CONFIRMED` で作成（`reversal_of_id=元 id`、`template_id=NULL`、摘要「反対仕訳: {元 entry_no} {reason}」、行摘要は元行を引き継ぐ、`entry_no` 採番）、元仕訳を `REVERSED`（`reversed_by_id`）にする。申請状態の巻き戻しは確定取消と同じ（`PAYMENT_EXISTS` 判定も同じ）。反対仕訳は CSV に通常行として出力され、会計ソフト側で赤伝として取り込む。履歴 `REVERSE_JOURNAL`。
- 有効仕訳（DRAFT / CONFIRMED / EXPORTED、反対仕訳を除く）は 申請×event ごとに 1 件。アプリの検査に加え `ux_je_active` で DB 側でも担保する。
- `GET /journals/pending-reports`: 仕訳待ち = `APPROVED`、支払待ち = `JOURNALIZED かつ requires_payment=1`。各行に「下書きあり（#id）」を返す。

### 7.4 CSV 出力

- API: `POST /api/journals/exports`（ACCOUNTING）。body `{from, to, status?: ["CONFIRMED","EXPORTED"], mark_exported: true}`。応答 `text/csv; charset=utf-8`（BOM 付き・CRLF）、`Content-Disposition: attachment; filename="journal_20260905.csv"; filename*=UTF-8''%E4%BB%95%E8%A8%B3_20260905.csv`。
- 対象は `entry_date` が `from`〜`to` で `status ∈ {CONFIRMED, EXPORTED}`（反対仕訳を含む）。DRAFT / CANCELLED / REVERSED は対象外（status に指定されたら 422）。既定は `CONFIRMED` のみ。`mark_exported=true`（省略時 true。文字列 `'false'` / `'0'` / `'no'` / `'off'` は false と解釈する = `util.parseBool`。v1.3）のとき同一 tx で対象の `CONFIRMED` を `EXPORTED`、`exported_at=now` に更新し、出力ごとに `exported_at` を上書きする。監査 `JOURNAL_EXPORT`（detail: count, from, to）。再出力は `status` に `EXPORTED` を含めて実行。GET 版は設けない。
- フロントは `fetch(POST, X-Requested-With)` → `response.blob()` → `URL.createObjectURL` → `<a download>` を生成して click。
- 列（固定。列順・列名は変更しない）:

| # | 列名 | 内容 |
|---|---|---|
| 1 | 仕訳番号 | `entry_no` |
| 2 | 伝票日付 | `entry_date` |
| 3 | 行No | `seq` |
| 4 | 貸借 | `借方` / `貸方` |
| 5 | 科目コード | |
| 6 | 科目名 | スナップショット |
| 7 | 補助科目コード | 空欄（会計ソフト側で使う場合の予約列） |
| 8 | 部門コード | スナップショット（空可） |
| 9 | 部門名 | |
| 10 | 取引先 | `partner_name`（空可） |
| 11 | 税区分コード | 空可 |
| 12 | 税率 | `tax_rate`（空可） |
| 13 | 税額 | `tax_amount` |
| 14 | 税計算区分 | `別記`（税抜経理の費用行: 税額 0、仮払消費税行が別にある）/ `内税`（税込経理の費用行: 税額=グループ税額）/ `対象外` |
| 15 | 金額 | 整数 |
| 16 | 摘要 | 行摘要（空なら伝票摘要） |
| 17 | 申請番号 | `report_no` |
| 18 | 申請者 | 申請者名 |
| 19 | 伝票種別 | `承認` / `支払` / `反対仕訳` |
| 20 | インボイス登録番号 | 明細の `invoice_no`（集約行はプレースホルダ規則と同じ。複数なら先頭 + 「 他N件」） |

- セル生成規則（`util.csvText`）: 文字列列は必ず `"…"` で囲み `"`→`""`。先頭が `= + - @ \t \r` のいずれかなら先頭に `'` を付与（数式インジェクション対策）。金額・税額・行No は引用符なし整数でこの規則を適用しない。

```js
function csvText(v){ let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; }
```

### 7.5 テンプレートのテスト

`POST /api/journals/preview`（ACCOUNTING / ADMIN）: `{report_id, template_id?, template?: {event, tax_mode, entry_date_source, description_template, lines_json}, entry_date?}`。`template` 指定時は保存済み定義の代わりに未保存の定義を評価する。管理画面 `#/admin/templates` で承認済（または任意）の申請を選び「プレビュー」すると、生成結果・貸借合計・差額・`JOURNAL_UNBALANCED` の詳細ヒントを表示する。

## 8. API 一覧（すべて `/api` 配下、JSON）

| メソッド | パス | 権限 | 内容 |
|---|---|---|---|
| POST | /auth/login | 公開 | `{login_id, password}` → ユーザー情報 + Set-Cookie（11.3 / 11.4） |
| POST | /auth/logout | ログイン | セッション破棄 |
| GET | /auth/me | ログイン | 自分の情報（ロール、部門、部門長かどうか、`must_change_password`） |
| PUT | /auth/password | ログイン | `{current_password, new_password}`（11.4） |
| GET | /auth/config | 公開 | ログイン画面用 `{company_name, show_demo_hint, demo_accounts:[{login_id, password, label}]}`。`show_demo_hint=0` または `demoMode=false` のとき `demo_accounts` は空配列（v1.2 追記） |
| GET | /masters | ログイン | 有効マスタ一括（区分・支払方法・税区分・部門・ユーザー(最小)・科目・ロール・設定の表示用項目） |
| GET | /dashboard | ログイン | 要対応（差戻し/取下げ/下書き件数）、自分の申請 状態別件数、承認待ち件数、（経理）仕訳待ち/支払待ち/未確定仕訳件数 |
| GET | /reports?scope=mine\|all&status=&q=&limit=&offset= | ログイン（all は ACCOUNTING/ADMIN） | 一覧 `{items, total}`。ACCOUNTING の `scope=all` は他人の DRAFT を含まない（自分の DRAFT は含む。v1.3） |
| POST | /reports | ログイン | 下書き作成 `{title, purpose, lines:[…]}`（下記許可フィールド） |
| GET | /reports/:id | 閲覧権限者（下記） | 詳細（明細・タスク・候補者・履歴・仕訳・ルートスナップショット・`requires_payment`） |
| PUT | /reports/:id | 本人（編集可状態） | 更新（`version` 必須） |
| DELETE | /reports/:id | 本人（DRAFT） | 物理削除 |
| POST | /reports/:id/submit | 本人 | `{version, comment?}` 提出/再提出（6.3）。`comment` は submit / withdraw / cancel とも 1,000 文字以内の文字列（超過・文字列以外は 422。v1.3） |
| POST | /reports/:id/withdraw | 本人 | `{version, comment?}` 取下げ |
| POST | /reports/:id/cancel | 本人（RETURNED/WITHDRAWN） | `{version, comment?}` 取消 |
| POST | /reports/:id/preview-route | 本人 | ルート・承認者のプレビュー |
| POST | /reports/:id/copy | 本人（全状態） | 複製して新規下書き（5 章） |
| GET | /approvals/inbox | ログイン | 自分の承認待ち（6.4 の SQL）。項目: task_id, report_id, report_no, title, applicant_name, department_name, total_amount, submitted_at, round, step_name, seq, total_steps, mode, acted_count, candidate_count, days_elapsed |
| GET | /approvals/history?limit=&offset= | ログイン | 自分が処理したタスク一覧 |
| POST | /approvals/:taskId/approve \| reject \| return | 候補者 / ADMIN | `{comment, on_behalf_of_user_id?}`（reject/return と代理は comment 必須） |
| GET | /journals/pending-reports | ACCOUNTING | 仕訳待ち（APPROVED）と支払待ち（JOURNALIZED かつ要支払）の申請 |
| GET | /journals/templates?event=&is_active= | ACCOUNTING / ADMIN | 仕訳テンプレート一覧 `{items, total}`（仕訳作成モーダルの選択肢用。既定は有効のみ。v1.2 追記） |
| POST | /journals/preview | ACCOUNTING / ADMIN | 7.5 |
| POST | /journals/generate | ACCOUNTING | `{report_id, template_id, entry_date?}` → DRAFT 保存 |
| GET | /journals?status=&from=&to=&limit=&offset= | ACCOUNTING | 仕訳一覧 `{items, total}` |
| GET | /journals/:id | ACCOUNTING | 詳細 |
| PUT | /journals/:id | ACCOUNTING（DRAFT） | `{version, entry_date, description, lines:[…]}` 行編集（全置換） |
| POST | /journals/:id/confirm | ACCOUNTING | `{version}` 確定 |
| POST | /journals/:id/cancel | ACCOUNTING（CONFIRMED） | `{version, reason}` 確定取消 |
| POST | /journals/:id/reverse | ACCOUNTING（EXPORTED） | `{version, entry_date, reason}` 反対仕訳 |
| DELETE | /journals/:id | ACCOUNTING（DRAFT） | 破棄 |
| POST | /journals/exports | ACCOUNTING | CSV（7.4） |
| GET/POST/PUT/DELETE | /admin/users, /admin/departments, /admin/accounts, /admin/tax-codes, /admin/categories, /admin/payment-methods, /admin/roles, /admin/approval-routes, /admin/journal-templates | ADMIN | マスタ CRUD。DELETE は参照なし（FK・JSON とも）なら物理削除、参照ありなら 409 `IN_USE`（削除も無効化もしない。無効化は PUT `{is_active:0}` で行う。4.5）。users は削除せず無効化のみ、システムロールは削除不可。`PUT /admin/payment-methods/:id` で提出済み申請明細が参照する支払方法の `settlement_type` を変えると 409 `IN_USE`（5 章。v1.3） |
| POST | /admin/users/:id/reset-password | ADMIN | `{new_password?}`（省略時はサーバが 12 文字生成し応答で 1 回だけ返す）→ `must_change_password=1` |
| GET | /admin/approval-tasks?status=PENDING&limit=&offset= | ADMIN | 進行中タスク（申請No・ステップ名・候補者名・無効ユーザー警告）。代理承認の入口 |
| POST | /admin/approval-routes/test | ADMIN | 6.5 |
| GET | /admin/audit-logs?from=&to=&user_id=&action=&target_type=&target_id=&limit=&offset= | ADMIN | 監査ログ（追記専用。UPDATE / DELETE の API は設けない） |
| GET/PUT | /admin/settings | ADMIN | 会社名・税丸め・年度開始月・少額特例・デモヒント表示 |
| POST | /admin/backup | ADMIN | `VACUUM INTO 'data/backup-YYYYMMDD-HHmmss.db'` → ファイル名を返す |

### 8.1 共通規約

- 書込み API は `Content-Type: application/json` 必須（違反 415）。ボディ上限 1 MiB（超過 413）。JSON 構文エラー・必須ヘッダ欠落・**JSON ボディがオブジェクト以外（文字列・数値・真偽値・配列）**は 400（ボディ無しは `{}` として扱う。v1.3）、業務検証は 422、ロックは 429。
- エラー形式: `{ "error": { "code": "…", "message": "…", "details": [...] } }`。HTTP: 400/401/403/404/409/413/415/422/429/500（500 は `INTERNAL`）。
- エラーコード一覧: `VALIDATION, BAD_HOST, UNAUTHORIZED, FORBIDDEN, NOT_FOUND, LOCKED, WRONG_PASSWORD, LAST_ADMIN, IN_USE, NO_ROUTE, NO_APPROVER, NO_DEPARTMENT, TAX_CODE_OUT_OF_PERIOD, STALE_VERSION, STATE_CHANGED, SELF_APPROVAL_FORBIDDEN, NO_TARGET_LINES, JOURNAL_UNBALANCED, JOURNAL_DRAFT_EXISTS, PAYMENT_EXISTS, TAX_ACCOUNT_MISSING`（422。`account_source=TAX` の行でグループの税区分の `tax_account_code` が NULL。7.2）、`INTERNAL`（500。想定外の例外。v1.3 追記）。
- ページング: `limit`（既定 50、最大 500）/ `offset`。応答は `{items: [], total: n}`。
- `POST/PUT /reports` の許可フィールド: `{title, purpose, version, lines:[{expense_date, category_id, payment_method_id, tax_code, department_id?, amount, tax_amount?, has_qualified_invoice?, payee, description, invoice_no}]}`。`total_amount / total_tax / status / applicant_id / report_no / route_id` はサーバ計算・上書き不可。明細は全置換で `seq` を 1 から再採番。
- `PUT /admin/users/:id` の許可フィールド: `login_id, name, email, department_id, is_active, roles, delegate_user_id, delegate_from, delegate_to`（password 系は受け付けない）。
- `GET /reports/:id` の閲覧権限: 本人 / 当該申請のいずれかの round・ステップで候補となったユーザー（`approval_task_candidates`）/ `approval_history.actor_id` / ADMIN / ACCOUNTING（**他人の未提出 DRAFT を除く**。3 章の経理の権限に合わせる。v1.3）。
- ルート・テンプレートの JSON は `validateRoute / validateTemplate` を通した検証済みオブジェクトを再 `JSON.stringify` して保存する（クライアント文字列をそのまま保存しない）。
- すべての書込み API はトランザクション内で実行し `audit_logs` に記録する（11.1）。

### 8.2 監査ログ

- `action` 一覧: `LOGIN_OK, LOGIN_FAIL, LOGIN_LOCKED, LOGOUT, PASSWORD_CHANGE, PASSWORD_RESET, REPORT_CREATE, REPORT_UPDATE, REPORT_DELETE, REPORT_SUBMIT, REPORT_WITHDRAW, REPORT_CANCEL, REPORT_COPY, APPROVE, REJECT, RETURN, JOURNAL_GENERATE, JOURNAL_UPDATE, JOURNAL_CONFIRM, JOURNAL_CANCEL, JOURNAL_REVERSE, JOURNAL_DELETE, JOURNAL_EXPORT, MASTER_CREATE, MASTER_UPDATE, MASTER_DISABLE（target_type=テーブル名）, SETTINGS_UPDATE, BACKUP, ACCESS_DENIED`。
- `detail_json` の形: マスタ更新 `{before, after}`（password_hash / password_salt は除外）、承認 `{comment, on_behalf_of_user_id}`、出力 `{count, from, to}`、ログイン失敗 `{login_id}`。`ip` は接続元。
- 記録位置: 成功系は同一 tx 内（失敗時は共にロールバック）。`LOGIN_FAIL / LOGIN_LOCKED / ACCESS_DENIED` はハンドラ外側の共通ミドルウェアで tx 外に記録。

## 9. 画面一覧（hash ルーティング）

| ルート | 画面 | 主な内容 |
|---|---|---|
| `#/login` | ログイン | ID/パスワード。`app_settings.show_demo_hint=1` のときデモアカウント一覧をヒント表示（クリックで ID/パスワードを入力欄に転記）。401 からの遷移は `#/login?next=<元の hash>` でログイン後に復帰 |
| `#/` | ダッシュボード | 先頭に**要対応**ブロック（差戻し n件 / 取下げ n件 / 下書き n件。クリックで `#/reports?status=…`）。自分の申請 状態別件数カード、承認待ち件数、最近の申請、（経理）仕訳待ち / 支払待ち / 未確定仕訳（DRAFT）の 3 件数（各カードから該当タブへ） |
| `#/reports` | 申請一覧 | 状態フィルタ、検索、新規作成。空状態「申請はありません」 |
| `#/reports/new`, `#/reports/:id/edit` | 申請作成/編集 | ヘッダ（件名・目的・申請部門は表示のみ）+ 明細グリッド（行追加/削除、区分選択で税区分自動、負担部門、税額は自動計算＋手入力可で差分表示、適格請求書チェック、合計自動計算。1 明細 = 2 段表示: 上段 = 日付・経費区分・支払方法・税区分・金額・税額 / 下段 = 負担部門・適格請求書・支払先・摘要・インボイス登録番号。1,280px 幅で横スクロールなし。無効化されたマスタを参照する明細は現在値を「名称（無効）」として選択状態のまま表示し、変更するまで保存できない＝サーバの 422 で止まる）、承認ルートプレビュー、保存/提出（保存中は保存・提出を無効化し多重送信しない）。RETURNED の編集時は上部に**差戻しバナー**（最新 round の RETURN 履歴: 承認者名・ステップ名・日時・コメント）。再提出時にコメント入力欄 |
| `#/reports/:id` | 申請詳細 | 明細、**ステッパー**（ステップごとに 名前 / 状態: 済・現在・待ち・スキップ・取消 / 候補者名（ALL は 済 n/m、無効候補は打消し表示）/ 処理者と日時（代理は「山田（代理: 管理者）」）/ コメント / スキップ理由。現在ステップを強調。前 round は折り畳み）、履歴タイムライン（差戻し理由と再提出コメントを並べて表示）、仕訳（あれば。状態と番号）、`requires_payment` 表示、操作ボタン（状態と権限で出し分け） |
| `#/approvals` | 承認 | 「承認待ち」「処理済」タブ。承認待ちは inbox の項目（金額・ステップ位置 seq/total・ALL 進捗・round≥2 は「再提出」バッジ・経過日数）を表示。詳細から 承認/却下/差戻し（コメント）。空状態「現在、承認待ちの申請はありません」 |
| `#/accounting` | 経理 | 「仕訳待ち」「支払待ち」「仕訳一覧」「CSV出力」タブ。仕訳待ち/支払待ちの各行に「仕訳作成」ボタン → モーダル（event は状態から自動: APPROVED→APPROVAL / JOURNALIZED→PAYMENT。テンプレートは event 一致かつ有効のみ、`is_default` を初期選択。計上日は `entry_date_source=TODAY` のときのみ入力可）→「プレビュー」で行・貸借合計・差額を表示 →「この内容で作成」→ `#/accounting/journals/:id` へ。「下書きあり」バッジと開くリンク。CSV出力は期間・状態・`mark_exported` を指定 |
| `#/accounting/journals/:id` | 仕訳詳細 | 行編集（DRAFT: 科目・部門・税区分・相手先・金額・摘要、行の追加/削除）、貸借合計と差額表示、確定 / 確定取消（CONFIRMED）/ 反対仕訳（EXPORTED）/ 破棄（DRAFT） |
| `#/admin/users` 他 | マスタ管理 | users（委任設定・パスワード初期化・無効化時の `affected_tasks` 警告）/ departments / accounts / tax-codes / categories / payment-methods / roles / settings / audit（action・対象での絞り込み）/ backup |
| `#/admin/approval-tasks` | 進行中タスク | PENDING タスク一覧（申請No・ステップ名・候補者名・無効ユーザー警告）。代理承認/却下/差戻し（被代理者選択 + コメント必須） |
| `#/admin/routes` | 承認ルート設計 | 一覧 + 編集（条件、ステップ表の追加/削除/並替、各項目のドロップダウン、既定値を明示表示）+ **保存前テスト実行**（未保存定義を送信。`shadowed_by` 警告）+ JSON 入出力。保存前に `validateRoute` で行単位のエラー表示 |
| `#/admin/templates` | 仕訳テンプレート設計 | 一覧 + 編集（行ルール表）+ 承認済申請を選んで**保存前プレビュー** + JSON 入出力。保存前に `validateTemplate` で行単位のエラー・警告表示 |
| `#/account` | アカウント | パスワード変更、自分のロール/部門/委任設定の確認。`must_change_password=1` のときは他画面を表示しない |

- ナビゲーションはロールに応じて表示（一般: ダッシュボード/申請/承認/アカウント、経理: +経理、管理者: +管理）。
- **ボタン文言（固定）**: 保存 / 提出 / 再提出 / 取下げ / 取消 / 複製 / 承認 / 却下 / 差戻し / 仕訳作成 / プレビュー / 確定 / 確定取消 / 反対仕訳 / 破棄 / CSV出力（「申請する」「申請取消」等の同義語は使わない）。
- 数値は 3 桁区切り、日付は `YYYY/MM/DD` 表示（保存は `YYYY-MM-DD`）。

### 9.1 フロント実装規約

- 全出力は `textContent` または `esc()` 経由（XSS 対策）。`innerHTML` へ渡す文字列は必ず `esc()` を通す。
- HTML およびテンプレ文字列に `style=` 属性・`on*=` 属性・`javascript:` URL を書かない（CSP `style-src 'self'` でブロックされる）。動的スタイルは `el.classList` または `el.style.<prop> = 値` のみ。
- `index.html` は `<link rel="stylesheet" href="/styles.css">` と `<script type="module" src="/js/app.js">` のみ。インライン script / style を置かない。
- 表示の切替は `el.hidden`。外部 CDN・Web フォント参照禁止。
- API クライアントは全リクエストに `X-Requested-With: fetch` と `credentials: 'same-origin'` を付け、401 なら `#/login?next=` へ遷移、409 `STALE_VERSION / STATE_CHANGED` は再読込を促すトースト、422 は `details` をフォーム項目に紐付けて表示する。

## 10. デモデータ（初回起動時に投入。`config.demoMode=true` のとき）

### 10.1 マスタ

- 会社: サンプル株式会社。設定: `tax_rounding=FLOOR`, `fiscal_year_start_month=4`, `small_amount_special=0`, `show_demo_hint=1`
- 部門（code / 名称 / parent / 部門長）: `EXEC` 経営（役員室）/ parent なし / shacho、`SALES` 営業部 / 経営 / sato、`DEV` 開発部 / 経営 / tanaka、`ADM` 管理部 / 経営 / takahashi
- ユーザー（ログインID / パスワード / 所属 / ロール）:
  - `admin` / `admin1234` / 管理部 / ADMIN
  - `shacho` / `pass1234` / 経営（部門長）/ EXECUTIVE
  - `senmu` / `pass1234` / 経営 / EXECUTIVE
  - `sato` / `pass1234` / 営業部（部門長）
  - `yamada` / `pass1234` / 営業部（一般）
  - `tanaka` / `pass1234` / 開発部（部門長）
  - `ito` / `pass1234` / 開発部（一般）
  - `takahashi` / `pass1234` / 管理部（部門長）/ ACCOUNTING
  - `suzuki` / `pass1234` / 管理部（一般）/ ACCOUNTING
- 勘定科目: 1110 現金, 1120 普通預金, 1310 仮払消費税, 1320 仮払金, 2110 未払金, 2130 未払金（法人カード）, 6110 旅費交通費, 6120 通信費, 6130 交際費, 6140 会議費, 6150 消耗品費, 6160 新聞図書費, 6170 支払手数料, 6190 雑費
- 税区分（code / 名称 / rate / 控除 / 仮払消費税科目 / 有効期間）:

| code | 名称 | rate | deductible | 科目 | 期間 |
|---|---|---|---|---|---|
| T10 | 課税仕入10% | 10 | 100 | 1310 | — |
| T08 | 課税仕入8%（軽減） | 8 | 100 | 1310 | — |
| T10N80 | 課税仕入10%（適格なし・80%控除） | 10 | 80 | 1310 | 〜2026-09-30 |
| T10N50 | 課税仕入10%（適格なし・50%控除） | 10 | 50 | 1310 | 2026-10-01〜2029-09-30 |
| TEX | 非課税 | 0 | 100 | — | — |
| TNA | 不課税 | 0 | 100 | — | — |

- 経費区分: 旅費交通費→6110/T10、通信費→6120/T10、交際費→6130/T10、会議費→6140/T10、消耗品費→6150/T10、新聞図書費→6160/T10、支払手数料→6170/T10、雑費→6190/T10
- 支払方法: `CASH` 立替払い→2110 / `REIMBURSE`、`CARD` 法人カード→2130 / `EXTERNAL`、`ADV` 仮払金精算→1320 / `NONE`
- 承認ルート（すべて 経理確認 = ROLE ACCOUNTING, ANY, self_action=SKIP, on_empty=ERROR, skip_if_same_approver=1。2 段目の 役員承認 / 管理部長確認 も skip_if_same_approver=1。部門長承認のみ 0。v1.3 でシードに合わせ明記）:

| code | 名称 | priority | 条件 | ステップ |
|---|---|---|---|---|
| `R_HIGH` | 高額申請 | 10 | min_amount 100,000 | 部門長承認（DEPT_MANAGER, ESCALATE, on_empty=SKIP）→ 役員承認（ROLE EXECUTIVE, **ALL**, skip_if_same_approver=1）→ 経理確認 |
| `R_DEV` | 開発部 | 12 | department_ids=[開発部] | 部門長承認（DEPT_MANAGER, ESCALATE, on_empty=SKIP）→ 管理部長確認（DEPT_MANAGER_OF=管理部, skip_if_same_approver=1）→ 経理確認 |
| `R_ENT` | 交際費 | 15 | category_ids=[交際費] | 部門長承認（DEPT_MANAGER, ESCALATE, on_empty=SKIP）→ 役員承認（ROLE EXECUTIVE, ANY, skip_if_same_approver=1）→ 経理確認 |
| `R_STD` | 標準 | 20 | default | 部門長承認（DEPT_MANAGER, ESCALATE, on_empty=SKIP）→ 経理確認 |

- 仕訳テンプレート:
  - `J_STD` 標準（税抜経理）APPROVAL 既定: DR CATEGORY/NET/CATEGORY（tax_code_source=LINE → 税区分混在時は分割）、DR TAX/TAX/TAX_CODE、CR PAYMENT_METHOD/GROSS/PAYMENT_METHOD（partner=APPLICANT）
  - `J_INC` 税込経理 APPROVAL: DR CATEGORY/GROSS/CATEGORY、CR PAYMENT_METHOD/GROSS/PAYMENT_METHOD（partner=APPLICANT）
  - `J_LINE` 明細別（税抜）APPROVAL: DR CATEGORY/NET/LINE（partner=PAYEE, department_source=LINE）、DR TAX/TAX/LINE、CR PAYMENT_METHOD/GROSS/REPORT（partner=APPLICANT。支払方法混在時は実効グループキーで自動分割）
  - `J_PAY` 支払（振込）PAYMENT 既定: DR PAYMENT_METHOD/GROSS/PAYMENT_METHOD（filter: settlement_types=[REIMBURSE], partner=APPLICANT）、CR FIXED 1120/GROSS/REPORT（同 filter）。法人カード（2130）の消込は引落時に会計ソフト側で行う（解説書に記載）

### 10.2 サンプル申請一覧

| # | 申請者 | 件名 | 合計（税込） | 支払方法 | 状態 | 現在ステップ / 備考 |
|---|---|---|---|---|---|---|
| 1 | yamada | 客先訪問交通費 | 3,480 | CASH | DRAFT | 未採番 |
| 2 | yamada | 展示会出張 | 15,000 | CASH | PENDING | R_STD 1段目（sato 承認待ち）。明細 旅費 10,000 + 会議費 5,000（7.2 の例と同一） |
| 3 | yamada | 打合せ会議費 | 8,640 | CASH | RETURNED | sato のコメント「日付が領収書と不一致」。会議費（弁当）T08 3,240 + 会議費 T10 5,400 |
| 4 | ito | 検証機材購入 | 120,000 | CARD | PENDING | R_HIGH 2段目 役員承認 ALL（shacho 承認済 1/2、senmu 待ち） |
| 5 | ito | 開発合宿交通費 | 42,000 | CASH | JOURNALIZED | R_DEV 全承認済 → J_STD 確定済。支払待ち |
| 6 | sato | 営業部懇親会 | 66,000 | CASH | APPROVED | R_ENT。部門長本人 → ESCALATE で shacho 承認、senmu 役員承認、takahashi 経理確認済。仕訳待ち |
| 7 | tanaka | 技術書購入 | 9,900 | CASH | REJECTED | takahashi コメント「私費対象のため却下」。複製再申請の体験用 |
| 8 | suzuki | 事務用品 | 4,400 | CASH | PENDING | R_STD 1段目 部門長承認（takahashi 待ち）。takahashi が承認すると 2段目 経理確認は本人 SKIP 後の候補 {takahashi} が前ステップで承認済みのため `SKIPPED / SAME_APPROVER` となり即 APPROVED（6.3 ⑥ の実演。v1.2 で修正） |
| 9 | takahashi | 決算説明会会場費 | 55,000 | CASH | APPROVED | R_STD。部門長本人 → ESCALATE で shacho 承認。経理確認は本人 SKIP で候補 suzuki のみ → suzuki 承認済。J_STD の **DRAFT 仕訳あり**（行編集→確定の体験用） |
| 10 | ito | 出張仮払精算 | 30,000 | ADV | PAID | 支払要否なし → 承認仕訳確定と同時に AUTO_PAID |
| 11 | yamada | 個人タクシー利用 | 6,600 | CASH | PENDING | R_STD 1段目。has_qualified_invoice=0 → T10N80（expense_date 2026-09-02） |
| 12 | senmu | 役員会議費 | 12,000 | CASH | PENDING | R_STD。経営の部門長 shacho が候補 |

- 投入はエンジン経由（生 INSERT ではなく提出・承認・仕訳 API と同じ関数）で行い整合性を保つ。日時は投入日基準で相対設定（#4 は 3 日前提出など）。申請 id はサンプル番号と一致し、`report_no` は提出の時系列順に採番される（`src/seed-samples.js`）。
- #4 で `mode=ALL` の 1/2 進捗、#5 で `DEPT_MANAGER_OF`、#6 / #9 で `ESCALATE`、#3 で税区分分割、#8 で `skip_if_same_approver`（承認操作後）、#10 で支払不要パスが確認できる。
- 補足: 役員本人（senmu 等）の 100,000 円以上の申請や交際費申請では、部門長承認（shacho）の後の 役員承認 は本人除外後の候補 {shacho} が前ステップで承認済みのため `SKIPPED / SAME_APPROVER` になる（10.1 の skip_if_same_approver=1 による。v1.3 追記）。

### 10.3 デモアカウントで見えるもの

| ログイン | ダッシュボード | 承認待ち | 経理 | 管理 |
|---|---|---|---|---|
| yamada | 要対応: 差戻し 1・下書き 1、承認中 2 | 0 | — | — |
| sato | 自分の申請 承認済 1 | #2, #11（部門長承認） | — | — |
| shacho | — | #12 | — | — |
| senmu | 承認中 1 | #4（ALL 残り 1） | — | — |
| takahashi | 自分の申請 承認済 1（#9） | #8（部門長承認） | 仕訳待ち #6・#9（下書きあり）、支払待ち #5、未確定仕訳 1 | — |
| admin | — | 0 | — | 進行中タスク 5 件、監査ログ |

### 10.4 デモウォークスルー（README・解説書と同一内容）

| 手順 | 操作 | 期待結果 |
|---|---|---|
| ① | `yamada` でログイン → 要対応「差戻し 1」→ #3 を開き、差戻しバナーの理由を確認 → 日付を修正 → コメント「日付修正しました」で再提出 | 状態「承認中」、round=2、ステッパー 1段目が sato |
| ② | `sato` でログイン → 承認待ち 3 件 → #3（再提出バッジ）を承認 | 承認待ち 2 件。#3 は経理確認へ |
| ③ | `takahashi` でログイン → 承認待ちで #3 を承認 → 経理「仕訳待ち」から #3 を「仕訳作成」→ J_STD → プレビューで会議費が T08 / T10 の 2 行に分かれることを確認 → 作成 → 摘要を 1 行修正 → 確定 | #3 は「仕訳済」、仕訳番号 `JE-2026-000nn` |
| ④ | 「支払待ち」から #3 を「仕訳作成」→ J_PAY → 確定 → 「CSV出力」で当月を出力 | #3 は「支払済」。CSV に 承認・支払 の 2 伝票 |
| ⑤ | `admin` でログイン → 承認ルート `R_HIGH` を開き「テスト実行」（申請者 ito、金額 150,000）→ 監査ログで ①〜④ の記録を確認 | 候補者 tanaka → shacho・senmu（ALL）→ takahashi・suzuki が表示。監査ログに REPORT_SUBMIT / APPROVE / JOURNAL_CONFIRM / JOURNAL_EXPORT |

- やり直しは `reset.cmd`（`node server.js --reset-demo`）。

## 11. 非機能・セキュリティ

### 11.1 DB アクセス規約（`node:sqlite`）

- オープン: `new DatabaseSync(dbPath, { enableForeignKeyConstraints: true })` の後に `PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;` を実行し、起動時に `PRAGMA foreign_keys` が 1 を返すことを assert する。
- 同期トランザクションヘルパ（`db.js`）。全書込み API はこれ経由に限定する:

```js
function tx(fn) {
  if (db.isTransaction) return fn();                       // 入れ子は参加
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    if (r && typeof r.then === 'function') throw new Error('tx callback must be sync');
    db.exec('COMMIT'); return r;
  } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e; }
}
```

- 規約: ボディ読取・JSON パース・入力検証・scrypt・外部 I/O などの非同期処理は `tx()` の**外（前）**で完了させる。`tx()` 内では `await` / `setTimeout` / ファイル I/O を禁止。ハンドラの構造は「await で入力を揃える → 同期 `tx()` → レスポンス」に固定する。
- バインド正規化 `util.bind(v)`: `undefined`→`null`、`boolean`→`1/0`、`Date`→ISO 文字列。`run / get / all` の引数は必ずこれを通す（`node:sqlite` は boolean / undefined をバインドできない）。
- マイグレーション: `PRAGMA user_version` で版管理。`migrations = [sqlV1, …]` を順に `tx()` で適用し `user_version` を更新。
- 採番は 4.4 の `UPDATE … RETURNING` を同一 tx 内で行う。
- 楽観ロック: `expense_reports.version` / `journal_entries.version`。
- 終了処理: `SIGINT` / `SIGTERM` で `PRAGMA wal_checkpoint(TRUNCATE)` → `db.close()`。

### 11.2 パスワード

- scrypt（N=16384, r=8, p=1, 64 byte）+ 16 byte ランダム salt、`timingSafeEqual` 比較。Promise 化した非同期 `crypto.scrypt` を使う（N を大きくする場合は `maxmem = 128 × N × r × 2`）。保存形式は `password_salt`（hex）+ `password_hash`（hex）。
- ポリシー: 8〜128 文字、英字と数字を各 1 文字以上、`login_id` と同一不可、前後空白不可。
- `PUT /auth/password`: current 不一致は 422 `WRONG_PASSWORD`（11.4 のロックカウンタを共用）。成功時は当該ユーザーの他セッションを全削除。
- `POST /admin/users/:id/reset-password` 後は `must_change_password=1`。フロントは 1 のとき `#/account` 以外を表示しない。
- デモ: `config.demoMode=true` でデモアカウント投入。README に「実運用では `demoMode=false` で起動し admin のみ作成（初期パスワードは起動時に生成し標準出力に 1 回表示）、初回ログインで変更」を記載。

### 11.3 セッション

- 発行: `token = crypto.randomBytes(32).toString('base64url')`。DB には `sessions.id = sha256(token)` の hex のみ保存し平文は保存しない。ログイン成功時は受信 Cookie の有無に関わらず新規発行し、受信 Cookie に対応する行があれば DELETE する（固定化対策）。
- Cookie: `ewf_session=<token>; HttpOnly; SameSite=Lax; Path=/; Max-Age=<sessionHours×3600>`。`config.cookieSecure=true` のときのみ `; Secure`（HTTPS リバースプロキシ配下で使う。既定 false は 127.0.0.1 直打ち等での不安定を避けるため）。
- 検証: 毎リクエスト `sessions JOIN users` で `expires_at > now` かつ `users.is_active = 1` を確認。`last_seen_at` は前回更新から 60 秒以上経過した場合のみ UPDATE。有効期限は絶対 12 時間（スライドなし）。
- 失効: logout は行 DELETE + `Set-Cookie: ewf_session=; Max-Age=0; Path=/`。パスワード変更時は他セッション全削除。ADMIN による `is_active=0` またはロール変更時は当該ユーザーの全セッションを削除。
- 掃除: ログイン処理の冒頭で `DELETE FROM sessions WHERE expires_at < now`。

### 11.4 ログインガード

- `loginGuard = new Map()`。key は `login_id.trim().toLowerCase()`（ユーザーの存在有無に関わらず同一経路）。値 `{fails, firstAt, lockedUntil}`。
- 手順: (1) key がロック中なら scrypt を実行せず 429 `LOCKED`（`retry_after_sec`、`Retry-After` ヘッダ）。(2) ユーザー取得。存在しない／無効の場合も固定ダミーハッシュに対して scrypt を実行し所要時間を揃える。(3) 失敗時 `fails++`（5 分窓、窓外なら `firstAt` をリセット）。5 回到達で `lockedUntil = now + 5 分`。(4) 成功時は key を削除。(5) 失敗応答は常に 401「ログインIDまたはパスワードが違います」。(6) Map の無制限増加を防ぐため、`login_id` が 50 文字（管理 API の上限と同値）を超える入力は scrypt もガード記録も行わず 422 で弾き（どのユーザーにも一致し得ないため存在有無は漏れない）、窓外（最初の失敗から 5 分超）かつロック満了のエントリはログイン処理の冒頭で掃除する（`sweepLoginGuard`。v1.3）。
- 監査: `LOGIN_OK / LOGIN_FAIL / LOGIN_LOCKED` を tx 外で記録。README に「ロックはサーバ再起動で解除される（永続ロックではない）」。

### 11.5 HTTP・ヘッダ・CSRF

- `server.listen(config.port, config.host)`（既定 `127.0.0.1`）。他 PC から使う場合のみ `host` を `0.0.0.0` にし、その際は全デモパスワードを変更する（README）。
- Host 検証: `Host` ヘッダのホスト部（ポート除く）が `allowedHosts` に無ければ 400 `BAD_HOST`。
- CSRF: 書込み・読取を問わず `/api` は `X-Requested-With: fetch` 必須（欠落 400）。加えて `Sec-Fetch-Site` が存在し `cross-site` / `same-site` なら 403（`same-origin` / `none` / 未送信は許可）。
- レスポンスヘッダ: `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`。API 応答は `Cache-Control: no-store`、静的ファイルは `no-cache`。
- 静的配信: `publicDir = path.resolve(__dirname, 'public')`、`p = path.resolve(publicDir, '.' + decodeURIComponent(pathname))` が `publicDir + path.sep` で始まらなければ 404。`.` 始まりのファイルは拒否。MIME: `.html text/html; charset=utf-8` / `.js .mjs text/javascript; charset=utf-8` / `.css text/css; charset=utf-8` / `.svg image/svg+xml` / `.ico image/x-icon` / `.png image/png` / `.woff2 font/woff2`。未知拡張子は 404。`/` → `index.html`。
- 入力検証: 型・必須・長さ・金額範囲（1〜99,999,999）・日付妥当性・マスタ存在確認。SQL は全てプレースホルダ。
- 認可はすべてサーバ側で判定（フロントの出し分けは利便性のみ）。403 は `ACCESS_DENIED` として監査。

### 11.6 ログ

- 標準出力に 1 行/リクエスト（時刻・メソッド・パス・ステータス・ms）。listen 成功時に `READY http://localhost:8787` を出力。

### 11.7 テスト

- unit: `engines/approval.js`（ルート選択の境界値 [min, max)、ESCALATE / SKIP / ALLOW、ALL 完了条件と無効化、委任、skip_if_same_approver、on_empty）、`engines/journal.js`（実効グループキーの自動分割、税区分分割、貸借不一致検出とヒント、0 行、プレースホルダ解決）、`util`（税計算 FLOOR / ROUND / 控除割合、csvText、bind）。
- e2e: ポート 0 でサーバを in-process 起動し、`fetch` + 自作 Cookie ジャーで 10.4 のウォークスルーを自動化。楽観ロック衝突（409）、権限 403、代理承認、確定取消・反対仕訳、CSV 列数・BOM・エスケープを含む。
- 実行: `node --test "tests/**/*.test.js" --test-reporter=spec > docs/test-result.txt`。

### 11.8 運用

- バックアップ: `POST /admin/backup` → `VACUUM INTO 'data/backup-YYYYMMDD-HHmmss.db'`（稼働中でも整合したコピー）。DB のコピー・持ち運びは停止後、またはこの機能を使う。
- README トラブルシュート固定項目: Node のバージョン不足 / ポート競合 / `start.cmd` の SmartScreen 警告 / DB を初期化したい（`reset.cmd`）/ ログインロック（再起動で解除）/ CSV を Shift_JIS で欲しい（Excel で別名保存）。

## 12. 成果物

1. ソースコード一式（2 章の構成）
2. `README.md`: 起動手順、他 PC への導入手順、フォルダ構成、デモアカウント、**デモウォークスルー（10.4 と同一）**、デモの初期化（`reset.cmd`）、テストの実行方法、実運用時の設定（`demoMode=false`、`host`、パスワード変更）、トラブルシュート（11.8 の固定項目）
3. `docs/設計書.html`: 概要・要件対応表（0.1）・**設計判断と理由**（依存ゼロ / 同期 SQLite と tx() / 純関数エンジン / route_snapshot と候補者スナップショット / 明細別内税 FLOOR と再計算禁止 / 仕訳の取消と反対仕訳の二本立て。各項目に採用案と不採用案を 2〜3 行）・アーキテクチャ図・ER 図・状態遷移図・承認エンジン仕様・仕訳エンジン仕様・API・画面・セキュリティ・**テスト観点表**（11.7）・**テスト結果**（`docs/test-result.txt` を参照）・**既知の制約と拡張案**（14 章）
4. `docs/解説書.html`: 利用者向け操作解説（申請者/承認者/経理/管理者 の役割別。各ロール 3〜5 枚の画面キャプチャ）、デモウォークスルー、承認ルートの設計例（OR は複数ルート + priority、ESCALATE、ALL、DEPT_MANAGER_OF、委任）、仕訳テンプレートの設計例（税抜 / 税込 / 明細別 / 支払。実効グループキーによる自動分割の説明）、制約事項（法人カードの消込は会計ソフト側、仮払金の差額精算は範囲外、Shift_JIS 非対応、交際費の飲食費基準はマスタ運用で対応）、カスタマイズ方法（コードの読み方。`resolveCandidates` / `validateRoute` / `validateTemplate` の関数境界）、用語集（15 章）
5. `tests/`（unit + e2e）と `docs/test-result.txt`
6. `.docx` 版は HTML を正として最終工程で任意生成（提出先が docx 指定でない限り省略可）

## 13. 決定事項（v0 の未決事項と批評間の相違の裁定）

| # | 事項 | 決定 | 理由 |
|---|---|---|---|
| 1 | 交際費の飲食費基準・領収書添付 | **範囲外**。飲食費の交際費除外基準（2024-04-01 以後 1 人あたり 10,000 円以下）は経費区分マスタの運用（例: 「会議費（飲食・1人1万円以下）」を追加）で対応。領収書は明細の `payee` / `invoice_no` で紐付け、原本は社内保管 | 添付はファイル保存・MIME 検証・容量・表示の実装量が大きく、承認設計・仕訳設計というコア要件と無関係 |
| 2 | 支払時仕訳の単位 | **申請ごと**。支払要否は `settlement_type=REIMBURSE`（立替払い）の明細有無で決まり、法人カード（`EXTERNAL`）・仮払金精算（`NONE`）の申請は支払仕訳を作らず承認仕訳確定と同時に PAID | 申請単位で会社の支払が発生するのは申請者への振込だけ。法人カードの 2130 は月次引落時に会計ソフト側で消込む（申請単位に切ると引落仕訳と二重計上）。まとめ払いは 14 章 |
| 3 | 承認の代理設定（不在時の委任） | **軽量版を範囲内**。`users.delegate_user_id / delegate_from / delegate_to` を候補解決時に反映（6.3 ③）。設定は ADMIN のみ。加えて ADMIN の代理承認（6.4） | 「承認フローを自由に設計」に不在時運用は不可欠で、候補解決関数に閉じるため実装量が小さい |
| 4 | 他部門の部門長による承認 | **範囲内**。`DEPT_MANAGER_OF` をデモ `R_DEV` で実演。兼務（複数部門所属）は範囲外 | 追加コストほぼゼロ |
| 5 | `on_empty` の既定値（批評間で SKIP / ERROR が相違） | **ERROR** | 候補者不在で無言スキップされるより、ステップ名付きの提出エラーで設定不備を顕在化させる方が内部統制上安全。デモの部門長承認ステップは明示的に SKIP を指定 |
| 6 | 確定済み仕訳の訂正方式（DRAFT へ戻す / CANCELLED / 反対仕訳） | 未出力の確定は **確定取消（CANCELLED、番号保持）**、出力済は **反対仕訳** | 伝票番号の欠番を作らず、会計ソフト側の赤伝処理と対応させる |
| 7 | 採番形式（批評間で相違） | `EXP-{年度}-{5桁}` / `JE-{年度}-{5桁}`、年度は `fiscal_year_start_month` | 未使用だった設定に役割を持たせ、年度単位の連番性を担保 |
| 8 | 候補者の保持方式（JSON 列 / テーブル） | `approval_task_candidates` テーブル | inbox 検索に index が効き、ALL の「誰が・いつ・代理か」と委任を表現できる |
| 9 | Node.js 最低版 | v22.16（推奨 v24 LTS） | `DatabaseSync#isTransaction` の利用 |

## 14. 範囲外と将来拡張

| 項目 | 範囲外とする理由 | 将来拡張の設計メモ |
|---|---|---|
| 領収書・証憑の添付 | 13 章 #1 | `attachments(report_id, line_id, file_name, mime, size, sha256, blob)`。MIME はマジックナンバー検証、1 ファイル 5 MB |
| まとめ払い（複数申請の合算振込・振込データ出力） | PAID が申請単位、`journal_entries.report_id` が 1:1 の前提。合算は多対多化と支払バッチ画面が必要 | `payment_batches` / `payment_batch_items` を追加し、REIMBURSE 明細を申請横断で合算。J_PAY 相当のテンプレートを batch 単位で評価 |
| 法人カードの月次引落消込 | 引落額は締め日と明細合計がずれ、会計ソフト側の引落仕訳と二重計上になる | 会計ソフト側で 2130 を消込む運用。将来はカード明細 CSV 取込と突合画面 |
| 仮払金の交付・差額精算（返金 / 追加支給） | `ADV` は仮払金 1320 を費用額分だけ取り崩す用途のみ | `expense_reports.advance_amount` と PAYMENT 用 `amount_source=ADVANCE_BALANCE`（仮払額 − ADV 明細合計。正なら DR 1110 / CR 1320、負なら DR 1320 / CR 2110） |
| 異種承認者の同時並列（部門長と経理を同時に） | 現行は直列ステップのみ。並列は current_step の複数化と完了判定の再設計が必要 | ステップに `parallel_group` を追加し、同一グループを同時 PENDING にする |
| 兼務（複数部門所属） | 申請部門・部門長解決が一意でなくなる | `user_departments` と申請時の部門選択 |
| Shift_JIS（CP932）CSV | Node 標準にエンコーダが無い（依存ゼロ維持） | Excel で別名保存。依存を許すなら `iconv-lite` |
| 補助科目 | CSV に予約列のみ | `accounts` に `sub_accounts` を追加し行ルールに `sub_account_source` |
| HTTPS / 多要素認証 | ローカル完結が前提 | HTTPS リバースプロキシ配下で `cookieSecure=true` |
| 通知（メール・チャット） | ローカル完結・依存ゼロ | ダッシュボードの要対応・承認待ち件数で代替 |

## 15. 用語集

| 用語 | 定義 |
|---|---|
| 申請（経費申請） | `expense_reports` 1 件。画面表記は「申請」。番号は申請番号 `report_no` |
| 明細 | `expense_lines`。1 領収書 = 1 明細を基本とする |
| 承認ルート | `approval_routes`。条件とステップ列の定義 |
| ステップ / タスク | ステップは定義、タスク `approval_tasks` は提出時に実体化されたもの（round 単位） |
| 候補者 | タスクの承認権を持つユーザー（`approval_task_candidates`）。委任先を含む |
| round | 提出回数。差戻し・取下げ後の再提出で +1 |
| 承認中 / 承認待ち | 同じ PENDING 状態。申請者視点は「承認中」、承認者画面のタブ名は「承認待ち」 |
| 代理承認 | ADMIN が候補者に代わって行う操作（`on_behalf=1`） |
| 委任 | 期間を区切って自分の承認権を他者にも与える設定（`users.delegate_*`） |
| 承認仕訳 / 支払仕訳 | `event=APPROVAL`（費用計上）/ `event=PAYMENT`（未払金消込） |
| 仕訳番号 | `entry_no`。確定時に採番 |
| 確定取消 / 反対仕訳 | 未出力の確定仕訳を CANCELLED にする操作 / 出力済仕訳を反転仕訳で打ち消す操作 |
| 支払要否 | REIMBURSE（立替払い）明細が 1 件以上ある申請 = 支払仕訳が必要 |
| 実効グループキー | 行ルールの `group_by` に、科目・税区分・部門・相手先の決定に必要なキーを加えた実際の集約単位 |
| 別記 / 内税 / 対象外 | CSV の税計算区分。税抜経理の費用行 / 税込経理の費用行 / 負債・資産・仮払消費税行 |

## 16. 実装補足（v1.1: 分担実装のための確定事項）

本章は 2 章・11 章を補う。矛盾があれば本章が優先する。

### 16.1 モジュール形式

- **サーバ側も ES Modules** に統一する。`package.json` に `"type": "module"` を置き（依存は一切書かない。`scripts` に `start` / `test` / `reset` のみ）、全ファイルで `import / export` を使う。`__dirname` の代わりに `import.meta.dirname` を使う。
- `server.js` は直接実行されたときだけ起動し（`import.meta.url === pathToFileURL(process.argv[1]).href`）、それ以外では `export async function startServer(overrides = {})` を提供する。戻り値は `{ server, db, port, baseUrl, close() }`。テストは `startServer({ port: 0, dataDir: <一時ディレクトリ>, openBrowser: false, demoMode: true })` で in-process 起動する。
- 設定の優先順位: `overrides` > 環境変数（`EWF_PORT`, `EWF_HOST`, `EWF_DATA_DIR`, `EWF_OPEN_BROWSER=0/1`, `EWF_DEMO=0/1`）> `config.json` > 既定値。`dataDir` の相対パスは `server.js` の所在ディレクトリ基準（カレントディレクトリに依存しない）。
- 共有バリデータは `public/js/shared/validators.mjs` を**バレル**とし、`validate-route.mjs`（`export function validateRoute(route, masters)`）と `validate-template.mjs`（`export function validateTemplate(template, masters)`）を再エクスポートする。戻り値は `{ ok: boolean, errors: [{path, message}], warnings: [{path, message}] }`。`masters` は `GET /masters` と同じ形（サーバ側は DB から同じ形を組み立てて渡す）。ブラウザ・Node のどちらからも副作用なしで import できること（DOM / fs / sqlite を参照しない）。

### 16.2 レイヤ構成（サーバ）

```
src/api/*.js       … HTTP ハンドラ（薄い）。入力の取り出し → services 呼出 → 応答。認可の宣言もここ
src/services/*.js  … 業務ロジック。reports.js / approvals.js / journals.js / admin.js。tx() を内側で使う同期関数。
                     シード（seed-samples.js）と e2e テストはこの層を直接呼べること
src/engines/*.js   … 純関数（DB を直接触らない）。入力: プレーンオブジェクト、出力: プレーンオブジェクト
```

- `services` の関数は `(ctx, ...)` を第 1 引数に取る。`ctx = { db, tx, user, ip, now }`（`user` は実行者。シードでは対象ユーザーを差し替えて呼ぶ）。
- 監査ログは services 内で `audit(ctx, action, targetType, targetId, detail)` を呼ぶ（`util.js` が提供）。
- `seed.js` はマスタ（10.1）のみ。サンプル申請（10.2）は `seed-samples.js` が services 経由で投入し、`db.js` の初期化から `seedMasters(db)` → `seedSamples(db)` の順で呼ばれる（`demoMode=true` かつ新規 DB のとき）。

### 16.3 ファイル所有権（並列実装時の衝突回避）

| 担当 | 作成・編集してよいファイル |
|---|---|
| B0 基盤 | `package.json` `start.cmd` `reset.cmd` `config.json` `server.js` `src/db.js` `src/seed.js` `src/util.js` `src/router.js` `src/auth.js` `src/api/auth.js` `src/api/masters.js` `public/js/shared/validators.mjs`（バレル + 2 ファイルのスタブ）`tests/util.test.js` `tests/auth.test.js` `docs/dev/BACKEND_CONVENTIONS.md` |
| B1 承認 | `src/engines/approval.js` `src/services/reports.js` `src/services/approvals.js` `src/api/reports.js` `src/api/approvals.js` `src/api/dashboard.js` `public/js/shared/validate-route.mjs` `tests/approval-*.test.js` `tests/reports-*.test.js`。`POST /admin/approval-routes/test` も B1（エンジン所有者）が `src/api/approvals.js` に実装する |
| B2 仕訳 | `src/engines/journal.js` `src/services/journals.js` `src/api/journals.js` `public/js/shared/validate-template.mjs` `tests/journal-*.test.js` |
| B3 管理 | `src/refs.js` `src/services/admin.js` `src/api/admin.js` `tests/admin-*.test.js`（ルートテスト API を除く /admin 全部） |
| F0 シェル | `public/index.html` `public/styles.css` `public/js/app.js` `public/js/core/*.js` `public/js/pages/login.js` `dashboard.js` `account.js`、他ページのスタブ、`docs/dev/FRONTEND_CONVENTIONS.md` |
| F1 申請 | `public/js/pages/reports*.js` |
| F2 承認・経理 | `public/js/pages/approvals*.js` `accounting*.js` |
| F3 管理マスタ | `public/js/pages/admin.js` `admin-users.js` `admin-masters.js` `admin-audit.js` `admin-settings.js` `admin-tasks.js` 等（設計画面を除く） |
| F4 設計画面 | `public/js/pages/admin-routes.js` `admin-templates.js` `admin-design-shared.js`（両画面の共通部品。F3 の `admin-*.js` グロブに見えるが F4 所有） |
| I0 統合 | `src/seed-samples.js` `tests/e2e.test.js` `tests/seed-samples.test.js` `docs/test-result.txt` `README.md`、および不整合修正のための全ファイル |

- 他担当のファイルに変更が必要になった場合は、変更せずに `docs/dev/INTEGRATION_NOTES.md` に「ファイル / 必要な変更 / 理由」を追記する（I0 が反映する）。
- 各担当は自分の API の**実際の応答形**を `docs/dev/API_SHAPES.md` に追記する（フロント担当が参照する）。
