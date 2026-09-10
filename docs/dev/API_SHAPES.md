# API 応答形（実装担当が追記。既存内容は消さない）

各担当は自分の API の**実際の応答形**（JSON のキーと型、例）を追記する。フロント担当はここを参照する。

---

## F0 フロント基盤 — フロントが前提とする応答形（2026-09-05 追記）

F0 はサーバ API を実装しない。以下は **F0 のコード（app.js / store.js / login.js / dashboard.js / account.js）が読むキー**。
B0 / B1 が実装した実際の形と異なる場合は、この節ではなく各担当の節を正とし、F0 が読み替えを追加する（INTEGRATION_NOTES.md に記載）。
「代替キー」は store.js / login.js が defensively に受ける別名（どちらでも動く）。

**2026-09-05 追記（B0 の server.js を in-process 起動して実測。F0 側は下記の実形に対応済み）**

- `POST /auth/login` / `GET /auth/me` は **`{ "user": {…}, "session_id"? }` でラップ**されて返る。`user` には `id, login_id, name, email, department_id, department_name, roles:[], is_manager_of:[], is_manager, must_change_password, delegate_user_id, delegate_from, delegate_to, delegate_user_name` が含まれる → `store.normalizeUser` がラップを外す。`is_manager_of` は `store.managedDepartments()` が読む。
- `GET /auth/config` の実形: `{ company_name, show_demo_hint, demo_mode, demo_accounts: [{ login_id, password, label }] }`（`label` 例: 「山田（営業部・一般）」）→ `login.js` は `label` を優先表示。`demo_accounts` は常に配列で付き、`show_demo_hint=1 かつ demoMode` 以外は空配列（v1.3 で SPEC 8 章に揃えた）。
- `GET /masters` の実形: 下記のとおり（`departments[]` に `manager_user_id, manager_name, parent_id`、`users[]` は `{ id, login_id, name, department_id }`、いずれも有効行のみで `is_active` 列は無い）。
- 422 の `details` は **`[{ "field": "current_password", "message": "…" }]`（キー名 `field`）**。`createForm.setErrors` / `ApiError.fieldErrors` は `path` と `field` の両方を受ける。`WRONG_PASSWORD` にも `details` が付く。
- エラー応答の `details` は無いときも `[]`（null ではない）。

### GET /api/auth/me（ログイン中）/ POST /api/auth/login の応答

```jsonc
// 200。login は { "user": {…} } でラップされていてもよい（両方受ける）
{
  "id": 5,
  "login_id": "yamada",
  "name": "山田 太郎",
  "email": "yamada@example.com",           // null 可
  "department_id": 2,                       // null 可
  "department_name": "営業部",              // 任意。無ければ masters.departments から引く
  "roles": ["ACCOUNTING"],                  // コード配列。[{ "code": "ACCOUNTING", "name": "経理" }] でも可
  "must_change_password": 0,                // 0/1（true/false でも可）
  "delegate_user_id": 9,                    // null 可
  "delegate_user_name": "鈴木 次郎",         // 任意。無ければ masters.users から引く
  "delegate_from": "2026-09-01",            // null 可
  "delegate_to": "2026-09-30",              // null 可
  "manager_of": [{ "id": 2, "name": "営業部" }]   // 任意（部門長である部門）。無ければ masters.departments.manager_user_id から導出
}
```

- 401 → フロントは未ログイン扱い（#/login へ）。
- ログイン失敗 401: `{ "error": { "code": "UNAUTHORIZED", "message": "ログインIDまたはパスワードが違います" } }` → message をそのまま表示。
- ロック 429: `{ "error": { "code": "LOCKED", "message": "…", "details": { "retry_after_sec": 300 } } }` + `Retry-After: 300` ヘッダ。フロントは `Retry-After` ヘッダ → `error.details.retry_after_sec` → `error.retry_after_sec` の順で秒数を取り、秒読み表示する。

### GET /api/auth/config（公開・ログイン不要。SPEC 8 章に無い追加 API。INTEGRATION_NOTES 参照）

```jsonc
{
  "company_name": "サンプル株式会社",
  "show_demo_hint": 1,                      // app_settings.show_demo_hint。0（または demoMode=false）のとき demo_accounts は空配列（キーは常にある）
  "demo_accounts": [                        // 代替キー: accounts
    { "login_id": "yamada", "password": "pass1234", "name": "山田 太郎", "department_name": "営業部", "roles": [] },
    { "login_id": "admin",  "password": "admin1234", "name": "管理者",  "department_name": "管理部", "roles": ["ADMIN"] }
  ]
}
```

- `X-Requested-With: fetch` は付けて呼ぶ（他の /api と同じ）。取得に失敗してもログイン画面は動く（ヒント非表示になるだけ）。

### GET /api/masters

```jsonc
{
  "categories":      [{ "id": 1, "code": "TRAVEL", "name": "旅費交通費", "account_code": "6110", "default_tax_code": "T10", "is_active": 1, "sort_order": 1 }],   // 代替キー: expense_categories
  "payment_methods": [{ "id": 1, "code": "CASH", "name": "立替払い", "credit_account_code": "2110", "settlement_type": "REIMBURSE", "is_active": 1, "sort_order": 1 }],
  "tax_codes":       [{ "code": "T10", "name": "課税仕入10%", "rate": 10, "deductible_rate": 100, "tax_account_code": "1310", "valid_from": null, "valid_to": null, "is_active": 1, "sort_order": 1 }],
  "departments":     [{ "id": 2, "code": "SALES", "name": "営業部", "parent_id": 1, "manager_user_id": 4, "sort_order": 2, "is_active": 1 }],   // manager_user_id / parent_id を含めること
  "users":           [{ "id": 5, "login_id": "yamada", "name": "山田 太郎", "department_id": 2, "is_active": 1 }],                             // 最小項目
  "accounts":        [{ "code": "6110", "name": "旅費交通費", "kind": "EXPENSE", "is_active": 1, "sort_order": 10 }],
  "roles":           [{ "code": "ADMIN", "name": "管理者", "is_system": 1 }],
  "settings":        { "company_name": "サンプル株式会社", "tax_rounding": "FLOOR", "fiscal_year_start_month": 4, "small_amount_special": 0, "show_demo_hint": 1 }
}
```

- 配列のキーが欠けていても store.js は空配列として扱う（落ちない）。`is_active` が無い項目は有効とみなす。

### GET /api/dashboard（B1 実装。両者固定）

```jsonc
{
  "action_required": { "RETURNED": 1, "WITHDRAWN": 0, "DRAFT": 1 },
  "my_reports": {
    "by_status": { "DRAFT": 1, "PENDING": 2, "RETURNED": 1, "WITHDRAWN": 0, "REJECTED": 0, "CANCELLED": 0, "APPROVED": 0, "JOURNALIZED": 0, "PAID": 0 },
    "recent": [ { "id": 3, "report_no": "EXP-2026-00003", "title": "打合せ会議費", "total_amount": 8640, "status": "RETURNED", "updated_at": "2026-09-03T15:20:00+09:00", "current_step_name": "部門長承認" } ]   // 最新 5 件。report_no は DRAFT なら null、current_step_name は PENDING 以外 null
  },
  "approvals": { "pending": 2 },
  "accounting": null                        // ACCOUNTING ロールのときのみ { "awaiting_journal": 2, "awaiting_payment": 1, "draft_journals": 1 }
}
```

### PUT /api/auth/password

- 送信 `{ "current_password": "…", "new_password": "…" }`。成功 200（ボディは任意。`{ "ok": true }` 等）。
- 422 `WRONG_PASSWORD`（details 無し）→ 「現在のパスワード」欄にエラー表示。422 `VALIDATION` の `details: [{ "path": "new_password", "message": "…" }]` → 該当欄に表示。

### 共通: エラー形と 422 details

```jsonc
{ "error": { "code": "VALIDATION", "message": "入力内容に誤りがあります", "details": [ { "path": "title", "message": "件名は必須です" }, { "path": "lines[1].amount", "message": "1 以上を入力してください" } ] } }
```

- フロントは `details[].path`（代替キー `field` / `name`）で項目に紐付ける。`lines[1].amount` / `lines.1.amount` / `lines/1/amount` はいずれも `lines.1.amount` に正規化して扱う。
- `details` が配列でなく `{ "retry_after_sec": 300 }` のようなオブジェクトでも落ちない。

---

## B1 承認 — reports / approvals / dashboard / admin ルートテスト の実応答形（2026-09-05 追記。in-process 起動で実測）

共通:
- 日時は `+09:00` の ISO 文字列、日付は `YYYY-MM-DD`、真偽は 0/1、金額は整数。一覧は `{ items, total, limit, offset }`（`limit` / `offset` は追加情報）。
- 422 の `details` は **`[{ field, message }]`**（B0 の `util.validationError` に合わせて `field`。F0 の `setErrors` は `field` も受ける）。明細は `lines[0].amount` 形式（0 始まり）。
- 409 の `details` はオブジェクト: `STALE_VERSION` → `{ current_version }`、`STATE_CHANGED` → `{ status, last_action, last_actor_name, last_at }`（message にも「現在: 差戻し、最終操作: 高橋 誠 差戻し …」を含む）。
- 状態を変える操作（submit / withdraw / cancel / approve / reject / return と PUT 更新）はすべて `version` を +1 し、**更新後の申請詳細（GET /reports/:id と同形）を返す**。

### POST /api/reports（201）/ PUT /api/reports/:id（200）— 入力

```jsonc
{ "title": "展示会出張", "purpose": "東京ビッグサイト", "version": 1,   // version は PUT のみ必須
  "lines": [ { "expense_date": "2026-09-01", "category_id": 1, "payment_method_id": 1, "tax_code": "T10",
               "department_id": 2,                    // 省略時 = 申請者部門（負担部門）
               "amount": 10000, "tax_amount": null,   // null/省略 = 自動計算（app_settings.tax_rounding）。指定時は 0〜amount、rate=0 の税区分は 0 のみ
               "has_qualified_invoice": 1, "payee": "JR東日本", "description": "往復", "invoice_no": null } ] }   // invoice_no は空 or T+13桁
```
- `total_amount / total_tax / status / applicant_id / report_no / route_id` を送っても無視する。`lines: []` の下書きは作成できる（提出時に 422 `lines`）。
- エラー: 422 `VALIDATION`（title / purpose / lines[i].* を**まとめて**返す）、422 `TAX_CODE_OUT_OF_PERIOD`（期間外だけのとき。`details[i].code` にも入る）、403 `FORBIDDEN`（他人）、409 `STATE_CHANGED`（DRAFT / RETURNED / WITHDRAWN 以外の PUT）、409 `STALE_VERSION`。

### GET /api/reports/:id — 申請詳細（POST / PUT / submit / withdraw / cancel / approve 系の応答も同形）

```jsonc
{
  "id": 1, "report_no": "EXP-2026-00001",              // DRAFT は null
  "applicant_id": 5, "applicant_name": "山田 花子", "applicant_login_id": "yamada",
  "department_id": 2, "department_name": "営業部", "department_code": "SALES",
  "title": "展示会出張", "purpose": "東京ビッグサイト", "total_amount": 15000, "total_tax": 1363,
  "status": "RETURNED",
  "route_id": 4, "route_code": "R_STD", "route_name": "標準",
  "current_step": 2, "current_step_name": "経理確認",     // PENDING 以外でも止まった位置を保持（APPROVED は null）
  "round": 1,
  "submitted_at": "2026-09-05T15:51:49+09:00", "decided_at": null, "journalized_at": null, "paid_at": null,
  "created_at": "…", "updated_at": "…", "version": 4,
  "requires_payment": 1, "reimburse_amount": 15000, "line_count": 2,
  "can": { "edit": 1, "delete": 0, "submit": 1, "withdraw": 0, "cancel": 1, "copy": 1 },   // 閲覧者（ctx.user）視点。copy は本人のみ 1
  "lines": [ {
    "id": 1, "report_id": 1, "seq": 1, "expense_date": "2026-09-01",
    "category_id": 1, "category_code": "TRAVEL", "category_name": "旅費交通費", "category_is_active": 1,
    "payment_method_id": 1, "payment_method_code": "CASH", "payment_method_name": "立替払い", "settlement_type": "REIMBURSE", "payment_method_is_active": 1,
    "tax_code": "T10", "tax_code_name": "課税仕入10%", "tax_rate": 10, "deductible_rate": 100, "tax_code_is_active": 1,
    "department_id": 2, "department_name": "営業部", "department_code": "SALES",
    "amount": 10000, "tax_amount": 909, "net_amount": 9091, "auto_tax_amount": 909, "tax_amount_is_manual": 0,
    "has_qualified_invoice": 1, "payee": "JR東日本", "description": "往復", "invoice_no": null } ],
  "tasks": [ {                                              // 全 round。round, seq 昇順
    "id": 1, "report_id": 1, "round": 1, "seq": 1, "step_name": "部門長承認", "approver_type": "DEPT_MANAGER", "approver_ref": null, "mode": "ANY",
    "status": "APPROVED",                                   // PENDING / APPROVED / REJECTED / RETURNED / SKIPPED / CANCELLED
    "skip_reason": null,                                    // AMOUNT_BELOW / SELF / NO_CANDIDATE / SAME_APPROVER
    "acted_by": 4, "acted_by_name": "佐藤 一郎", "acted_at": "…", "comment": "確認しました",
    "on_behalf": 0, "on_behalf_of_user_id": null, "on_behalf_of_name": null,   // 代理・委任のとき 1 / 被代理者（ui.actorLabel → 「管理者（代理: 佐藤 一郎）」）
    "is_current": 0,
    "candidates": [ { "user_id": 4, "name": "佐藤 一郎", "login_id": "sato", "is_active": 1, "is_delegate": 0,
                      "delegate_user_id": null,             // v1.3: 提出時点でこの候補者の承認権を引き継ぐ委任先（本来の候補者の行のみ。委任先行は null）
                      "acted_at": "…", "acted_by": 4, "acted_by_name": "佐藤 一郎", "action": "APPROVE" } ] } ],
  "history": [ { "id": 2, "report_id": 1, "round": 1, "seq": 1, "action": "APPROVE", "actor_id": 4, "actor_name": "佐藤 一郎",
                 "on_behalf": 0, "on_behalf_of_user_id": null, "on_behalf_of_name": null, "comment": "確認しました",
                 "detail_json": "{…}", "detail": { "task_id": 1, "mode": "ANY", "task_completed": 1, "acted_count": 1, "is_delegate": 0,
                                                   "credited_principal_ids": [], "acted_as_principal": 1 },   // v1.3: 委任で埋めた委任元の全員 / 本人としても行動したか
                 "created_at": "…" } ],               // id 昇順（時系列）。SUBMIT / RESUBMIT / SKIP / AUTO_APPROVE / APPROVE / REJECT / RETURN / WITHDRAW / CANCEL / COPY_FROM …
  "journals": [ { "id": 3, "entry_no": null, "event": "APPROVAL", "status": "DRAFT", "entry_date": "…", "description": "…", "total_debit": 15000, "total_credit": 15000,
                  "reversal_of_id": null, "reversed_by_id": null, "created_at": "…", "confirmed_at": null, "exported_at": null, "cancelled_at": null, "version": 1 } ],
  "route_snapshot": { "id": 4, "code": "R_STD", "name": "標準", "priority": 20, "is_default": 1, "condition": {}, "steps": [ { "seq": 1, "name": "部門長承認", "approver_type": "DEPT_MANAGER", "approver_ref": null, "mode": "ANY", "min_amount": null, "self_action": "ESCALATE", "on_empty": "SKIP", "skip_if_same_approver": 0 } ], "snapshot_at": "…" },   // 未提出は null
  "latest_return": { "id": 3, "round": 1, "seq": 2, "comment": "領収書の日付を確認してください", "created_at": "…", "on_behalf": 0,
                     "actor_name": "高橋 誠", "on_behalf_of_name": null, "step_name": "経理確認" }   // 差戻しバナー用。RETURN 履歴が無ければ null
}
```
- 閲覧権限（8.1）: 本人 / いずれかの round で候補になった人 / 履歴の actor（代理の被代理者含む）/ ACCOUNTING / ADMIN。他は 403 `FORBIDDEN`（監査 `ACCESS_DENIED`）。
- `history[].detail`: SUBMIT `{route_code, total_amount}`、RESUBMIT `{…, previous_status, previous_route_snapshot}`、SKIP `{skip_reason, step_name}`、COPY_FROM `{source_report_id, source_report_no, source_status}`、CANCEL `{previous_status}`。

### GET /api/reports?scope=mine|all&status=&q=&applicant_id=&limit=&offset=

```jsonc
{ "items": [ { "id": 1, "report_no": "EXP-2026-00001", "applicant_id": 5, "applicant_name": "山田 花子", "department_id": 2, "department_name": "営業部",
               "title": "展示会出張", "total_amount": 15000, "total_tax": 1363, "status": "PENDING", "round": 1,
               "current_step": 1, "current_step_name": "部門長承認", "submitted_at": "…", "decided_at": null, "created_at": "…", "updated_at": "…",
               "version": 2, "line_count": 2, "requires_payment": 1 } ],
  "total": 7, "limit": 50, "offset": 0 }
```
- `status` はカンマ区切り複数可（`APPROVED,PENDING`）。不明な状態は 422。`q` は report_no / title / purpose / 申請者名の部分一致。並びは `updated_at` 降順。`scope=all` は ACCOUNTING / ADMIN のみ（他は 403）。ACCOUNTING（ADMIN でない）の `scope=all` は**他人の DRAFT を含まない**（自分の DRAFT は含む）。`GET /reports/:id` も同様に ACCOUNTING は他人の DRAFT を 403（v1.3。SPEC 3 章 / 8.1）。`applicant_id` は scope=all のときのみ有効。

### POST /api/reports/:id/submit | withdraw | cancel — `{ "version": 2, "comment": "任意" }` → 申請詳細
- `comment` は 1,000 文字以内の文字列（超過・文字列以外は 422 `comment`。`""` / null / 省略は null。v1.3）。
- submit: 422 `NO_DEPARTMENT` / `NO_ROUTE` / `NO_APPROVER`（message にステップ名。`details[0].step_name` あり）/ `VALIDATION`（明細 0 件 = `lines`、無効化マスタ = `lines[i].*`）、409 `STATE_CHANGED`（DRAFT / RETURNED / WITHDRAWN 以外）、409 `STALE_VERSION`。再提出は round+1・常にステップ 1 から。`report_no` は初回のみ採番。
- withdraw: PENDING 以外は 409。cancel: RETURNED / WITHDRAWN 以外は 409。

### DELETE /api/reports/:id → `{ "ok": true, "id": 3 }`（DRAFT 以外は 409 `STATE_CHANGED`）

### POST /api/reports/:id/copy（201）→ 申請詳細 + `{ "warnings": [{ "path": "lines[0].category_id", "message": "経費区分「…」は無効化されています。提出前に変更してください" }], "source_report_id": 1, "source_report_no": "EXP-2026-00001" }`
- 本人のみ（全状態）。元が REJECTED なら `purpose` 末尾に「（再申請元: EXP-…）」。

### POST /api/reports/:id/preview-route（本人）→ 例外を投げず 200 で返す

```jsonc
{ "matched_route": { "id": 4, "code": "R_STD", "name": "標準", "priority": 20, "is_default": 1 },   // 無ければ null
  "by_default": false,                       // 条件一致ルートが無く既定ルートにフォールバックしたとき true（R_STD は条件なしで通常一致するので false）
  "steps": [ { "seq": 1, "step_name": "部門長承認", "approver_type": "DEPT_MANAGER", "approver_ref": null, "mode": "ANY",
               "status": "PENDING",           // PENDING / SKIPPED / ERROR（候補 0 人 + on_empty=ERROR）
               "skip_reason": null,
               "candidates": [ { "user_id": 4, "name": "佐藤 一郎", "login_id": "sato", "is_active": 1, "is_delegate": 0 } ] } ],
  "warnings": [ { "message": "…" } ],
  "errors":   [ { "code": "NO_DEPARTMENT | NO_ROUTE | NO_APPROVER", "message": "…", "step_name": "経理確認", "seq": 2 } ],   // 空なら提出可能
  "subject":  { "total_amount": 15000, "department_id": 2, "department_ancestor_ids": [1], "category_ids": [1, 4], "payment_method_ids": [1], "applicant_id": 5, "applicant_role_codes": [] } }
```

### GET /api/approvals/inbox → `{ items, total }`（6.4 の SQL。submitted_at 昇順）

```jsonc
{ "task_id": 1, "report_id": 1, "report_no": "EXP-2026-00001", "title": "展示会出張", "total_amount": 15000, "submitted_at": "…",
  "round": 1, "is_resubmit": 0, "applicant_id": 5, "applicant_name": "山田 花子", "department_id": 2, "department_name": "営業部",
  "seq": 1, "total_steps": 2, "step_name": "部門長承認", "mode": "ANY", "approver_type": "DEPT_MANAGER",
  "is_delegate": 0,                 // 自分が委任先として候補なら 1
  "candidate_count": 1,             // 有効かつ委任先でない候補者数（ALL の分母）
  "acted_count": 0,                 // うち行動済み（ALL の分子）
  "total_candidates": 1,            // 委任先を含む候補行数
  "days_elapsed": 0 }
```

### GET /api/approvals/history?limit=&offset= → `{ items, total, limit, offset }`（自分が actor の APPROVE / REJECT / RETURN。代理で処理したものも含む。新しい順）

```jsonc
{ "history_id": 2, "report_id": 1, "round": 1, "seq": 1, "action": "APPROVE", "comment": "確認しました", "acted_at": "…",
  "on_behalf": 0, "on_behalf_of_user_id": null, "on_behalf_of_name": null,
  "task_id": 1, "step_name": "部門長承認", "mode": "ANY", "task_status": "APPROVED",
  "report_no": "EXP-2026-00001", "title": "展示会出張", "total_amount": 15000, "report_status": "PENDING",
  "applicant_id": 5, "applicant_name": "山田 花子", "department_name": "営業部" }
```

### POST /api/approvals/:taskId/approve | reject | return — `{ "comment": "…", "on_behalf_of_user_id": 4 }` → 申請詳細
- reject / return は comment 必須（422 `comment`）。comment は 1,000 文字以内。候補者本人（委任先含む）はそのまま操作。ADMIN 自身が候補で `on_behalf_of_user_id` 未指定（または自分自身）なら本人として処理（on_behalf=0）。
- 候補外の ADMIN、または候補者でもある ADMIN が**他の候補者**を `on_behalf_of_user_id` に指定した場合（v1.3。本人が行動済みでも可 = 残りの候補者が全員無効化されたときの救済）は代理: `on_behalf_of_user_id`（当該タスクの候補者。違えば 422）+ `comment` 必須 → `approval_tasks.acted_by = ADMIN`、履歴 `actor_id=ADMIN, on_behalf=1, on_behalf_of_user_id`。申請者本人を被代理者にする / ADMIN 自身の申請への代理は 403 `SELF_APPROVAL_FORBIDDEN`。
- 候補外の一般ユーザーは 403 `FORBIDDEN`。状態が進んでいた / 二重操作は 409 `STATE_CHANGED`（本人の二重操作は「既にこのタスクを処理済みです」、委任元が先に処理済みの委任先は「委任元が既に処理済みです」）。
- 委任（v1.3 = 提出時スナップショット `candidates[].delegate_user_id` のみを見る。`users.delegate_user_id` の後発変更は影響しない）: 実行者を `delegate_user_id` に持つ委任元（未行動）の候補行にも `acted_at / acted_by=委任先` を記録し、履歴は `on_behalf=1, on_behalf_of_user_id=委任元（複数なら先頭）`、`detail.credited_principal_ids` に埋めた委任元の全員。実行者が本人としての候補を兼ねる場合も同じ（`detail.acted_as_principal=1`）。委任元が自分で処理済みなら委任先の行は inbox に出ず、操作は 409。
- ALL: 完了条件（有効かつ委任先でない候補全員が行動済み）を満たすまでタスクは PENDING のまま（version は進む）。完了時 `acted_by` = 最後の承認者。
- 次ステップへ進むとき、ルートスナップショットの `skip_if_same_approver=1` を再評価し、候補者（委任先を除く）全員が同 round で承認済みなら `SKIPPED / SAME_APPROVER` + 履歴 `SKIP` で飛ばす。最後まで進めば申請 `APPROVED`（`decided_at`）。

### GET /api/admin/approval-tasks?status=PENDING&all=0&limit=&offset=（ADMIN）→ `{ items, total, limit, offset }`

```jsonc
{ "task_id": 1, "report_id": 1, "round": 1, "seq": 1, "step_name": "部門長承認", "approver_type": "DEPT_MANAGER", "approver_ref": null, "mode": "ANY",
  "status": "PENDING", "skip_reason": null, "acted_by": null, "acted_by_name": null, "acted_at": null, "comment": null,
  "report_no": "EXP-2026-00001", "title": "展示会出張", "total_amount": 15000, "report_status": "PENDING", "submitted_at": "…", "report_round": 1, "current_step": 1,
  "applicant_id": 5, "applicant_name": "山田 花子", "department_name": "営業部", "total_steps": 2,
  "is_current": 1, "is_resubmit": 0, "days_elapsed": 0,
  "candidates": [ { "user_id": 4, "name": "佐藤 一郎", "login_id": "sato", "is_active": 1, "is_delegate": 0, "acted_at": null, "acted_by": null, "acted_by_name": null, "action": null } ],
  "candidate_count": 1, "acted_count": 0, "remaining_active_candidates": 1, "has_inactive_candidate": 0,
  "warnings": [ { "code": "INACTIVE_CANDIDATE | NO_ACTIVE_CANDIDATE", "message": "…" } ] }
```
- 既定は「申請が PENDING かつ現 round の現在ステップ」のタスクのみ（= 代理承認できるもの）。`all=1` で将来ステップも含む。`status` はカンマ区切り可。

### POST /api/admin/approval-routes/test（ADMIN）

入力: `{ "applicant_id": 7, "amount": 150000, "category_ids": [3], "payment_method_ids": [1], "department_id": 3, "submit_date": "2026-09-05", "route": { "id": 1, "code": "R_NEW", "name": "新ルート", "priority": 30, "is_default": 0, "condition_json": {}, "steps_json": [] } }`
- `route` 省略 = 保存済みルート群で 6.2 の選択を行う。`route` 指定 = その未保存定義を評価（`id` があれば同 id の保存済みルートは shadowed_by から除外、`priority` 省略時は保存済みの値）。定義エラーは 422 `VALIDATION`（`details[].field` は `route.steps_json[0].approver_ref` 形式）。
- `department_id` 省略時は申請者の所属部門。`category_ids / payment_method_ids` は条件判定にのみ使う。

```jsonc
{ "matched_route": { "id": null, "code": "R_NEW", "name": "新ルート", "priority": 30, "is_default": 0 },   // 条件不一致の未保存定義は null（steps は評価して返す）
  "matched": true, "by_default": false,
  "shadowed_by": [ { "id": 1, "code": "R_HIGH", "name": "高額申請", "priority": 10, "is_default": 0 } ],   // より先に走査され一致する既存有効ルート
  "steps": [ { "seq": 1, "step_name": "監査確認", "approver_type": "ROLE", "approver_ref": "EXECUTIVE", "mode": "ANY", "status": "PENDING", "skip_reason": null,
               "candidates": [ { "user_id": 2, "name": "社長 太郎", "login_id": "shacho", "is_active": 1, "is_delegate": 0 } ] } ],
  "warnings": [ { "code": "SHADOWED | CONDITION_NOT_MATCHED | BY_DEFAULT | NO_APPROVER | ALL_SKIPPED | ROUTE_DEFINITION", "message": "…" } ],   // NO_APPROVER は seq、ROUTE_DEFINITION は path 付き
  "errors":   [ { "code": "NO_DEPARTMENT | NO_ROUTE | NO_APPROVER", "message": "…" } ],   // NO_APPROVER は step_name / seq 付き
  "subject":  { "total_amount": 150000, "department_id": 3, "department_ancestor_ids": [1], "category_ids": [], "payment_method_ids": [], "applicant_id": 7, "applicant_role_codes": [], "applicant_name": "伊藤 美咲", "submit_date": "2026-09-05" } }
```

### GET /api/dashboard（F0 節の形のとおり。実測）

```jsonc
{ "action_required": { "RETURNED": 0, "WITHDRAWN": 0, "DRAFT": 0 },
  "my_reports": { "by_status": { "DRAFT": 0, "PENDING": 0, "RETURNED": 0, "WITHDRAWN": 0, "REJECTED": 0, "CANCELLED": 0, "APPROVED": 0, "JOURNALIZED": 0, "PAID": 0 },
                  "recent": [ { "id": 1, "report_no": "EXP-2026-00001", "title": "展示会出張", "total_amount": 15000, "status": "PENDING", "updated_at": "…", "current_step_name": "部門長承認" } ] },
  "approvals": { "pending": 1 },
  "accounting": { "awaiting_journal": 0, "awaiting_payment": 0, "draft_journals": 0 } }   // ACCOUNTING 以外は null
```

### services を直接呼ぶとき（seed-samples / e2e 用）

- `ctx = { db, tx: db.tx, user: loadUser(db, userId), ip: 'seed', now: nowIso(date) }`（`loadUser` は `src/auth.js`。`user.roles` を ADMIN 判定に使うため必須）。
- `reports.create(ctx, body)` → `reports.submit(ctx, id, { version })` → `approvals.act(ctx(承認者), taskId, 'APPROVE' | 'REJECT' | 'RETURN', { comment, on_behalf_of_user_id })`。`ctx.now` を過去日時にすれば `submitted_at` / `acted_at` を相対設定できる（委任期間の判定日も `ctx.now` の日付）。
- 現在タスク id は戻り値の詳細 `tasks.find(t => t.round === round && t.seq === current_step).id`。

改訂履歴: 2026-09-05 B1 節を追加（実測値）。


---

## B2 仕訳 — journals 系 API の実際の応答形（2026-09-05 追記。in-process 起動して実測した値）

実装: `src/api/journals.js` → `src/services/journals.js` → `src/engines/journal.js`（純関数）。権限は `preview` のみ `ACCOUNTING / ADMIN`、他はすべて `ACCOUNTING`。
422 の `details` は `[{ path, field, message }]`（`path` と `field` は同じ値）。`JOURNAL_UNBALANCED` 等のヒント系はオブジェクト。

### GET /api/journals/pending-reports?kind=journal|payment&limit=&offset=

仕訳待ち（`APPROVED` → `event:"APPROVAL"`）と支払待ち（`JOURNALIZED` かつ `requires_payment=1` → `event:"PAYMENT"`）。`kind` 省略時は両方。`draft_entry_id` が非 null なら「下書きあり（#id）」。

```jsonc
{
  "items": [
    {
      "id": 1, "report_no": "EXP-2026-00002", "title": "展示会出張", "status": "APPROVED",
      "total_amount": 15000, "total_tax": 1363, "round": 1, "version": 3,
      "applicant_id": 5, "applicant_name": "山田 花子",
      "department_id": 2, "department_code": "SALES", "department_name": "営業部",
      "submitted_at": "2026-09-01T09:00:00+09:00", "decided_at": "2026-09-03T11:00:00+09:00", "journalized_at": null,
      "reimburse_amount": 15000,          // REIMBURSE 明細の GROSS 合計
      "requires_payment": 1,              // 0/1
      "draft_entry_id": null,             // 下書き仕訳の id（無ければ null）
      "event": "APPROVAL",                // 生成すべき仕訳の event（APPROVED→APPROVAL / JOURNALIZED→PAYMENT）
      "kind": "journal",                  // "journal" | "payment"（タブ振り分け用）
      "days_elapsed": 2                   // 承認日（支払待ちは仕訳日）からの経過日数
    }
  ],
  "total": 1
}
```

### POST /api/journals/preview（ACCOUNTING / ADMIN）

送信: `{ "report_id": 1, "template_id": 1, "entry_date"?: "YYYY-MM-DD" }` または未保存定義 `{ "report_id": 1, "template": { "event", "tax_mode", "entry_date_source", "description_template", "lines_json": [...] }, "entry_date"? }`。
申請の状態は問わない（任意の申請でプレビュー可）。`entry_date` は `entry_date_source=TODAY`（PAYMENT は常に TODAY）のときだけ採用され、それ以外は無視する。保存しない。

```jsonc
// 200
{
  "ok": true,
  "report": { "id": 1, "report_no": "EXP-2026-00002", "title": "展示会出張", "status": "APPROVED", "status_label": "承認済",
              "applicant_id": 5, "applicant_name": "山田 花子", "department_id": 2, "department_code": "SALES", "department_name": "営業部",
              "total_amount": 15000, "total_tax": 1363, "round": 1, "submitted_at": "…", "decided_at": "…", "journalized_at": null, "paid_at": null,
              "version": 3, "requires_payment": 1, "reimburse_amount": 15000 },
  "template": { "id": 1, "code": "J_STD", "name": "標準（税抜経理）", "event": "APPROVAL", "tax_mode": "EXCLUSIVE", "entry_date_source": "APPROVED_AT" },
              // 未保存 template のときは id:null, name:"(未保存)"（code/name を送れば反映）
  "entry": { "event": "APPROVAL", "entry_date": "2026-09-03", "entry_date_source": "APPROVED_AT",
             "description": "経費精算 EXP-2026-00002 山田 花子", "total_debit": 15000, "total_credit": 15000 },
  "lines": [
    { "seq": 1, "rule_seq": 1, "side": "DR", "account_code": "6110", "account_name": "旅費交通費",
      "department_id": 2, "department_code": "SALES", "department_name": "営業部",
      "partner_user_id": null, "partner_name": null,
      "tax_code": "T10", "tax_rate": 10, "tax_amount": 0, "tax_calc_kind": "SEPARATE",   // SEPARATE=別記 / INCLUDED=内税 / NA=対象外
      "amount": 9091, "description": "旅費交通費", "source_line_ids": [1], "source_line_seqs": [1] },
    { "seq": 2, "rule_seq": 1, "side": "DR", "account_code": "6140", "account_name": "会議費", "amount": 4546, "tax_code": "T10", "tax_calc_kind": "SEPARATE", "…": "…" },
    { "seq": 3, "rule_seq": 2, "side": "DR", "account_code": "1310", "account_name": "仮払消費税", "amount": 1363, "tax_code": "T10", "tax_calc_kind": "NA", "description": "仮払消費税 課税仕入10%", "source_line_ids": [1, 2], "…": "…" },
    { "seq": 4, "rule_seq": 3, "side": "CR", "account_code": "2110", "account_name": "未払金", "amount": 15000,
      "partner_user_id": 5, "partner_name": "山田 花子", "tax_code": null, "tax_rate": null, "tax_amount": 0, "tax_calc_kind": "NA", "description": "立替払い", "…": "…" }
  ],
  "totals": { "debit": 15000, "credit": 15000, "difference": 0 },
  "warnings": []                        // 未保存 template のとき validateTemplate の warnings [{path, message}]
}
```

エラー（preview / generate 共通。すべて 422）:

```jsonc
// 貸借不一致。details に生成行（lines）と内訳・ヒントを含むので、画面はそのまま表示できる
{ "error": { "code": "JOURNAL_UNBALANCED", "message": "借方合計 13,637 と貸方合計 15,000 が一致しません（差額 1,363、貸方が大きい）",
  "details": {
    "difference": -1363, "total_debit": 13637, "total_credit": 15000,
    "uncovered_lines": { "DR": [], "CR": [] },                    // 各側で採用行ルールが 0 件だった明細 seq
    "breakdown": [ { "account_code": "6110", "account_name": "旅費交通費", "tax_code": "T10", "debit": 9091, "credit": 0, "difference": 9091 },
                   { "account_code": "2110", "account_name": "未払金", "tax_code": null, "debit": 0, "credit": 15000, "difference": -15000 } ],
    "hints": [ "全明細が両側で採用されています。amount_source の組合せ（GROSS = NET + TAX）が DR と CR で揃っているか確認してください" ],
    "entry": { "event": "APPROVAL", "entry_date": "2026-09-03", "entry_date_source": "APPROVED_AT", "description": "EXP-2026-00002", "total_debit": 13637, "total_credit": 15000 },
    "lines": [ /* preview.lines と同じ形 */ ] } } }
// 対象明細なし
{ "error": { "code": "NO_TARGET_LINES", "message": "対象となる明細がありません（テンプレートの filter を確認してください）", "details": { "line_count": 1, "entry": {…}, "lines": [] } } }
// 仮払消費税科目が未設定の税区分に税額がある
{ "error": { "code": "TAX_ACCOUNT_MISSING", "message": "税区分 TBAD に仮払消費税科目が設定されていません（行ルール 2）", "details": { "rule_seq": 2, "tax_code": "TBAD", "line_seqs": [1] } } }
// 未保存 template の定義不正（path は template. で始まる）
{ "error": { "code": "VALIDATION", "message": "テンプレート定義に誤りがあります",
  "details": [ { "path": "template.lines_json[0].amount_source", "field": "template.lines_json[0].amount_source", "message": "税込経理（INCLUSIVE）では NET / TAX は使えません" } ] } }
```

### POST /api/journals/generate → 201

送信 `{ "report_id": 1, "template_id": 1, "entry_date"?: "YYYY-MM-DD" }`。申請 `APPROVED` には `event=APPROVAL`、`JOURNALIZED`（要支払）には `event=PAYMENT` のテンプレートのみ（不一致は 422 `VALIDATION` path `template_id`。状態が対象外なら 409 `STATE_CHANGED`）。
応答は下記 **GET /api/journals/:id と同じ形**（`status:"DRAFT"`, `entry_no:null`, `version:1`）。

```jsonc
// 409 既存 DRAFT
{ "error": { "code": "JOURNAL_DRAFT_EXISTS", "message": "この申請には下書きの仕訳（#1）があります。下書きを開くか破棄してください", "details": { "entry_id": 1 } } }
```

### GET /api/journals/:id（詳細）

```jsonc
{
  "id": 1, "entry_no": "JE-2026-00001",         // DRAFT は null → 画面は「(下書き #1)」
  "report_id": 1, "template_id": 1, "event": "APPROVAL", "entry_date": "2026-09-03",
  "description": "経費精算 EXP-2026-00002 山田 花子",
  "status": "CONFIRMED", "status_label": "確定",  // DRAFT 下書き / CONFIRMED 確定 / EXPORTED 出力済 / CANCELLED 取消 / REVERSED 反対仕訳済
  "kind": "承認",                                // "承認" | "支払" | "反対仕訳"（CSV の伝票種別と同じ）
  "total_debit": 15000, "total_credit": 15000,
  "reversal_of_id": null, "reversed_by_id": null,
  "created_by": 8, "created_by_name": "高橋 誠", "created_at": "2026-09-05T15:48:14+09:00",
  "confirmed_by": 8, "confirmed_by_name": "高橋 誠", "confirmed_at": "2026-09-05T15:48:15+09:00",
  "exported_at": null, "cancelled_by": null, "cancelled_by_name": null, "cancelled_at": null, "cancel_reason": null,
  "version": 2,
  "template": { "id": 1, "code": "J_STD", "name": "標準（税抜経理）" },   // 反対仕訳は null
  "report": { /* preview.report と同じ形。status は遷移後の値、requires_payment / reimburse_amount 付き */ },
  "reversal_of": null,                           // 反対仕訳なら { "id": 2, "entry_no": "JE-2026-00002", "status": "REVERSED" }
  "reversed_by": null,                           // 反対仕訳された元仕訳なら { id, entry_no, status }
  "lines": [
    { "id": 1, "entry_id": 1, "seq": 1, "side": "DR", "account_code": "6110", "account_name": "旅費交通費",
      "department_id": 2, "department_code": "SALES", "department_name": "営業部",
      "partner_user_id": null, "partner_name": null,
      "tax_code": "T10", "tax_rate": 10, "tax_amount": 0, "tax_calc_kind": "SEPARATE",
      "amount": 9091, "description": "旅費交通費", "source_line_ids": [1] }
  ],
  "totals": { "debit": 15000, "credit": 15000, "difference": 0 }
}
```

### GET /api/journals?status=&from=&to=&event=&report_id=&q=&limit=&offset=

`status` はカンマ区切り可（`CONFIRMED,EXPORTED`）。`from` / `to` は `entry_date`。`q` は 仕訳番号・申請番号・件名・摘要・申請者名の部分一致。並びは `entry_date DESC, id DESC`。

```jsonc
{ "items": [ { "id": 2, "entry_no": "JE-2026-00002", "report_id": 1, "template_id": 4, "event": "PAYMENT", "entry_date": "2026-09-05",
               "description": "経費精算 支払 EXP-2026-00002 山田 花子", "status": "CONFIRMED", "status_label": "確定", "kind": "支払",
               "total_debit": 15000, "total_credit": 15000, "reversal_of_id": null, "reversed_by_id": null,
               "created_by": 8, "created_at": "…", "confirmed_by": 8, "confirmed_at": "…", "exported_at": null,
               "cancelled_by": null, "cancelled_at": null, "cancel_reason": null, "version": 2,
               "report_no": "EXP-2026-00002", "title": "展示会出張", "report_status": "PAID", "applicant_id": 5, "applicant_name": "山田 花子",
               "template_code": "J_PAY", "template_name": "支払（振込）", "line_count": 2 } ],
  "total": 2 }
```

### PUT /api/journals/:id（DRAFT のみ。全置換）

送信: `{ "version": 1, "entry_date"?: "YYYY-MM-DD", "description"?: "…", "lines"?: [ { "side": "DR", "account_code": "6110", "department_id"?: 2, "partner_user_id"?: 5, "partner_name"?: "…", "tax_code"?: "T10", "tax_amount"?: 0, "tax_calc_kind"?: "SEPARATE", "amount": 9091, "description"?: "…", "source_line_ids"?: [1] } ] }`
- `lines` 省略時は行を変えずヘッダだけ更新。`seq` はサーバが 1 から振り直す。`account_name / department_code / department_name / tax_rate` はサーバが再解決（`partner_user_id` 指定時に `partner_name` が空ならユーザー名）。`tax_calc_kind` 省略時は 税区分なし→`NA`、仮払消費税科目（`tax_codes.tax_account_code` のいずれか。例 1310）→`NA`、税額>0→`INCLUDED`、他→`SEPARATE`（v1.3 で仮払消費税行の既定を NA に修正）。
- `lines` は **1,000 行まで**（超過は 422 `VALIDATION` path `lines`。生成（preview / generate）の結果が 1,000 行を超える場合も 422 path `template`。v1.3）。
- 貸借不一致でも保存できる（確定時に検証）。応答は詳細と同じ形（`version` +1）。
- 409 `STALE_VERSION` `{ "details": { "current_version": 1 } }` / 409 `STATE_CHANGED`（DRAFT 以外）/ 422 `VALIDATION` `[{ "path": "lines[0].account_code", … }]`

### POST /api/journals/:id/confirm `{ "version": 2 }`

貸借一致・全行 amount>0・科目有効 → `entry_no` 採番（`JE-{年度}-{5桁}`）、`status:"CONFIRMED"`。申請: `APPROVAL` → `JOURNALIZED`（履歴 `JOURNALIZE`。支払要否なしなら同 tx で `PAID` + 履歴 `AUTO_PAID`「支払不要（立替払いの明細なし）」）、`PAYMENT` → `PAID`（履歴 `PAY`）。応答は詳細と同じ形（`report.status` が遷移後）。
エラー: 409 `STALE_VERSION` / 409 `STATE_CHANGED`（DRAFT 以外、申請状態不一致）/ 422 `JOURNAL_UNBALANCED` `{ "details": { "difference", "total_debit", "total_credit" } }` / 422 `VALIDATION`（`lines[i].account_code` 等）

### POST /api/journals/:id/cancel `{ "version": 2, "reason": "…" }`（CONFIRMED のみ）

`status:"CANCELLED"`（`entry_no` 保持、`cancelled_by/at`, `cancel_reason`）。申請: `APPROVAL` → `APPROVED`（`journalized_at = paid_at = null`）、`PAYMENT` → `JOURNALIZED`（`paid_at = null`）。履歴 `CANCEL_JOURNAL`（comment = reason）。応答は詳細と同じ形。

```jsonc
// 409 支払仕訳が残っている（先に支払仕訳を取り消す）
{ "error": { "code": "PAYMENT_EXISTS", "message": "支払仕訳 JE-2026-00002 が存在します。先に支払仕訳を取り消してください", "details": { "entry_id": 2, "entry_no": "JE-2026-00002", "status": "CONFIRMED" } } }
// 409 EXPORTED（反対仕訳を使う）/ 反対仕訳そのもの / 取消済
{ "error": { "code": "STATE_CHANGED", "message": "出力済の仕訳は確定取消できません。反対仕訳を使ってください", "details": { "status": "EXPORTED" } } }
// 422 reason 欠落
{ "error": { "code": "VALIDATION", "message": "入力内容に誤りがあります", "details": [ { "path": "reason", "field": "reason", "message": "取消理由を入力してください" } ] } }
```

### POST /api/journals/:id/reverse `{ "version": 2, "entry_date": "2026-09-06", "reason": "…" }`（EXPORTED のみ）→ 201

全行の DR/CR を反転した新仕訳を `CONFIRMED`（採番済、`reversal_of_id` = 元 id、`template_id:null`、摘要「反対仕訳: {元 entry_no} {reason}」、行摘要は元行を引き継ぐ）で作成し、元仕訳を `REVERSED`（`reversed_by_id`）にする。申請の巻き戻しは cancel と同じ（`PAYMENT_EXISTS` も同じ）。履歴 `REVERSE_JOURNAL`。
応答は **新仕訳** の詳細形 + `original`:

```jsonc
{ "id": 3, "entry_no": "JE-2026-00003", "event": "PAYMENT", "entry_date": "2026-09-06", "description": "反対仕訳: JE-2026-00002 振込取消",
  "status": "CONFIRMED", "kind": "反対仕訳", "template_id": null, "template": null, "reversal_of_id": 2,
  "reversal_of": { "id": 2, "entry_no": "JE-2026-00002", "status": "REVERSED" }, "reversed_by": null,
  "report": { "…": "…", "status": "JOURNALIZED", "paid_at": null },
  "lines": [ { "seq": 1, "side": "CR", "account_code": "2110", "amount": 15000, "…": "…" }, { "seq": 2, "side": "DR", "account_code": "1120", "amount": 15000, "…": "…" } ],
  "totals": { "debit": 15000, "credit": 15000, "difference": 0 },
  "original": { "id": 2, "entry_no": "JE-2026-00002", "status": "REVERSED" } }
```

409 `STATE_CHANGED`: CONFIRMED（未出力）は「確定取消を使ってください」、反対仕訳の再反転は不可。422: `entry_date` / `reason`。

### DELETE /api/journals/:id（DRAFT のみ）→ 204

ボディ省略可。`{ "version": n }` を送った場合は一致必須（409 `STALE_VERSION`）。DRAFT 以外は 409 `STATE_CHANGED` `{ "details": { "status": "EXPORTED" } }`。監査 `JOURNAL_DELETE`。

### POST /api/journals/exports（CSV）

送信 `{ "from": "2026-09-01", "to": "2026-09-30", "status"?: ["CONFIRMED","EXPORTED"], "mark_exported"?: true }`（`status` 既定 `["CONFIRMED"]`、`mark_exported` 既定 **true**。文字列 `'false'` / `'0'` / `'no'` / `'off'` も false として扱う（`util.parseBool`。v1.3）。DRAFT / CANCELLED / REVERSED を指定すると 422 `VALIDATION` path `status`）。
応答: `200 text/csv; charset=utf-8`、本文は UTF-8 BOM 付き・CRLF・末尾 CRLF。0 件でもヘッダ行のみで 200。

```
Content-Type: text/csv; charset=utf-8
Content-Disposition: attachment; filename="journal_20260905.csv"; filename*=UTF-8''%E4%BB%95%E8%A8%B3_20260905.csv
X-Export-Count: 2            ← 出力した仕訳（伝票）数
X-Export-Line-Count: 6       ← 出力した行数

"仕訳番号","伝票日付","行No","貸借","科目コード","科目名","補助科目コード","部門コード","部門名","取引先","税区分コード","税率","税額","税計算区分","金額","摘要","申請番号","申請者","伝票種別","インボイス登録番号"
"JE-2026-00001","2026-09-03",1,"借方","6110","旅費交通費","","SALES","営業部","","T10",10,0,"別記",9091,"旅費交通費","EXP-2026-00002","山田 花子","承認","T1234567890123"
"JE-2026-00001","2026-09-03",2,"借方","6140","会議費","","SALES","営業部","","T10",10,0,"別記",4546,"会議費","EXP-2026-00002","山田 花子","承認",""
```

- 文字列列は常に `"…"`（`"`→`""`、先頭 `= + - @ タブ CR` は `'` を前置）。行No・税率・税額・金額は引用符なし（税率は税区分なしのとき空）。摘要は行摘要が空なら伝票摘要。伝票種別は `承認` / `支払` / `反対仕訳`。
- `mark_exported=true` のとき対象の `CONFIRMED` は `EXPORTED` に、対象全件の `exported_at` を上書き。監査 `JOURNAL_EXPORT` `{ count, from, to, status, mark_exported, line_count }`。
- 再出力は `status: ["EXPORTED"]`（または両方）で。

### 仕様の解釈（実装で確定させた点）

- 集約行のプレースホルダ「先頭 + 他N件」の N は **他の値の種類数**（同じ値の明細は数えない。空・空白のみは除外）。CSV のインボイス登録番号も同じ規則。
- 行摘要の `{department_name}` は伝票用プレースホルダ = **申請部門**。負担部門（`department_source=LINE`）は行の `department_code / department_name` 列に入る。
- `entry_date` は `entry_date_source=TODAY`（PAYMENT は常に TODAY）のときだけ採用し、他は無視（エラーにしない）。
- 反対仕訳（`reversal_of_id` あり）は確定取消・再反転できない（409 `STATE_CHANGED`）。
- `TAX` 行は税額 0 のグループ（非課税など）を出力しないので、`tax_account_code` が NULL でも税額 0 ならエラーにしない。


---

## B3 管理 — /admin 系 API の実際の応答形（2026-09-05 追記。in-process 起動して実測した値）

実装: `src/api/admin.js` → `src/services/admin.js`（+ `src/refs.js` = JSON 列のマスタ参照検索）。権限はすべて `ADMIN`（ロール不足は 403 `FORBIDDEN` + 監査 `ACCESS_DENIED`）。
`GET /admin/approval-tasks` と `POST /admin/approval-routes/test` は B1（`src/api/approvals.js`）が登録している。

### 共通規約

- パス: `/api/admin/users` `departments` `accounts` `tax-codes` `categories` `payment-methods` `roles` `approval-routes` `journal-templates`。PK は accounts / tax-codes / roles が `:code`（英数字・_・-）、他は `:id`。
- 一覧 `GET <base>?is_active=0|1&q=&limit=&offset=` → `{ items, total, limit, offset }`。**非有効（is_active=0）も含む**（`is_active` 省略時）。`q` はコード・名称（users はログインID・氏名・メール）の部分一致。追加の絞り込み: users `department_id` / `role`、accounts `kind`、journal-templates `event`。
- 作成 `POST <base>` → **201** + 作成後の行 + `warnings: [{path, message}]`。更新 `PUT <base>/:pk` は**部分更新**（送ったキーだけ変わる）→ 200 + 更新後の行 + `warnings`。変更が無い PUT は監査しない。
- 削除 `DELETE <base>/:pk`:
  - 参照なし → 物理削除 `{ "deleted": 1, "table": "departments", "id": 5, "code": "SALES1", "name": "営業1課" }`（code が PK のマスタは `id` の代わりに `code` のみ）
  - 参照あり（FK 参照 or 有効なルート／テンプレートの JSON 参照）→ **409 `IN_USE`**。削除も無効化もしない。使用を止めたいときは `PUT {is_active:0}`
  - **users は物理削除せず無効化**（`PUT {is_active:0}` と同じ応答）。roles のシステムロール（ADMIN / ACCOUNTING / EXECUTIVE）は 409 `IN_USE`（details `reason:"SYSTEM_ROLE"`）
- 無効化（PUT で is_active 1→0）: 有効な承認ルート／仕訳テンプレートが JSON 内で参照していれば 409 `IN_USE`（SPEC 4.5）。FK 参照（過去の申請・仕訳）は無効化を妨げない。
- 422 `VALIDATION` の `details` は `[{ "path": "login_id", "field": "login_id", "message": "…" }]`（`path` と `field` は同値）。配列要素は `roles[0]` / `steps_json[1].approver_ref` / `lines_json[0].filter.category_ids[2]` の形。
- JSON ボディがオブジェクト以外（`"x"` / `5` / `true` / `[]`）はルータが 400 `VALIDATION`「JSON ボディはオブジェクトで指定してください」で弾く（全 API 共通。v1.3。以前は admin 系で 500 になっていた）。
- 監査: 作成 `MASTER_CREATE`（detail `{after}`）、更新 `MASTER_UPDATE`（`{before, after}`）、無効化と物理削除 `MASTER_DISABLE`（無効化 `{before, after}` / 物理削除 `{before, after:null, deleted:1}`）。`target_type` はテーブル名（`users` `departments` `accounts` `tax_codes` `expense_categories` `payment_methods` `roles` `approval_routes` `journal_templates`）、`target_id` は PK の文字列。users の detail に password 系は含まない。

409 IN_USE の形（FK 参照と JSON 参照が混在し得る。`count` があれば FK 参照、`path` があれば JSON 参照）:

```jsonc
{ "error": { "code": "IN_USE",
  "message": "部門「営業部」は使用中のため削除できません（ユーザー（所属部門） 2 件、部門（上位部門として） 1 件）。参照がある間は削除できません。使用を止める場合は無効化（is_active=0）してください",
  "details": [
    { "table": "users", "column": "department_id", "label": "ユーザー（所属部門）", "count": 2 },
    { "table": "departments", "column": "parent_id", "label": "部門（上位部門として）", "count": 1 },
    { "table": "approval_routes", "id": 2, "code": "R_DEV", "name": "開発部", "path": "condition_json.department_ids[0]" }
  ] } }
```

### GET /api/admin/users（一覧）/ GET /api/admin/users/:id（詳細は items の 1 要素と同じ形）

```jsonc
{ "items": [ {
  "id": 5, "login_id": "yamada", "name": "山田 花子", "email": "yamada@example.com",
  "department_id": 2, "department_code": "SALES", "department_name": "営業部",
  "is_active": 1, "must_change_password": 0,
  "delegate_user_id": null, "delegate_user_name": null, "delegate_from": null, "delegate_to": null,
  "created_at": "2026-09-05T16:08:10+09:00", "updated_at": "2026-09-05T16:08:10+09:00",
  "roles": ["ACCOUNTING"],           // ロールコード配列（無ければ []）
  "is_manager_of": [2]               // 部門長になっている有効部門の id 配列
} ], "total": 9, "limit": 50, "offset": 0 }
```

### POST /api/admin/users → 201

送信 `{ "login_id", "name", "password"?, "email"?, "department_id"?, "is_active"?, "roles"?: ["ACCOUNTING"], "delegate_user_id"?, "delegate_from"?, "delegate_to"? }`。`password` 省略時は 12 文字を生成。作成直後は常に `must_change_password: 1`。
応答 = 詳細形 + `"initial_password": "DgJrkM7fQ2em"`（**この応答でのみ返す**）+ `"password_generated": 1|0` + `"warnings": []`。
422 の path: `login_id`（必須 / 英数字と `. _ @ -` / 重複＝大文字小文字を区別しない）、`name`、`email`（形式）、`password`（11.2 のポリシー）、`roles[i]`（存在しないロール）、`department_id`（存在・有効）、`delegate_user_id`（存在・有効）、`delegate_to`（開始日以降）。

### PUT /api/admin/users/:id

許可フィールド `login_id, name, email, department_id, is_active, roles, delegate_user_id, delegate_from, delegate_to`（部分更新）。`password` / `new_password` / `password_hash` / `password_salt` を含むと 422（path はそのキー）。`delegate_user_id` を null にすると `delegate_from / delegate_to` も null になる。
応答 = 詳細形 + `affected_tasks` + `warnings`:

```jsonc
{ "id": 7, "login_id": "ito", "name": "伊藤 美咲", "…": "…", "is_active": 0, "roles": [], "is_manager_of": [],
  "affected_tasks": [                // 無効化（1→0）のときのみ非空。このユーザーが未行動候補になっている PENDING タスク
    { "task_id": 3, "report_id": 2, "report_no": "EXP-2026-90002", "title": "テスト申請 2", "round": 1, "seq": 1,
      "step_name": "部門長承認", "mode": "ANY", "is_current": 1,
      "remaining_active_candidates": 0 }   // 0 なら他に動ける候補者がいない → 代理承認（#/admin/approval-tasks）で処理
  ],
  "warnings": [ { "path": "is_active", "message": "承認待ちタスク 2 件の候補者です（うち 1 件は他に有効な候補者がいません。代理承認（#/admin/approval-tasks）で処理してください）" } ] }
```

- 無効化時: 当該ユーザーのセッションを全削除。ロール変更（集合が変わったとき）もセッションを全削除する（対象が操作者自身のときは現在のセッションだけ残す）。
- 409 `LAST_ADMIN`（details `[]`）: 自分自身の無効化「自分自身を無効化することはできません」 / 最後の有効 ADMIN の無効化・ADMIN ロール解除「最後の有効な管理者のため、無効化や ADMIN ロールの解除はできません」。
- 409 `IN_USE`: 有効ルートが `USER` ステップ / `applicant_user_ids` で参照しているユーザーの無効化（details は JSON 参照の形）。

### DELETE /api/admin/users/:id → 200

物理削除しない。`PUT {is_active:0}` と同じ応答。既に無効なら `affected_tasks: []` と warnings「既に無効化されています」。LAST_ADMIN / IN_USE も PUT と同じ。

### POST /api/admin/users/:id/reset-password

送信 `{ "new_password"?: "…" }`（省略時は 12 文字生成。指定時はポリシー検査 → 422 path `new_password`）。

```jsonc
{ "id": 5, "login_id": "yamada", "name": "山田 花子", "must_change_password": 1, "password_generated": 1, "new_password": "N7NnJhHR2KpU" }
```

当該ユーザーのセッションを全削除（対象が自分自身なら現在のセッションは残す）。監査 `PASSWORD_RESET`（target_type `users`、detail `{login_id, password_generated}`。パスワードは記録しない）。

### departments

```jsonc
{ "id": 2, "code": "SALES", "name": "営業部", "parent_id": 1, "parent_code": "EXEC", "parent_name": "経営（役員室）",
  "manager_user_id": 4, "manager_name": "佐藤 一郎", "manager_login_id": "sato", "manager_is_active": 1,
  "sort_order": 20, "is_active": 1,
  "user_count": 2, "child_count": 0 }     // 所属する有効ユーザー数 / 有効な直下部門数
```

送信（POST/PUT）`{ code, name, parent_id?, manager_user_id?, sort_order?, is_active? }`。
422 の path: `code`（重複 / 英数字・_・- 50 文字以内）、`name`、`parent_id`（自部門 / 「循環しています」 / 「深すぎます（上限 20 階層）」= 祖先は 20 件まで / 存在・有効）、`manager_user_id`（存在する有効ユーザー）。部門長未設定は warnings（path `manager_user_id`）。無効化時に所属ユーザー・配下部門があれば warnings。

### accounts（PK = code）

```jsonc
{ "code": "6110", "name": "旅費交通費", "kind": "EXPENSE", "is_active": 1, "sort_order": 70 }
```

送信 `{ code（作成時のみ。英数字・_・- 20 文字以内）, name, kind: "ASSET"|"LIABILITY"|"EXPENSE"|"REVENUE"|"EQUITY", sort_order?, is_active? }`。PUT で `code` を変えると 422。一覧 `?kind=EXPENSE`。無効化時に科目を使う有効な経費区分／支払方法／税区分があれば warnings。

### tax-codes（PK = code）

```jsonc
{ "code": "T10", "name": "課税仕入10%", "rate": 10, "deductible_rate": 100, "tax_account_code": "1310", "tax_account_name": "仮払消費税",
  "valid_from": null, "valid_to": null, "is_active": 1, "sort_order": 10 }
```

送信 `{ code（作成時のみ）, name, rate: 0〜100, deductible_rate?: 100|80|50|0（既定 100）, tax_account_code?: 科目コード|null, valid_from?, valid_to?, sort_order?, is_active? }`。
422 の path: `rate` / `deductible_rate` / `valid_to`（開始日以降）/ `tax_account_code`（存在・有効）。`rate > 0` で科目未設定は warnings（path `tax_account_code`）。

### categories

```jsonc
{ "id": 1, "code": "TRAVEL", "name": "旅費交通費", "account_code": "6110", "account_name": "旅費交通費",
  "default_tax_code": "T10", "default_tax_code_name": "課税仕入10%", "is_active": 1, "sort_order": 10 }
```

送信 `{ code, name, account_code, default_tax_code, sort_order?, is_active? }`。科目が EXPENSE 以外なら warnings。

### payment-methods

```jsonc
{ "id": 1, "code": "CASH", "name": "立替払い", "credit_account_code": "2110", "credit_account_name": "未払金", "settlement_type": "REIMBURSE", "is_active": 1, "sort_order": 10 }
```

送信 `{ code, name, credit_account_code, settlement_type: "REIMBURSE"|"EXTERNAL"|"NONE", sort_order?, is_active? }`。
- PUT で `settlement_type` を**変更**するとき、提出済み（DRAFT / REJECTED / CANCELLED 以外。PAID を含む）の申請明細が参照していれば 409 `IN_USE`（v1.3。支払要否の事後反転防止）: `details: [{ "table": "expense_lines", "column": "payment_method_id", "label": "申請明細（提出済・仕訳済・支払済）", "count": 3, "example_report_no": "EXP-2026-00005" }]`、message は「…精算種別を変更できません。精算種別を変える場合はこの支払方法を無効化し、新しい支払方法を作成してください」。同じ値の指定・他項目の更新・DRAFT のみが参照する場合は通る。

### roles（PK = code。`is_active` 列は無い）

```jsonc
{ "code": "ACCOUNTING", "name": "経理", "is_system": 1, "user_count": 2 }   // user_count は有効ユーザーのみ
```

送信: POST `{ code（英大文字始まり・英大文字/数字/_・30 文字以内）, name }`（`is_system` は常に 0）、PUT `{ name }`（`code` / `is_system` の変更は 422）。
DELETE: システムロール → 409 IN_USE（details `[{ "table": "roles", "code": "ACCOUNTING", "name": "経理", "reason": "SYSTEM_ROLE" }]`）、`user_roles` 割当あり／有効ルートの ROLE ステップ・`applicant_role_codes` が参照 → 409 IN_USE。

### approval-routes

応答は JSON 列を**パース済み**で返す（`condition_json` はオブジェクト、`steps_json` は配列。既定値はすべて明示された完全形）:

```jsonc
{ "id": 4, "code": "R_STD", "name": "標準", "priority": 20, "is_default": 1, "is_active": 1,
  "condition_json": { "min_amount": null, "max_amount": null, "department_ids": null, "category_ids": null, "payment_method_ids": null, "applicant_role_codes": null, "applicant_user_ids": null },
  "steps_json": [
    { "seq": 1, "name": "部門長承認", "approver_type": "DEPT_MANAGER", "approver_ref": null, "mode": "ANY", "min_amount": null, "self_action": "ESCALATE", "on_empty": "SKIP", "skip_if_same_approver": 0 },
    { "seq": 2, "name": "経理確認", "approver_type": "ROLE", "approver_ref": "ACCOUNTING", "mode": "ANY", "min_amount": null, "self_action": "SKIP", "on_empty": "ERROR", "skip_if_same_approver": 1 } ],
  "description": "既定ルート。部門長 → 経理", "updated_at": "2026-09-05T16:08:10+09:00",
  "report_count": 2,                 // このルートを route_id に持つ申請数（> 0 なら DELETE は 409）
  "warnings": [ { "path": "priority", "message": "優先度 20 は有効ルート「R_STD」と重複しています（同値は id 昇順で決定的に選択されます）" } ] }   // POST / PUT のみ
```

- 送信（POST/PUT）`{ code, name, priority, is_default?, is_active?, description?, condition_json?, steps_json? }`。`condition_json` / `steps_json` は**オブジェクトでも JSON 文字列でも可**（`condition` / `steps` というキーでも受ける）。省略形（`mode` 等を省く）で送ると `validateRoute` の `normalized` で既定値を補完して保存する。PUT は部分更新（送ったキーだけ差し替えて全体を再検証）。
- 422: `validateRoute` の `errors` をそのまま `[{path, field, message}]`（例 `steps_json[0].approver_ref`、`condition_json.max_amount`、`code`）。`code` 重複も 422。JSON 64 KB 超は **413**（code `VALIDATION`、path `steps_json` / `condition_json`）。
- `is_default: 1`（かつ有効）を保存すると他の有効ルートの `is_default` を 0 にする（自動解除）。有効な既定ルートが無くなると warnings（path `is_default`、NO_ROUTE の注意）。
- 無効化だけの PUT（`{is_active:0}`。JSON に触れない）は、定義が古くて検証に落ちても通す（定義は据え置き、errors は warnings「（無効化のため無視）…」として返す）。再有効化は検証を通す必要がある。
- DELETE: `expense_reports.route_id` が参照していれば 409 IN_USE（details table `expense_reports`）。

### journal-templates

```jsonc
{ "id": 1, "code": "J_STD", "name": "標準（税抜経理）", "event": "APPROVAL", "tax_mode": "EXCLUSIVE", "entry_date_source": "APPROVED_AT",
  "description_template": "経費精算 {report_no} {applicant_name}",
  "lines_json": [
    { "seq": 1, "side": "DR", "account_source": "CATEGORY", "account_code": null, "amount_source": "NET", "group_by": "CATEGORY", "filter": null,
      "department_source": "APPLICANT", "department_id": null, "tax_code_source": "LINE", "tax_code": null, "partner_source": "NONE", "description_template": "{category_name}" },
    "…" ],
  "is_default": 1, "is_active": 1, "updated_at": "2026-09-05T16:08:10+09:00",
  "entry_count": 0,                  // このテンプレートで生成した仕訳伝票数（> 0 なら DELETE は 409）
  "warnings": [] }                   // POST / PUT のみ（validateTemplate の warnings + 既定なしの注意）
```

- 送信 `{ code, name, event, tax_mode, entry_date_source, description_template?, lines_json（配列 or JSON 文字列。`lines` でも可）, is_default?, is_active? }`。`completeLineRule` で既定値を明示して保存。PUT は部分更新。
- 422: `validateTemplate` の `errors`（例 `lines_json[0].amount_source`「税込経理（INCLUSIVE）では NET / TAX は使えません」、`entry_date_source`「支払仕訳（PAYMENT）の計上日は TODAY 固定です」）。`code` の重複・形式も 422。lines_json 64 KB 超は 413。
- `is_default: 1`（かつ有効）は**同じ event** の他テンプレートの `is_default` を 0 にする。event ごとに有効な既定が無くなると warnings。
- 無効化だけの PUT は定義が古くても通す（ルートと同じ）。DELETE: `journal_entries.template_id` が参照していれば 409 IN_USE。一覧 `?event=APPROVAL|PAYMENT`。

### GET /api/admin/settings / PUT /api/admin/settings

```jsonc
// GET（GET /api/masters の settings と同じ型）
{ "company_name": "サンプル株式会社", "tax_rounding": "FLOOR", "fiscal_year_start_month": 4, "small_amount_special": 0, "show_demo_hint": 1 }
// PUT は部分更新 { "tax_rounding": "ROUND" } → 応答は GET の形 + changed
{ "company_name": "サンプル株式会社", "tax_rounding": "ROUND", "fiscal_year_start_month": 4, "small_amount_special": 0, "show_demo_hint": 1, "changed": ["tax_rounding"] }
```

許可キーは上記 5 つのみ（他は 422、path はそのキー）。`company_name` 1〜100 文字、`tax_rounding` FLOOR|ROUND、`fiscal_year_start_month` 1〜12、`small_amount_special` / `show_demo_hint` 0|1。
値が変わったキーだけ更新し、監査 `SETTINGS_UPDATE`（target_type `app_settings`、target_id 変更キーのカンマ区切り、detail `{ "before": { "tax_rounding": "FLOOR" }, "after": { "tax_rounding": "ROUND" } }`。値は DB 保存形の文字列）。変更なしなら `changed: []` で監査しない。

### GET /api/admin/audit-logs

クエリ: `from` / `to`（YYYY-MM-DD。`created_at` の日付で両端含む）/ `user_id` / `action`（カンマ区切り可）/ `target_type` / `target_id` / `q`（action・target・detail_json・ユーザーのログインID/氏名の部分一致）/ `limit` / `offset`。並びは `created_at DESC, id DESC`。

```jsonc
{ "items": [ { "id": 2, "user_id": 1, "user_login_id": "admin", "user_name": "管理者", "ip": "127.0.0.1",
               "action": "SETTINGS_UPDATE", "target_type": "app_settings", "target_id": "tax_rounding",
               "detail": { "before": { "tax_rounding": "FLOOR" }, "after": { "tax_rounding": "ROUND" } },   // detail_json をパース済み（無ければ null）
               "created_at": "2026-09-05T16:08:11+09:00" } ],
  "total": 1, "limit": 50, "offset": 0 }
```

422: `from` / `to` の形式、`user_id` が整数でない。action の候補は SPEC 8.2 の一覧（`src/services/admin.js` の `AUDIT_ACTIONS` に同じ配列がある）。

### POST /api/admin/backup

```jsonc
{ "file_name": "backup-20260905-160811.db", "path": "C:\\…\\data\\backup-20260905-160811.db", "size_bytes": 249856, "created_at": "2026-09-05T16:08:11+09:00" }
```

`VACUUM INTO` で `config.dataDir` に出力する（同じ秒に 2 回実行すると `-2`, `-3` … を付けた別名になる）。監査 `BACKUP`（target_type `database`、target_id ファイル名、detail `{file_name, size_bytes}`）。

### 改訂履歴（B3）

- 2026-09-05 初版（admin-api.test.js 36 件で実測）。


---

## F1 申請画面 — 画面が呼ぶ API と送受信の実形（2026-09-05 追記。in-process 起動 + 実画面モジュールで実測）

F1 はサーバ API を実装しない。以下は `public/js/pages/reports*.js` が**実際に送る body / 読むキー**（B1 節の実形に合わせて実装し、`startServer()` を in-process 起動して画面モジュールから 26 手順を通して確認済み）。
B1 節と矛盾する点は無い。B1 の応答形が変わる場合は下記の「読むキー」を確認すること。

### 画面 → API 対応

| 画面 | 呼ぶ API | 送る body / クエリ | 読むキー |
|---|---|---|---|
| `#/reports` 一覧 | `GET /reports` | `scope=mine\|all`（all は ACCOUNTING/ADMIN のみ表示）, `status`（単一コード。ダッシュボードからの遷移値をそのまま渡す）, `q`, `limit=50`, `offset` | `items[].{id, report_no, title, applicant_name, department_name, total_amount, status, round, current_step_name, requires_payment, submitted_at, updated_at}`, `total` |
| `#/reports/new` 作成 | `POST /reports` | `{ title, purpose\|null, lines: [line] }` | 応答（詳細）の `id, version, status, round, lines[].{tax_amount, auto_tax_amount, tax_amount_is_manual}` |
| `#/reports/:id/edit` 編集 | `GET /reports/:id` → `PUT /reports/:id` | `{ title, purpose, version, lines }` | 上に同じ + `can.edit`（0 なら詳細へ戻す）, `can.delete`, `latest_return`, `history`（WITHDRAW のバナー用）, `lines[].*_is_active`（無効マスタ警告） |
| 提出 / 再提出（編集・詳細共通） | `POST /reports/:id/preview-route` → `POST /reports/:id/submit` | preview は body 無し。submit は `{ version, comment? }`（comment は空なら送らない） | preview: `matched_route.{name, code}`, `by_default`, `steps[].{seq, step_name, mode, status: PENDING\|SKIPPED\|ERROR, skip_reason, candidates[].{name, is_delegate, is_active}}`, `warnings[].message`, `errors[].message`（1 件でもあれば提出ボタン無効） |
| `#/reports/:id` 詳細 | `GET /reports/:id` | — | ヘッダ/kv: `report_no, title, status, applicant_name, applicant_login_id, department_name, total_amount, total_tax, requires_payment, reimburse_amount, route_name, route_code, round, submitted_at, decided_at, journalized_at, paid_at, created_at, updated_at, current_step, current_step_name, can.*`。明細: `lines[]`（B1 節の全キー）。ステッパー: `tasks[]` を `ui.stepperByRound` へそのまま。履歴: `history[].{action, round, seq, actor_name, on_behalf, on_behalf_of_name, comment, created_at, detail}`。仕訳: `journals[].{id, entry_no, event, status, entry_date, total_debit, reversal_of_id}`。`route_snapshot.{name, steps[]}` |
| 詳細の操作 | `POST /reports/:id/withdraw` / `cancel` | `{ version, comment? }` | 成功後は画面を再描画（応答は使わない） |
| | `DELETE /reports/:id` | — | 成功後 `#/reports` へ |
| | `POST /reports/:id/copy` | — | `id`（新しい下書き → `#/reports/:id/edit`）, `warnings[].message`（トースト） |
| 承認操作パネル（`#/reports/:id?task_id=N`） | `POST /approvals/:taskId/approve\|reject\|return` | `{ comment?, on_behalf_of_user_id? }`（reject/return はコメント必須をクライアントでも確認。候補外 ADMIN は被代理者 select を表示し必須） | 成功後 `#/approvals` へ。422 の `details[].field`（`comment` / `on_behalf_of_user_id`）を該当欄へ |

### 明細 1 行の送信形（`lines[i]`。B1 節の許可フィールドと同じ）

```jsonc
{ "expense_date": "2026-09-05", "category_id": 1, "payment_method_id": 1, "tax_code": "T10", "department_id": 2,
  "amount": 10000,
  "tax_amount": null,            // 自動計算のときは null。利用者が自動計算値と異なる値を入力したときだけ整数を送る（→ tax_amount_is_manual=1）
  "has_qualified_invoice": 1,    // 0 / 1
  "payee": "JR東日本", "description": null, "invoice_no": null }   // 空文字は null にして送る
```

### 422 details の紐付け（実測）

- `lines[0].tax_amount` 形式は `ApiError.fieldErrors()` で `lines.0.tax_amount` に正規化されるので、行インデックス = 送信した `lines` の順序で該当行の該当項目へ `setError`。`lines`（明細 0 件）はグリッド上のエラー帯、`title` / `purpose` はヘッダフォームへ。紐付かないものはフォーム先頭の summary。
- `TAX_CODE_OUT_OF_PERIOD` も `details[].field = lines[i].tax_code` なので同じ経路で行に出る。
- 409 `STALE_VERSION` / `STATE_CHANGED` は api.js のトースト後、編集画面は同じ hash へ replace 遷移（再読込）、詳細画面は `app.router.refresh()`。

### クライアント側の計算（サーバと同じ規則。表示用。保存後はサーバ値で上書き）

- 税額: `reports-common.js calcTaxClient(amount, rate, deductible_rate, settings.tax_rounding)` = `src/util.js calcTax` と同一（FLOOR / ROUND、控除割合は同じ丸めで二段階）。実測: 10,000 円 T10 → 909、T10N80 → 727、15,000 円（10,000+5,000）→ 1,363。
- 経過措置の提案: 適格請求書チェックを外すと、同じ税率で `deductible_rate ∈ {80, 50}` かつ明細日付が有効期間内の税区分を設定（2026-09-02 → T10N80、2026-10-05 → T10N50）。`small_amount_special=1` かつ 10,000 円未満は提案しない。チェックを戻すと経費区分の既定税区分へ。
- 承認ルート・候補者はクライアントで判定しない（常に preview-route の結果を表示）。

### 改訂履歴（F1）

- 2026-09-05 初版（scratchpad の f1-smoke.mjs = 最小 DOM シム + in-process サーバで 26 手順、および実ブラウザで 作成→提出→詳細 を確認）。


---

## F3 管理マスタ画面 — 画面が呼ぶ API と送受信の実形（2026-09-05 追記。in-process 起動 + 実画面モジュールで実測）

F3 はサーバ API を実装しない。以下は `public/js/pages/admin*.js`（admin.js / admin-common.js / admin-users.js / admin-masters.js / admin-tasks.js / admin-audit.js / admin-settings.js）が**実際に送る body / クエリと読むキー**。
B3 節（/admin）と B1 節（/admin/approval-tasks、/approvals/:taskId/*）の実形に合わせて実装し、`startServer({ port: 0, seedSamples: false })` + 最小 DOM シムで 25 手順を通して確認した（scratchpad の `f3-smoke.mjs`）。**B3 / B1 節と矛盾する点は無い**。下記のキー一覧は応答から `Object.keys()` で実測した順序。

### 画面 → API 対応

| 画面 | 呼ぶ API | 送る body / クエリ | 読むキー |
|---|---|---|---|
| `#/admin/users` 一覧 | `GET /admin/users` | `q`, `department_id`, `role`, `is_active`（'' = 全件。無効ユーザーも表示）, `limit=50`, `offset` | `items[].{id, login_id, name, email, department_id, department_name, is_active, must_change_password, delegate_user_id, delegate_user_name, delegate_from, delegate_to, roles[], is_manager_of[]}`, `total` |
| ユーザー作成 | `POST /admin/users` | `{ login_id, name, email\|null, department_id\|null, roles: [code], is_active: 0\|1, delegate_user_id\|null, delegate_from\|null, delegate_to\|null, password? }`（password は入力時のみ） | `initial_password`（**この応答でのみ。1 回だけ表示するモーダル**）, `password_generated`, `login_id`, `name`, `warnings[].message` |
| ユーザー編集 | `PUT /admin/users/:id` | 上と同じキー（password は送らない） | `affected_tasks[].{task_id, report_id, report_no, title, round, seq, step_name, mode, is_current, remaining_active_candidates}`（無効化時のみ非空 → 警告モーダル。`remaining_active_candidates=0` は「代理承認で処理」+ `#/admin/approval-tasks` リンク）, `warnings` |
| 無効化 / 有効化 | `PUT /admin/users/:id` | `{ is_active: 0 }` / `{ is_active: 1 }` | 同上。409 `LAST_ADMIN` → `e.message` をダイアログ表示（編集モーダル内ならフォーム先頭に表示）。409 `IN_USE` → `details` を「参照している定義」として表示 |
| パスワード初期化 | `POST /admin/users/:id/reset-password` | `{}`（サーバ生成に任せる） | `new_password`（**この応答でのみ**）, `password_generated`, `login_id`, `name`, `must_change_password` |
| `#/admin/departments` `accounts` `tax-codes` `categories` `payment-methods` `roles` 一覧 | `GET /admin/<path>` | `q`, `is_active`（roles 以外）, `kind`（accounts のみ）, `limit=50`, `offset` | B3 節の各行の全キー（下表の列で使うもの）+ `total` |
| 作成 / 編集 | `POST /admin/<path>` / `PUT /admin/<path>/:pk` | 下記「マスタ別の送信 body」 | 応答の `warnings[].message`（トースト）。422 `details[].path` を項目へ |
| 無効化 / 有効化 | `PUT /admin/<path>/:pk` | `{ is_active: 0\|1 }` | `warnings`。409 `IN_USE` → `details` 表示 |
| 削除 | `DELETE /admin/<path>/:pk` | — | 200 `{ deleted: 1, table, id\|code, code, name }`。409 `IN_USE` → `details` 表示 + 「無効化する」（`PUT {is_active:0}`。is_active のあるマスタで有効行のみ） |
| `#/admin/approval-tasks` | `GET /admin/approval-tasks` | `status=PENDING`, `all=1`（チェック時のみ）, `limit=50`, `offset` | `items[].{task_id, report_id, report_no, title, applicant_name, department_name, total_amount, submitted_at, days_elapsed, round, is_resubmit, seq, total_steps, step_name, mode, is_current, candidates[].{user_id, name, login_id, is_active, is_delegate, acted_at, action}, candidate_count, acted_count, warnings[].{code, message}}`, `total`。操作ボタンは `is_current=1` の行のみ |
| 代理承認 / 却下 / 差戻し | `POST /approvals/:taskId/approve\|reject\|return` | `{ comment（必須。クライアントでも検査）, on_behalf_of_user_id（候補者 select から。必須） }` | 成功後は一覧を再取得（応答の申請詳細は使わない）。403 → 被代理者欄にエラー、409 `STATE_CHANGED` → モーダルを閉じて一覧再取得（トーストは api.js） |
| `#/admin/audit` | `GET /admin/audit-logs` | `from`, `to`, `user_id`, `action`（単一コード）, `target_type`, `target_id`, `q`, `limit=50`, `offset` | `items[].{id, user_id, user_login_id, user_name, ip, action, target_type, target_id, detail（パース済み。<details> で折り畳み）, created_at}`, `total`。ユーザー選択肢は `GET /admin/users?limit=500`（無効ユーザーも含めるため） |
| `#/admin/settings`（`#/admin/backup` も同じ画面） | `GET /admin/settings` → `PUT /admin/settings` | PUT は 5 キーすべて `{ company_name, tax_rounding, fiscal_year_start_month（整数）, small_amount_special: 0\|1, show_demo_hint: 0\|1 }` を送る（サーバが差分のみ更新） | `changed[]`（空なら「変更はありません」）。変更後 `refreshMasters()`、`company_name` 変更時は `refreshUser()` でヘッダ更新 |
| バックアップ | `POST /admin/backup` | `{}` | `file_name`, `path`, `size_bytes`, `created_at` |

### マスタ別の送信 body（POST。PUT は code-PK マスタ（accounts / tax-codes / roles）では `code` を送らない）

```jsonc
// departments
{ "code": "QA", "name": "品質保証部", "parent_id": 1, "manager_user_id": 9, "sort_order": 0, "is_active": 1 }        // parent_id / manager_user_id は null 可
// accounts
{ "code": "6200", "name": "研修費", "kind": "EXPENSE", "sort_order": 0, "is_active": 1 }
// tax-codes
{ "code": "T05", "name": "課税仕入5%", "rate": 5, "deductible_rate": 80, "tax_account_code": null, "valid_from": null, "valid_to": null, "sort_order": 0, "is_active": 1 }
// categories
{ "code": "TRAINING", "name": "研修費", "account_code": "6200", "default_tax_code": "T10", "sort_order": 0, "is_active": 1 }
// payment-methods
{ "code": "TRANSFER", "name": "振込（会社払い）", "credit_account_code": "2110", "settlement_type": "EXTERNAL", "sort_order": 0, "is_active": 1 }
// roles（PUT は { "name" } のみ）
{ "code": "AUDITOR", "name": "監査役" }
```

- 表示順が空欄のときは `0` を送る（サーバは `sort_order` に null を受け付けない）。メールアドレス・日付の空欄は `null`。
- 422 は `details[].path` が `login_id` / `code` / `credit_account_code` / `roles[0]`（→ 複合フィールド「ロール」に表示）等で返り、`createForm.setErrors` で項目に出る（実測: 重複 code「既に使われています」、必須欠落「…は必須です」）。

### 実測した 409 IN_USE の details（`DELETE /admin/departments/<開発部>`。FK 参照と JSON 参照が混在）

```jsonc
[ { "table": "users", "column": "department_id", "label": "ユーザー（所属部門）", "count": 2 },
  { "table": "expense_reports", "column": "department_id", "label": "申請（申請部門）", "count": 1 },
  { "table": "expense_lines", "column": "department_id", "label": "申請明細（負担部門）", "count": 1 },
  { "table": "approval_routes", "id": 2, "code": "R_DEV", "name": "開発部", "path": "condition_json.department_ids[0]" } ]
// システムロール: [ { "table": "roles", "code": "ACCOUNTING", "name": "経理", "reason": "SYSTEM_ROLE" } ]
```

画面は `count` があれば「ラベル: n 件」、`path` があれば「承認ルート R_DEV 開発部（condition_json.department_ids[0]）」として表示し、承認ルート／仕訳テンプレートは `#/admin/routes?id=<id>` / `#/admin/templates?id=<id>` へリンクする。

### 改訂履歴（F3）

- 2026-09-05 初版（scratchpad の f3-smoke.mjs = 最小 DOM シム + in-process サーバで 25 手順: users CRUD・初期パスワード表示・affected_tasks・LAST_ADMIN・パスワード初期化 / approval-tasks 代理承認・409・代理差戻し / departments・accounts・tax-codes・categories・payment-methods・roles の CRUD と IN_USE / settings 保存と監査 / backup / audit 絞り込み）。


---

## F2 承認・経理画面 — 画面が呼ぶ API と送信形（2026-09-05 追記。in-process 起動 + ヘッドレス Edge で実測）

F2 はサーバ API を実装しない。以下は `public/js/pages/approvals.js` / `accounting.js` / `accounting-journal.js` / `accounting-shared.js` が
**実際に呼ぶ API・送るボディ・読むキー**。応答形は B1 節・B2 節のとおりで、読み替えは不要だった。

### 呼び出し一覧（読むキー）

| 画面 | API | 読むキー |
|---|---|---|
| `#/approvals`（承認待ち） | `GET /approvals/inbox` | `items[]`: task_id, report_id, report_no, title, applicant_name, department_name, total_amount, submitted_at, round, is_resubmit, step_name, seq, total_steps, mode, acted_count, candidate_count, is_delegate, days_elapsed |
| 〃 クイック操作 | `POST /approvals/:task_id/approve` / `reject` / `return` body `{}` または `{ "comment": "…" }` | 応答（申請詳細）の status, round, current_step, current_step_name（トースト文言用）。409 STATE_CHANGED は api.js のトースト + 再読込 |
| `#/approvals?tab=history&offset=` | `GET /approvals/history?limit=50&offset=` | items[], total, limit, offset。items: acted_at, action, on_behalf, on_behalf_of_name, report_id, report_no, round, title, applicant_name, department_name, total_amount, step_name, report_status, comment |
| `#/accounting`（全タブ） | `GET /journals/pending-reports?limit=500` | items[].kind（journal / payment）でタブ件数と行を振り分け。id, report_no, title, status, applicant_name, department_name, total_amount, requires_payment, reimburse_amount, decided_at, journalized_at, days_elapsed, draft_entry_id, event |
| 仕訳作成モーダル | テンプレート一覧（下記）→ `POST /journals/preview` `{ report_id, template_id, entry_date? }` → `POST /journals/generate`（同ボディ） | preview: entry.entry_date / entry_date_source / description, lines[], totals{debit,credit,difference}, warnings[]。422 JOURNAL_UNBALANCED / NO_TARGET_LINES / TAX_ACCOUNT_MISSING は details（hints, breakdown, uncovered_lines, lines, total_debit, total_credit, difference, rule_seq, tax_code, line_seqs）を描画し `handled=true`。409 JOURNAL_DRAFT_EXISTS は details.entry_id へのリンク |
| `#/accounting?tab=journals&status=&event=&from=&to=&q=&offset=` | `GET /journals?…&limit=50` | items[]: id, entry_no, entry_date, kind, event, status, report_no, title, applicant_name, total_debit, total_credit, line_count, template_code, reversal_of_id, description。total |
| `#/accounting?tab=export` | `GET /journals?status=CONFIRMED,EXPORTED&from&to&limit=1`（件数）→ `api.download('/journals/exports', { from, to, status: [選択した CONFIRMED / EXPORTED], mark_exported: boolean })` | 件数は事前 GET の total（`X-Export-Count` は api.download からは読めない） |
| `#/accounting/journals/:id` | `GET /journals/:id` | id, entry_no, event, kind, status, entry_date, description, version, report_id, report{report_no,title,applicant_name,department_name,department_id,status,total_amount,requires_payment,reimburse_amount}, template{code,name}, lines[], totals, created_by_name/created_at, confirmed_by_name/confirmed_at, exported_at, cancelled_by_name/cancelled_at/cancel_reason, reversal_of{id,entry_no,status}, reversed_by{…} |
| 〃 保存 | `PUT /journals/:id` | 下記の送信形。応答で version と lines を置き換える |
| 〃 確定 / 確定取消 / 反対仕訳 / 破棄 | `POST …/confirm {version}` / `POST …/cancel {version, reason}` / `POST …/reverse {version, entry_date, reason}` / `DELETE /journals/:id` body `{version}` | 応答の report.status で遷移先をトースト表示。反対仕訳は応答の id へ遷移 |

### PUT /journals/:id に画面が送る形（全行置換）

```jsonc
{ "version": 3, "entry_date": "2026-09-05", "description": "経費精算 EXP-2026-00001 山田 花子",
  "lines": [ { "side": "DR", "account_code": "6110", "department_id": 2, "partner_user_id": null, "partner_name": null,
               "tax_code": "T10", "tax_calc_kind": "SEPARATE",   // 税区分なしの行は tax_calc_kind "NA"・tax_amount 0 を送る（1310 行の NA も保持される。実測）
               "tax_amount": 0, "amount": 9091, "description": "旅費交通費", "source_line_ids": [1] } ] }
```

- 422 の `lines[0].amount` は `ApiError.fieldErrors()` で `lines.0.amount` になり、該当セルの `setError` に振り分ける（実測）。`entry_date` / `description` はヘッダ項目へ。
- 相手先: ユーザー select を選ぶと `partner_user_id` + 氏名を `partner_name` に転記。自由入力だけなら `partner_user_id: null, partner_name: "…"`。

### 仕訳テンプレート一覧の取得（`accounting-shared.js` の `loadTemplates(app, event)`）

経理（ACCOUNTING のみ）で参照できる API が無いため次の順に試す。1 と 2 は未提供（実測: `/journals/templates` は `:id` ルートに吸われて 404、`/masters` に無い）。
INTEGRATION_NOTES.md の F2 節に追加依頼を記載。

1. `app.masters.journal_templates`（GET /masters に配列があれば）
2. `GET /journals/templates?event=APPROVAL|PAYMENT` → `{ items: [...] }` または配列
3. `GET /admin/journal-templates?event=&is_active=1&limit=500`（ログインユーザーが ADMIN も持つときのみ。実測 200）

読むキー: `id, code, name, event, tax_mode, entry_date_source, is_default, is_active`。event 一致かつ有効のみを既定（is_default=1）先頭で並べ、計上日入力は `entry_date_source === 'TODAY'`（PAYMENT は常に TODAY 扱い）のときだけ有効化する。

### 実測メモ

- `GET /approvals/inbox` は `{ items, total }`（limit/offset 無し。全件）。`days_elapsed` は number。
- approve の応答で `status === 'APPROVED'` なら「すべてのステップが完了」、`PENDING` かつ `current_step === 元の seq` なら ALL の完了待ち。
- `GET /journals/pending-reports` の `kind` は `journal` / `payment`、`event` は `APPROVAL` / `PAYMENT`。支払待ちは REIMBURSE 明細がある JOURNALIZED のみ（ADV のみの申請は確定と同時に PAID になり出ない。実測）。
- `DELETE /journals/:id` は 204（`api.del` は null）。`{version}` を送ると不一致は 409。
- `POST /journals/exports` は 0 件でも 200（ヘッダ行のみ）。画面は事前に件数を確認し 0 件なら確認ダイアログを出す。


---

## F4 設計画面 — 画面が呼ぶ API と送受信の実形（2026-09-05 追記。in-process 起動 + ヘッドレス Edge で実測）

F4 はサーバ API を実装しない。以下は `public/js/pages/admin-routes.js` / `admin-templates.js`（共通部品 `admin-design-shared.js`）が
**実際に送るボディ・読むキー**。応答形は B3 節（approval-routes / journal-templates）・B1 節（ルートテスト）・B2 節（preview）のとおりで、読み替えは不要だった。

### 画面 → API 対応

| 画面 | API | 送る body / クエリ | 読むキー |
|---|---|---|---|
| `#/admin/routes` 一覧 | `GET /admin/approval-routes` | `limit=500`, `is_active`（''/1/0）, `q` | `items[].{id, code, name, priority, is_default, is_active, condition_json(オブジェクト), steps_json(配列), report_count, updated_at}` |
| 〃 無効化 / 有効化 | `PUT /admin/approval-routes/:id` | `{ "is_active": 0 \| 1 }` | `is_active`, `warnings[].message`（トースト）。422（無効定義の再有効化）は message をトースト |
| `#/admin/routes/:id` 編集 | `GET /admin/approval-routes/:id` + `GET /admin/approval-routes?limit=500`（priority 重複警告・shadow 判定用に `validateRoute` の `masters.approval_routes` へ渡す） | — | 詳細形の全キー。`condition_json` の 7 キー（null = 条件なし）、`steps_json[]` の 9 キー |
| 〃 保存 | `POST /admin/approval-routes`（新規）/ `PUT /admin/approval-routes/:id`（既存。全キー送信） | 下記「ルート保存ボディ」 | `id`（新規は `#/admin/routes/:id` へ）, 詳細形（画面状態を応答で置換）, `warnings[]`。422 `details[].path`（`code` / `condition_json.max_amount` / `steps_json[0].approver_ref` …）を該当欄へ |
| 〃 削除 | `DELETE /admin/approval-routes/:id` | — | 200 → 一覧へ。409 `IN_USE` → `message` + `details[]`（`{table,label,count}` / `{table,code,name,path}`）をモーダル表示 |
| 〃 テスト実行 | `POST /admin/approval-routes/test` | 下記「テスト実行ボディ」（`route` に未保存定義） | `matched_route.{id,code,name,priority}`, `by_default`, `shadowed_by[].{code,name,priority}`, `steps[].{seq, step_name, approver_type, mode, status(PENDING\|SKIPPED\|ERROR), skip_reason, candidates[].{name,is_active,is_delegate}}`, `warnings[].{code,path,message}`, `errors[].{code,message}`, `subject.{applicant_name,total_amount,department_id,category_ids,payment_method_ids,applicant_role_codes,submit_date}`。422 の `details[].field` は `route.` 接頭辞を外して欄へ（`applicant_id` / `amount` はテスト欄へ） |
| `#/admin/templates` 一覧 | `GET /admin/journal-templates` | `limit=500`, `event`（''/APPROVAL/PAYMENT）, `is_active`, `q` | `items[].{id, code, name, event, tax_mode, entry_date_source, lines_json(配列), is_default, is_active, entry_count, updated_at}` |
| 〃 無効化 / 有効化 | `PUT /admin/journal-templates/:id` | `{ "is_active": 0 \| 1 }` | 同上 |
| `#/admin/templates/:id` 編集 | `GET /admin/journal-templates/:id` | — | 詳細形の全キー（`lines_json[]` は 13 キーの完全形） |
| 〃 保存 | `POST /admin/journal-templates` / `PUT /admin/journal-templates/:id` | 下記「テンプレート保存ボディ」 | `id`, 詳細形, `warnings[]`。422 `details[].path`（`entry_date_source` / `lines_json[1].amount_source` / `lines_json[0].filter.category_ids[0]` …）を該当行・欄へ |
| 〃 削除 | `DELETE /admin/journal-templates/:id` | — | 200 / 409 `IN_USE`（同上） |
| 〃 プレビュー対象の申請 | `GET /reports` | `scope=all`, `status=APPROVED,JOURNALIZED,PAID`（チェックで省略 = 全状態）, `limit=200` | `items[].{id, report_no, title, applicant_name, total_amount, status}`（select の表示: `EXP-2026-00001 展示会出張（山田 花子 / 15,000 円 / 承認済）`） |
| 〃 プレビュー | `POST /journals/preview` | 下記「プレビューボディ」（`template` に未保存定義。`entry_date` は計上日基準 TODAY / PAYMENT のときだけ） | `report.{report_no,title,applicant_name,status,requires_payment,reimburse_amount}`, `entry.{entry_date,entry_date_source,description}`, `lines[]`（seq, rule_seq, side, account_code, account_name, department_name, partner_name, tax_code, tax_rate, tax_amount, tax_calc_kind, amount, description, source_line_seqs）, `totals.{debit,credit,difference}`, `warnings[].{path,message}`。422: `VALIDATION` は `details[].path` の `template.` を外して欄へ、`report_id` は申請欄へ。`JOURNAL_UNBALANCED` / `NO_TARGET_LINES` / `TAX_ACCOUNT_MISSING` は `details.{hints, breakdown, uncovered_lines, lines, total_debit, total_credit, difference, rule_seq, tax_code, line_seqs}` を下部カードに描画 |

### ルート保存ボディ（POST / PUT 共通。画面は常に全キーを送る。`validateRoute` を通した後の値）

```jsonc
{ "code": "R_TEST_F4", "name": "標準（複製）", "priority": 20, "is_default": 0, "is_active": 1, "description": "既定ルート。部門長 → 経理",
  "condition_json": { "min_amount": null, "max_amount": null, "department_ids": null, "category_ids": [1], "payment_method_ids": null, "applicant_role_codes": null, "applicant_user_ids": null },   // 空の複数選択は null（条件なし）
  "steps_json": [
    { "seq": 1, "name": "部門長承認", "approver_type": "DEPT_MANAGER", "approver_ref": null, "mode": "ANY", "min_amount": null, "self_action": "ESCALATE", "on_empty": "SKIP", "skip_if_same_approver": 0 },
    { "seq": 2, "name": "経理確認", "approver_type": "ROLE", "approver_ref": "ACCOUNTING", "mode": "ANY", "min_amount": null, "self_action": "SKIP", "on_empty": "ERROR", "skip_if_same_approver": 1 } ] }
```
- `seq` は表の並び順から 1 で振り直す。`approver_type=DEPT_MANAGER` の `approver_ref` は null に正規化。`DEPT_MANAGER_OF` / `USER` は数値 ID、`ROLE` はロールコード文字列。
- 実測: 保存 → 201 `{ id: 5, …, warnings: [{ path: "priority", message: "優先度 20 は有効ルート「R_STD」と重複しています…" }] }`。コード重複 → 422 `details[0].path = "code"`「このルートコードは既に使われています」。

### テスト実行ボディ（POST /admin/approval-routes/test）

```jsonc
{ "applicant_id": 7, "amount": 150000, "category_ids": [], "payment_method_ids": [],            // department_id / submit_date は未入力なら送らない
  "route": { "id": 1, "code": "R_HIGH", "name": "高額申請", "priority": 10, "is_default": 0,      // 新規画面では id を送らない（priority は必ず送る）
             "condition_json": { "min_amount": 100000, "max_amount": null, "department_ids": null, "category_ids": null, "payment_method_ids": null, "applicant_role_codes": null, "applicant_user_ids": null },
             "steps_json": [ /* 保存ボディと同じ完全形 */ ] } }
```
- 実測（R_HIGH・申請者 ito・150,000 = SPEC 10.4 ⑤）: `matched_route.code = "R_HIGH"`, steps の候補者 = 田中 健 → 全員承認 社長 太郎・専務 次郎 → 高橋 誠・鈴木 恵。
- 実測（R_STD を複製した未保存定義・同条件）: `shadowed_by = [R_HIGH(10), R_DEV(12), R_STD(20)]`（同値 20 は id 順で既存が先）→ 画面は「優先度の小さいルート「R_HIGH 高額申請」（優先度 10）が先に一致します」のバナー。

### テンプレート保存ボディ（POST / PUT 共通。`validateTemplate` を通した後の値）

```jsonc
{ "code": "J_TEST_F4", "name": "F4 テスト支払", "event": "PAYMENT", "tax_mode": "EXCLUSIVE", "entry_date_source": "TODAY",
  "description_template": "経費精算 支払 {report_no} {applicant_name}", "is_default": 0, "is_active": 1,
  "lines_json": [
    { "seq": 1, "side": "DR", "account_source": "PAYMENT_METHOD", "account_code": null, "amount_source": "GROSS", "group_by": "PAYMENT_METHOD",
      "filter": { "category_ids": null, "payment_method_ids": null, "tax_codes": null, "settlement_types": ["REIMBURSE"] },   // 全キー空なら filter: null
      "department_source": "APPLICANT", "department_id": null, "tax_code_source": "NONE", "tax_code": null, "partner_source": "APPLICANT", "description_template": "{payment_method_name} 精算" },
    { "seq": 2, "side": "CR", "account_source": "FIXED", "account_code": "1120", "amount_source": "GROSS", "group_by": "REPORT",
      "filter": { "category_ids": null, "payment_method_ids": null, "tax_codes": null, "settlement_types": ["REIMBURSE"] },
      "department_source": "APPLICANT", "department_id": null, "tax_code_source": "NONE", "tax_code": null, "partner_source": "NONE", "description_template": "{applicant_name} 振込" } ] }
```
- `account_code` / `department_id` / `tax_code` は対応する `*_source` が `FIXED` のときだけ値を送り、他は null。`event=PAYMENT` にすると画面が `entry_date_source` を `TODAY` に固定する。

### プレビューボディ（POST /journals/preview）と実測結果

```jsonc
{ "report_id": 1, "template": { "code": "J_STD", "name": "標準（税抜経理）", "event": "APPROVAL", "tax_mode": "EXCLUSIVE", "entry_date_source": "APPROVED_AT",
                                "description_template": "経費精算 {report_no} {applicant_name}", "lines_json": [ /* 保存ボディと同じ完全形 */ ] } }   // entry_date は TODAY / PAYMENT のときだけ付ける
```
- 実測（J_STD × 展示会出張 = SPEC 7.2 の明細 旅費交通費 10,000 T10 + 会議費 5,000 T10・立替払い）: `lines` = ①DR 6110 旅費交通費 9,091 T10 別記 ②DR 6140 会議費 4,546 T10 別記 ③DR 1310 仮払消費税 1,363 対象外（元明細 1,2）④CR 2110 未払金 15,000 相手先 山田 花子、`totals = { debit: 15000, credit: 15000, difference: 0 }`。7.2 の例と一致。
- 実測（仮払消費税の行を外した J_STD）: 422 `JOURNAL_UNBALANCED`、`details.total_debit = 13637`, `total_credit = 15000`, `difference = -1363`, `hints[0]`「全明細が両側で採用されています。amount_source の組合せ（GROSS = NET + TAX）が DR と CR で揃っているか確認してください」, `breakdown` 6 行。画面は右ペインに要約、下部「プレビュー結果」カードにヒント・内訳・生成行・合計を表示。
- 実測（J_PAY × ADV のみの申請）: 422 `NO_TARGET_LINES`（filter の settlement_types=REIMBURSE に該当明細なし）。

### 改訂履歴（F4）

- 2026-09-05 初版（scratchpad の f4-browser.mjs = in-process サーバ + f2-fixtures + ヘッドレス Edge で 一覧 / 編集 / テスト実行 / 保存 422 / JSON 反映 / 複製 / 無効化 / 削除 / プレビュー（一致・不一致）/ フィルタモーダル / 雛形 / 権限なし を実行。JS 例外 0 件。表の横幅は左ペイン 766px・右ペイン 348px に収まることを scrollWidth で確認）。

---

## I0 統合 — 追加 API とサンプルデータ投入後の実応答（2026-09-05 追記。in-process 起動して実測）

### GET /api/journals/templates?event=&is_active=（ACCOUNTING / ADMIN。I0 追加。F2 の INTEGRATION_NOTES F2-1 への対応）

- `src/api/journals.js` に `/api/journals/:id` より前に登録。`src/services/journals.js` の `templates(ctx, query)`。
- クエリ: `event`（`APPROVAL` / `PAYMENT`。省略時は全件）、`is_active`（省略時 `1` = 有効のみ。`0` / `all` 可）。不正な event は 422 `VALIDATION`（details `[{path:'event', field:'event', message}]`）。
- 並び: `event, is_default DESC, code`（既定テンプレートが先頭）。`lines_json` はパース済み配列（既定値補完済みの完全形）。
- 一般ユーザーは 403 `FORBIDDEN`（`ACCESS_DENIED` 監査）。F2 の `accounting-shared.js loadTemplates()` は `items` 配列をそのまま読む。

```json
GET /api/journals/templates?event=PAYMENT → 200
{
  "items": [
    {
      "id": 4, "code": "J_PAY", "name": "支払（振込）", "event": "PAYMENT", "tax_mode": "INCLUSIVE", "entry_date_source": "TODAY",
      "description_template": "経費精算 支払 {report_no} {applicant_name}",
      "lines_json": [
        { "seq": 1, "side": "DR", "account_source": "PAYMENT_METHOD", "account_code": null, "amount_source": "GROSS", "group_by": "PAYMENT_METHOD",
          "filter": { "category_ids": null, "payment_method_ids": null, "tax_codes": null, "settlement_types": ["REIMBURSE"] },
          "department_source": "APPLICANT", "department_id": null, "tax_code_source": "NONE", "tax_code": null, "partner_source": "APPLICANT",
          "description_template": "{payment_method_name} 精算" },
        { "seq": 2, "side": "CR", "account_source": "FIXED", "account_code": "1120", "amount_source": "GROSS", "group_by": "REPORT",
          "filter": { "category_ids": null, "payment_method_ids": null, "tax_codes": null, "settlement_types": ["REIMBURSE"] },
          "department_source": "APPLICANT", "department_id": null, "tax_code_source": "NONE", "tax_code": null, "partner_source": "NONE",
          "description_template": "経費精算 振込" }
      ],
      "is_default": 1, "is_active": 1, "updated_at": "2026-09-05T17:46:44+09:00"
    }
  ],
  "total": 1
}
```

`GET /api/journals/templates?event=APPROVAL` の `items[].code` は `["J_STD"(is_default 1), "J_INC", "J_LINE"]` の順。

### サンプル申請投入後（seedSamples）に各 API が返す値の要点（tests/seed-samples.test.js で固定）

| API | 実測 |
|---|---|
| `GET /api/dashboard`（yamada） | `action_required: {RETURNED:1, WITHDRAWN:0, DRAFT:1}`、`my_reports.by_status.PENDING: 2`、`approvals.pending: 0`、`accounting: null` |
| `GET /api/dashboard`（takahashi） | `accounting: {awaiting_journal: 2, awaiting_payment: 1, draft_journals: 1}` |
| `GET /api/approvals/inbox`（sato） | 2 件: 展示会出張 / 個人タクシー利用（いずれも `step_name: '部門長承認'`） |
| `GET /api/approvals/inbox`（senmu） | 1 件: 検証機材購入 `{step_name:'役員承認', mode:'ALL', acted_count:1, candidate_count:2, days_elapsed:2〜3}` |
| `GET /api/approvals/inbox`（takahashi） | 1 件: 事務用品 `{step_name:'部門長承認'}`（SPEC 10.3 は v1.2 でこの値に修正） |
| `GET /api/journals/pending-reports?kind=journal` | 決算説明会会場費（`draft_entry_id: 3`）、営業部懇親会（`draft_entry_id: null`）の順（decided_at 昇順） |
| `GET /api/journals/pending-reports?kind=payment` | 開発合宿交通費 `{requires_payment:1, reimburse_amount:42000}` |
| `GET /api/admin/approval-tasks?status=PENDING` | `total: 5`（展示会出張 / 検証機材購入 / 事務用品 / 個人タクシー利用 / 役員会議費） |
| `GET /api/reports/3`（yamada） | `status:'RETURNED'`、`latest_return: {comment:'日付が領収書と不一致', actor_name:'佐藤 一郎', step_name:'部門長承認', …}`、lines の tax_code は `T08`(240) / `T10`(490) |
| `GET /api/reports/10` | `status:'PAID'`、`journalized_at === paid_at`、history 末尾 `JOURNALIZE` → `AUTO_PAID` |
| `journal_entries` | `JE-2026-00001`（#10 APPROVAL CONFIRMED 30,000）/ `JE-2026-00002`（#5 APPROVAL CONFIRMED 42,000）/ `(下書き #3)`（#9 DRAFT 55,000） |
| `report_no` | 提出の時系列順に `EXP-2026-00001`（#10）〜 `EXP-2026-00011`（#11）。#1 は未採番 |

### 10.4 ウォークスルー中の実応答（tests/e2e.test.js で固定）

- ① `POST /reports/3/submit {version, comment:'日付修正しました'}` → `status:'PENDING', round:2, current_step:1`、`tasks` に round 1 の 2 件 + round 2 の 2 件、round 2 seq 1 の `candidates:[{name:'佐藤 一郎'}]`、history に `RESUBMIT(comment)`。
- ② sato `GET /approvals/inbox` → 3 件（#3 は `is_resubmit:1, round:2, seq:1, total_steps:2`）。承認後 `current_step_name:'経理確認'`。同タスク再承認 → 409 `STATE_CHANGED`。
- ③ `POST /journals/preview {report_id:3, template_id:J_STD}` → 5 行: DR 6140 3,000 (T08 別記) / DR 6140 4,910 (T10 別記) / DR 1310 240 (T08) / DR 1310 490 (T10) / CR 2110 8,640（相手先 山田 花子）。`totals.difference: 0`。`generate` → 201 DRAFT、`PUT`（lines 全置換）→ version 2、`confirm` → `CONFIRMED`・`entry_no: 'JE-2026-000nn'`・`report.status:'JOURNALIZED'`。
- ④ `POST /journals/generate {template_id:J_PAY, entry_date:today}` → DR 2110 8,640 / CR 1120 8,640。`confirm` → `report.status:'PAID'`。`POST /journals/exports {from:当月1日, to:今日, mark_exported:true}` → `text/csv; charset=utf-8`、先頭 U+FEFF（**注意: ブラウザ / undici の `text()` は BOM を除去して返す。バイト列で確認すること**）、CRLF、20 列、#3 の行は伝票種別 `承認` と `支払` の 2 種、`'=` エスケープ、`X-Export-Count`。
- ⑤ `POST /admin/approval-routes/test {applicant_id: ito, amount: 150000}` → `matched_route.code:'R_HIGH'`、steps: 部門長承認 ANY [田中 健] / 役員承認 ALL [社長 太郎, 専務 次郎] / 経理確認 ANY [高橋 誠, 鈴木 恵]。`GET /admin/audit-logs?action=REPORT_SUBMIT|APPROVE|JOURNAL_CONFIRM|JOURNAL_EXPORT` に各 1 件以上。
