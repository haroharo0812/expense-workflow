# 統合メモ（他担当のファイルに必要な変更。I0 が反映する）

書式: 「ファイル / 必要な変更 / 理由」。自分の所有外ファイルは編集せずここに書く。

---

## F0 フロント基盤 から（2026-09-05）

> **確認済み（同日、B0 の server.js を in-process 起動して実測）**: 下記 1〜4 は B0 が既に実装済みで、F0 側も実形（`{user:{…}}` ラップ / `demo_accounts[].label` / `is_manager_of` / 422 `details[].field`）に対応した。**1〜4 は対応不要**。残るのは 5〜7（B1 / 全 API 担当向け）のみ。静的配信（`/` `/js/app.js` `/styles.css` の MIME・CSP）も確認済み。

### 1. B0: `src/api/auth.js` — `GET /api/auth/config`（公開エンドポイント）の追加 【実装済み・確認済み】
- **必要な変更**: ログイン不要（セッション不要）で `{ company_name, show_demo_hint, demo_accounts: [{ login_id, password, name, department_name, roles }] }` を返す。`X-Requested-With: fetch` 必須・`Cache-Control: no-store` は他 API と同じ。`show_demo_hint=0`（または `config.demoMode=false`）のとき `demo_accounts` は空配列。
- **理由**: SPEC 9 章 `#/login` の「`app_settings.show_demo_hint=1` のときデモアカウント一覧をヒント表示（クリックで転記）」を実現する API が SPEC 8 章に無い（F0 への指示で `GET /api/auth/config` と指定）。`public/js/pages/login.js` は既にこの形で実装済み（取得失敗時はヒント非表示で動く）。形は `docs/dev/API_SHAPES.md` の F0 節。

### 2. B0: `src/api/masters.js` — `GET /api/masters` に含めてほしい項目
- **必要な変更**: `departments[].manager_user_id` と `parent_id`、`users[]` に `{ id, login_id, name, department_id, is_active }`、`settings.company_name` / `settings.show_demo_hint` / `settings.tax_rounding` / `settings.small_amount_special` / `settings.fiscal_year_start_month`。
- **理由**: ヘッダの会社名表示（`store.companyName()`）、アカウント画面の「部門長である部門」導出（`store.managedDepartments()`）、部門階層表示（`store.departmentPath()`）、委任先名の解決（`store.userName()`）に使う。無くても落ちないが表示が「—」になる。

### 3. B0: `GET /api/auth/me` / `POST /api/auth/login` の応答項目
- **必要な変更**: `roles` はコード配列（`["ACCOUNTING"]`）、`must_change_password` を含める。可能なら `department_name`、`delegate_user_id / delegate_user_name / delegate_from / delegate_to`、`manager_of: [{ id, name }]` も含める（SPEC 8 章「自分の情報（ロール、部門、部門長かどうか、must_change_password）」）。
- **理由**: `app.js` のナビ出し分け（`store.hasRole`）と `must_change_password` ガード、`account.js` の自分の情報表示。`roles` が `[{code,name}]` でも `store.normalizeUser` が吸収する。

### 4. B0: 429 LOCKED の応答
- **必要な変更**: `Retry-After` ヘッダ（秒）に加え、`error.details.retry_after_sec`（または `error.retry_after_sec`）を返す。
- **理由**: `login.js` のロック秒読み表示。ヘッダだけでも動くが、両方あると確実。

### 5. B1: `GET /api/dashboard` の形
- **必要な変更**: F0 への指示にある形（`action_required / my_reports.by_status / my_reports.recent[5] / approvals.pending / accounting|null`）に固定。`recent[].report_no` は DRAFT なら null、`current_step_name` は PENDING 以外 null。
- **理由**: `dashboard.js` はこの形で実装・モック検証済み。

### 6. B1: `GET /api/reports/:id` の `tasks[]` に含めてほしい項目（ステッパー用）
- **必要な変更**: 各タスクに `seq, step_name, status, skip_reason, mode, round, candidates:[{ user_id, name, is_active, is_delegate, acted_at, action }], acted_by, acted_by_name, acted_at, comment, on_behalf, on_behalf_of_name`。履歴 `history[]` にも `actor_name / on_behalf_of_name` を含める。
- **理由**: `ui.stepper()` / `ui.actorLabel()` がこれらの名前を読む（SPEC 6.6 の `candidates` 形 + 表示用の名前スナップショット）。無い項目は無視されるが、代理表示「山田（代理: 管理者）」には `on_behalf_of_name` が要る。

### 7. 全 API 担当: 422 `details` の形
- **必要な変更**: `[{ path: 'title', message: '…' }]` で統一。明細行は `lines[1].amount` 形式（0 始まりの添字）。
- **理由**: `createForm.setErrors()` / `ApiError.fieldErrors()` が `path`（代替 `field` / `name`）で項目に紐付ける。

### 8. B0: CSP の確認（変更不要）
- **必要な変更**: なし。CSP は SPEC 11.5 のとおり `img-src 'self' data:` のままでよい。
- **理由**: `public/index.html` の `<link rel="icon" href="data:image/svg+xml,…">` が data: URL のため、`data:` の許可が前提。

### 9. B0/I0: `docs/dev/` ディレクトリ
- F0 が `docs/dev/FRONTEND_CONVENTIONS.md` / `API_SHAPES.md` / `INTEGRATION_NOTES.md` を作成した（後者 2 つは追記専用）。


---

## B2 仕訳 から（2026-09-05）

実装済み: `src/engines/journal.js` / `src/services/journals.js` / `src/api/journals.js` / `public/js/shared/validate-template.mjs`（本実装）/ `tests/journal-engine.test.js`（40 件）/ `tests/journals-api.test.js`（15 件）。応答形は `API_SHAPES.md` の B2 節。
他担当のファイルは編集していない。以下は「使ってほしい関数」と「必要なら反映してほしい変更」。

### 1. B1: `GET /api/reports/:id` の `requires_payment` / `reimburse_amount` と `journals[]`
- **必要な変更**: `import { paymentInfo, list as listJournals } from '../services/journals.js'` を使い、詳細に `requires_payment`（0/1）・`reimburse_amount` と、`journals: listJournals(ctx, { report_id: id, limit: 50 }).items`（または `db.all('SELECT id, entry_no, event, status, entry_date, total_debit FROM journal_entries WHERE report_id = ? ORDER BY id')`）を含める。
- **理由**: SPEC 5 章「`GET /reports/:id` と経理画面に `requires_payment` / `reimburse_amount` として表示」、9 章 申請詳細の「仕訳（あれば。状態と番号）」。判定ロジックを 1 か所（`paymentInfo`）に寄せる。

### 2. B1: `GET /api/dashboard` の `accounting` 件数
- **必要な変更**: `awaiting_journal` = `expense_reports.status='APPROVED'` の件数、`awaiting_payment` = `status='JOURNALIZED'` かつ REIMBURSE 明細ありの件数（`pendingReports(ctx, { kind: 'payment', limit: 500 }).total` でも可）、`draft_journals` = `journal_entries.status='DRAFT'` の件数。
- **理由**: 経理タブの件数とダッシュボードのカードを同じ定義にする（`#/accounting` は `pending-reports` を使う）。

### 3. B3: `POST/PUT /api/admin/journal-templates` の検証と保存形
- **必要な変更**: 保存前に `validateTemplate(template, loadMasters(db))` を通し、`errors` があれば 422（`details` は `errors` をそのまま `[{path, message}]`）。`errors[].code === 'PAYLOAD_TOO_LARGE'`（lines_json 64 KB 超）のときは 413。`lines_json` は `JSON.stringify(rules.map(completeLineRule))` で既定値を明示保存（`completeLineRule` は `public/js/shared/validate-template.mjs` から import。`src/seed.js` の同名関数と同じ規則）。`warnings` は応答に含めて画面に出す。
- **補足**: `event=PAYMENT` は `entry_date_source=TODAY` 以外をエラーにしている（SPEC 7.1「PAYMENT は TODAY 固定」）。テンプレートの無効化（`is_active=0`）は DRAFT 仕訳の再生成に影響しない（生成時に `is_active=1` を要求するのは新規生成のみ）。
- **理由**: SPEC 8.1「validateTemplate を通した検証済みオブジェクトを再 JSON.stringify して保存」。

### 4. I0: `src/seed-samples.js` の仕訳系サンプル（#5 / #9 / #10）
- **必要な変更**: 承認が完了した申請に対し `takahashi` の ctx（`{ db, tx: db.tx, user: loadUser(db, takahashiId), ip: 'seed', now }`）で、
  - #5（JOURNALIZED・支払待ち）: `const e = generate(ctx, { report_id, template_id: J_STD.id }); confirm(ctx, e.id, { version: 1 });`
  - #9（DRAFT 仕訳あり）: `generate(ctx, { report_id, template_id: J_STD.id });` のみ
  - #10（ADV のみ → AUTO_PAID）: #5 と同じ 2 行。`requires_payment=0` なので確定と同時に `PAID` になり履歴 `AUTO_PAID` が入る
  `import { generate, confirm } from './services/journals.js'`。`ctx.now` が `journalized_at / paid_at` になるので相対日時はそこで調整する。
- **理由**: SPEC 10.2「投入はエンジン経由（生 INSERT ではなく…同じ関数）」。

### 5. F2（経理画面）への補足
- 仕訳待ち / 支払待ちタブは `GET /journals/pending-reports?kind=journal|payment`。各行の `event` をそのままモーダルの event に使い、`draft_entry_id` があれば「下書きあり」バッジ + `#/accounting/journals/:id` へのリンク。
- プレビューの失敗（`JOURNAL_UNBALANCED` / `NO_TARGET_LINES` / `TAX_ACCOUNT_MISSING`）は **422** で返る。`ApiError.details` に `lines / entry / totals 相当（total_debit / total_credit / difference）/ hints / breakdown / uncovered_lines` が入っているので、`handled=true` にして行表・差額・ヒントを描画できる。
- `POST /journals/exports` の `mark_exported` 既定は true。0 件でも 200（ヘッダのみ）。件数は `X-Export-Count` ヘッダ（`api.download` の戻り値には無いので、必要なら `fetch` で読む）。
- 仕訳詳細の行編集は `PUT /journals/:id` に全行を送る（`seq` はサーバが振り直す。名称スナップショットはサーバが再解決するので `account_code / department_id / tax_code / partner_user_id / partner_name / amount / tax_amount / description` だけでよい）。DELETE は 204（`api.del` は null を返す）。

### 6. F4（テンプレート設計画面）への補足
- 保存前検証は `import { validateTemplate } from '/js/shared/validators.mjs'`（`masters` は `GET /masters`）。`errors[].path` は `lines_json[0].account_code` 形式（0 始まり）。
- 保存前プレビューは `POST /journals/preview` に `{ report_id, template: {event, tax_mode, entry_date_source, description_template, lines_json} }`。定義不正の 422 は `path` が `template.` で始まる（`template.lines_json[0].amount_source`）。
- 列挙値の配列（`ACCOUNT_SOURCES` 等）とプレースホルダ名（`ENTRY_PLACEHOLDERS` / `LINE_PLACEHOLDERS`）は `validate-template.mjs` からも export しているので、ドロップダウンの選択肢に使える（F0 の `constants` と重複してよい）。

### 7. B0（任意・変更不要）
- `public/js/shared/validators.mjs` のバレルは `validateRoute / validateTemplate` のみ再エクスポート。B2 のエンジン・テストは補助関数（`completeLineRule / expandTemplate / 列挙値`）を `validate-template.mjs` から直接 import しているので、バレルの変更は不要。
- `src/seed.js` の `completeLineRule` は `validate-template.mjs` の同名関数と同じ規則。一本化するなら seed.js 側を import に置き換えてよい（B2 は seed.js を触らない）。

### 8. 仕様の解釈で確定させた点（異論があれば I0 で調整）
- 「先頭 + 他N件」の N = 他の値の種類数（明細数ではない）。CSV 20 列目も同じ。
- 行摘要の `{department_name}` = 申請部門（伝票用プレースホルダ）。負担部門は行の `department_*` 列。
- `entry_date` は TODAY 以外では無視（エラーにしない）。
- 反対仕訳は確定取消・再反転不可。`APPROVAL` 仕訳の反対仕訳後は申請が `APPROVED` に戻り、新しい承認仕訳を生成できる（元は `REVERSED` なので `ux_je_active` に抵触しない）。

---

## B1 承認 から（2026-09-05）

### 1. I0: SPEC 10.2 サンプル #8（suzuki 事務用品）は、ルール 6.3 ⑥ を適用すると「経理確認で PENDING」にならない
- **ファイル**: `src/seed-samples.js`（I0）/ `docs/SPEC.md` 10.2・10.3
- **必要な変更**: #8 の期待状態を見直す。エンジン経由で投入すると、R_STD の 1 段目（部門長承認 = takahashi）を takahashi が承認した時点で、2 段目 経理確認の候補は本人 SKIP 後 `{takahashi}` のみ → `skip_if_same_approver=1` により `SKIPPED / SAME_APPROVER` → 申請は **APPROVED** になる（tests/reports-api.test.js「suzuki の自己申請」で確認）。
  「takahashi の承認待ちに #8（経理確認）」を残したいなら、(a) #8 を 1 段目（部門長承認・takahashi 待ち）のまま止める、(b) 経理確認の `skip_if_same_approver` を 0 にする、(c) 期待を「承認済」に改める、のいずれか。
- **理由**: ⑥ は「同 round の前ステップで承認済み」を見る規則なので、提出時（何も承認されていない）には成立し得ず、次ステップへ進む時点で再評価する実装にした（そうしないと機能自体が死ぬ）。この実装と 10.2 #8 の記述が両立しない。

### 2. B3: `src/api/admin.js` に登録しないルート
- **ファイル**: `src/api/admin.js`
- **必要な変更**: `GET /api/admin/approval-tasks` と `POST /api/admin/approval-routes/test` は **B1 が `src/api/approvals.js` に登録済み**（16.3）。B3 側では登録しないこと（先に登録された B1 のルートが勝つが、重複は避ける）。`GET/POST/PUT/DELETE /api/admin/approval-routes(/:id)` は B3。
- **理由**: 二重登録の回避。

### 3. B3: ルート保存時は `validateRoute(route, masters)` の `normalized` を保存する
- **ファイル**: `src/services/admin.js`
- **必要な変更**: `validateRoute` は `{ ok, errors, warnings, normalized: { condition, steps } }` を返す。保存は `JSON.stringify(normalized.condition)` / `JSON.stringify(normalized.steps)`（既定値補完済みの完全形。省略形を DB に残さない）。`errors[].code === 'TOO_LARGE'` は 413 に対応付ける。`masters` に `approval_routes: [{id, code, priority, is_active}]` を足して渡すと priority 重複の警告が出る（`GET /masters` には無いので B3 が付け足す）。`code` / `name` / `priority` も必須として検証している（NOT NULL 列）。
- **理由**: SPEC 6.1「既定値を補完して steps_json に明示保存」「JSON サイズ 64 KB 超は 413」。

### 4. F1 / F2 / F3: 応答形は `docs/dev/API_SHAPES.md` の B1 節を参照
- 422 `details` のキーは `field`（B0 の util に合わせた。F0 の `setErrors` は `path` / `field` の両方を受けるので読み替え不要）。
- 状態を変える API はすべて更新後の申請詳細を返すので、成功後の再取得は不要。
- `preview-route` は失敗しても 200 で `errors[]` に `NO_DEPARTMENT / NO_ROUTE / NO_APPROVER` を返す（提出ボタンの活性判定に使える）。
- `GET /approvals/inbox` の `candidate_count / acted_count` は「有効かつ委任先でない候補者」ベース（ALL の「済 n/m」用）。委任先を含む行数は `total_candidates`。

### 5. 設計上の判断（SPEC の解釈。異論があれば I0 で裁定）
- 6.3 ⑤ で申請者本人を除外するとき、**本人に由来する委任先（本人の delegate_user_id）も併せて除外**する。委任先は本人の承認権を引き継ぐだけで、本人に権利の無い自分の申請には委任先にも権利が無いと解釈した。
- 申請者が「他人の委任先として」だけ候補に含まれる場合は、その行だけ除外し ESCALATE の付け替えは行わない（例: 佐藤が山田に委任中に山田が申請 → 部門長承認は佐藤のまま）。
- ⑥ と ALL 完了の「全員」は委任先（is_delegate=1）を除いた本来の候補者で判定する（6.4 の ALL 完了条件の書き方に合わせた）。
- `on_behalf_of_user_id` で候補者を指定したときの被代理者が委任先行でも受け付ける（候補行であれば可）。
- `expense_reports.current_step` は REJECTED / RETURNED / WITHDRAWN では止まった位置を保持し、APPROVED で NULL にする（ステッパーの強調位置に使える。`current_step_name` は dashboard では PENDING 以外 null）。


---

## B3 管理 から（2026-09-05）

実装済み: `src/refs.js` / `src/services/admin.js` / `src/api/admin.js` / `tests/admin-api.test.js`（36 件）。応答形は `API_SHAPES.md` の B3 節。
他担当のファイルは編集していない。**B0 のファイルに対する変更依頼は無し**（必要な部品は揃っていた）。

### 1. F3（管理マスタ画面）への補足
- DELETE の意味: 参照なし＝物理削除（200 `{deleted:1, …}`）、参照あり＝**409 IN_USE**（削除も無効化もしない）。画面は 409 IN_USE を受けたら `details`（FK 参照 `{table, label, count}` / JSON 参照 `{table, code, name, path}`）を一覧表示し、「無効化する」（`PUT {is_active:0}`）を案内する。users の DELETE は無効化（`PUT {is_active:0}` と同じ応答）で `affected_tasks` と `warnings` が返る（`remaining_active_candidates=0` の行は「代理承認（#/admin/approval-tasks）で処理してください」を表示）。
- PUT で is_active を 0 にするときも、有効ルート／テンプレートが参照していれば 409 IN_USE（SPEC 4.5）。メッセージに「先にルート／テンプレートを無効化または修正」を含めてある。
- 一覧は非有効も返す（`?is_active=1` で有効のみ）。roles に `is_active` は無い（削除のみ）。
- POST / PUT の応答に `warnings: [{path, message}]` が付く（保存は成功している。トースト等で表示）。
- 作成応答の `initial_password` と reset-password の `new_password` は**その応答でのみ**得られる（再取得不可。コピー導線を出す）。
- 422 details は `{path, field, message}` の両キー。設定 PUT の応答には `changed` が付く。監査ログの `detail` はパース済みオブジェクト。
- 削除・無効化の監査 action は `MASTER_DISABLE`（物理削除は detail に `deleted:1`）。監査画面の action 候補は SPEC 8.2 の一覧（`AUDIT_ACTIONS`）。

### 2. F4（設計画面）への補足
- 応答の `condition_json` / `steps_json` / `lines_json` は**パース済み**（JSON 入出力では `JSON.stringify(x, null, 2)` で表示。貼り付けた文字列はそのまま送ってよい＝サーバは文字列も受ける）。
- 保存は省略形でも可。応答には既定値補完済みの完全形が返るので、保存後は画面の状態を応答で置き換える。
- 413（64 KB 超）は code `VALIDATION`、`details[0].path` が `steps_json` / `lines_json`。
- PUT は部分更新（`{is_active:0}` だけ送れる）。無効化だけなら定義が古くても通る（errors は warnings に落ちる）。
- `report_count`（ルート）/ `entry_count`（テンプレート）で削除可否の目安を出せる（> 0 なら DELETE は 409）。
- 保存前テスト（`POST /admin/approval-routes/test`）とプレビュー（`POST /journals/preview`）は B1 / B2 の節を参照。

### 3. B1 / I0 への補足
- `PUT /admin/users/:id` の `affected_tasks[].remaining_active_candidates` は `listAdminTasks` の同名項目と同じ定義（有効かつ未行動の候補者数。無効化するユーザー自身を除く）。
- seed-samples から管理 services を呼ぶ必要はない（マスタは `seed.js`）。追加ユーザーを作る場合は `createUser(ctx, body)`（async。`initial_password` を返す）が使える。
- I0 の e2e ウォークスルー ⑤（管理者が監査ログを確認）は `GET /api/admin/audit-logs?action=REPORT_SUBMIT,APPROVE,JOURNAL_CONFIRM,JOURNAL_EXPORT` で確認できる。

### 4. 仕様の解釈で確定させた点（異論があれば I0 で調整）
- SPEC 8 章「DELETE は参照ありなら無効化のみ」は「参照があれば削除せず 409 IN_USE を返し、無効化は PUT で明示的に行う」と解釈した（黙って無効化に置き換えない。担当指示の「参照あり → 409 IN_USE」に合わせた）。
- SPEC 4.5 の JSON 参照検査は「有効な（is_active=1）ルート・テンプレート」のみ対象。無効化時は JSON 参照だけを見る（FK 参照＝過去データは無効化を妨げない）。
- LAST_ADMIN は SPEC 3 章の 3 ケース（最後の有効 ADMIN の無効化 / ADMIN 剥奪 / 自分自身の無効化）に限定。自分自身の ADMIN 剥奪は他に有効 ADMIN がいれば可。
- ロール変更時のセッション削除で、対象が操作者自身のときは現在のセッションを残す（`ctx.user` は毎リクエスト DB から再構築されるため新ロールは即時反映される）。
- ユーザー作成時は password 指定の有無に関わらず `must_change_password=1`。
- reset-password は当該ユーザーの全セッションを削除する（旧パスワードで開いたセッションを残さない。自分自身なら現セッションは残す）。
- 監査 action は SPEC 8.2 の一覧内に収めるため、物理削除も `MASTER_DISABLE`（detail `deleted:1`）で記録する。
- ルート／テンプレートの「無効化だけ」の PUT は、保存済み定義が何らかの理由で検証に落ちる状態でも通す（無効化は常に可能にする）。再有効化・定義変更は検証を通す。


---

## F1 申請画面 から（2026-09-05）

実装済み: `public/js/pages/reports.js`（ルート集約）/ `reports-list.js`（#/reports）/ `reports-edit.js`（#/reports/new, #/reports/:id/edit）/ `reports-detail.js`（#/reports/:id + 承認操作パネル）/ `reports-common.js`（税額計算・ルートプレビュー→提出フロー・バナー・履歴タイムライン・明細テーブル）。
F0 のファイル（core / app.js / styles.css）・他担当のファイルは編集していない。**styles.css への追加 CSS は不要**（既存クラスのみで構成）。呼ぶ API と送受信の形は `API_SHAPES.md` の F1 節。

### 1. F2（承認画面）: 詳細画面の承認操作パネルの呼び出し方
- 承認待ち一覧の行から **`#/reports/:report_id?task_id=<task_id>`** へ遷移すると、詳細の上部に「承認操作（ステップ名）」カード（コメント欄 + 承認 / 却下 / 差戻し）が出る。却下・差戻しはコメント必須（クライアントでも確認し、サーバ 422 `comment` も欄に表示）。成功後は `#/approvals` へ戻る（トースト「承認しました」等）。
- パネルは「申請 PENDING かつ現 round の現在ステップ（`tasks[].is_current=1`）かつ 自分が未行動の候補者」のときだけ操作可。処理済み・候補外のときは理由と「承認画面へ戻る」リンクを表示する。
- 候補外の ADMIN が開いた場合は被代理者（候補者）の select + コメント必須で代理承認できる（`on_behalf_of_user_id` を送る）。`#/admin/approval-tasks`（F3）からも同じ hash に飛ばせば代理承認の入口になる。
- 承認画面側で独自にコメント入力（`ui.promptText`）→ `POST /approvals/:taskId/<action>` を呼んでもよい（詳細を経由する必要はない）。

### 2. F0（任意・変更不要）: `field.number` の `onChange` は blur 時のみ
- 税額の「手入力かどうか」は `field.number({ onChange })`（change イベント = 確定時）で判定している。`onInput` だと入力途中の空文字で自動計算値に戻してしまうため。F0 側の変更は不要（記録のみ）。

### 3. I0: 動作確認の方法（F1）
- `node --check public/js/pages/reports*.js` と Node からの import（`routes` 4 件）は通る。
- 画面ロジックのスモークテストは scratchpad に置いた `f1-smoke.mjs`（最小 DOM シム `fake-dom.mjs` + `startServer({ port: 0, seedSamples: false })`）で 26 手順（作成→保存→422→提出→取下げ→再提出→差戻し（sato の承認パネル）→取消→複製→削除、一覧の scope=all）を実行し全件成功。プロジェクトの tests/ には入れていない（DOM シムはテスト専用のため。必要なら I0 が `tests/` へ取り込む判断をする）。
- 実ブラウザ（Windows / Chromium）でも `EWF_OPEN_BROWSER=0 EWF_PORT=8791` で起動し、yamada で 作成 → 承認ルート確認モーダル → 提出 → 詳細（ステッパー・履歴・申請情報）、sato で `?task_id=` 付き詳細の承認操作パネルまで CSP 違反・コンソールエラー無しを確認した。

### 4. 仕様の解釈で確定させた点（異論があれば I0 で調整）
- 「提出」ボタンは **保存してから** preview-route → モーダル → submit の順に動く（未保存の変更が提出内容と食い違わないようにするため）。モーダルをキャンセルした場合、新規作成なら作成済みの下書きの編集画面へ移る（「下書きとして保存しました」）。
- 税額欄は常に値を表示する（空欄にしない）。利用者が自動計算値と**異なる**値を入力したときだけ `tax_amount` を送る（= 手入力）。同じ値を入力し直した場合は自動計算扱い（`null` を送る）。「自動に戻す」リンクで手入力を解除できる。
- 適格請求書チェックを外したときの経過措置区分の提案は「設定 + トースト通知」（確認ダイアログは出さない）。日付を変えると有効期間に追従して再提案する。チェックを戻すと経費区分の既定税区分へ戻す。
- 差戻しバナーは `latest_return`（RETURN）を、取下げバナーは `history` の最後の WITHDRAW を使う。却下（REJECTED）にもバナー（複製の案内）を出す。
- 詳細の操作ボタンは `can` のみで出し分け（クライアントで状態を再判定しない）。「削除」は DRAFT の `can.delete=1` のときだけ（SPEC 9 章の固定文言に「削除」は無いが、DELETE /reports/:id の操作名として使用）。
- 一覧の `status` クエリは単一コードを想定（ダッシュボードの要対応・状態カードからの遷移値）。API はカンマ区切りも受けるので、将来タブ化するときはそのまま渡せる。
- 詳細の仕訳カードは `journals` があるか状態が APPROVED / JOURNALIZED / PAID のときだけ表示し、`#/accounting/journals/:id` へのリンクは ACCOUNTING ロールのときだけ出す（SPEC 9 章）。


---

## F3 管理マスタ画面 から（2026-09-05）

実装済み: `public/js/pages/admin.js`（ルート集約）/ `admin-common.js`（一覧の骨組み・IN_USE 表示・warnings 表示）/ `admin-users.js`（#/admin/users）/ `admin-masters.js`（#/admin/departments, accounts, tax-codes, categories, payment-methods, roles を設定オブジェクトから生成）/ `admin-tasks.js`（#/admin/approval-tasks）/ `admin-audit.js`（#/admin/audit）/ `admin-settings.js`（#/admin/settings と #/admin/backup）。
F0 のファイル（core / app.js / styles.css）・他担当のファイルは編集していない。**styles.css への追加 CSS は不要**（既存クラスのみで構成。監査ログの detail は素の `<details>/<summary>` + `.pre .mono`）。呼ぶ API と送受信の形は `API_SHAPES.md` の F3 節。#/admin/routes と #/admin/templates（F4）は触っていない。

### 1. F4（設計画面）: IN_USE 表示からのリンク先
- 409 IN_USE の JSON 参照（`{table:'approval_routes'|'journal_templates', id, code, name, path}`）から **`#/admin/routes?id=<id>` / `#/admin/templates?id=<id>`** へリンクしている。F4 側が `id` クエリで該当定義の編集を開くと導線が繋がる（未対応でも一覧が開くだけで害はない）。

### 2. F1 / F2: 進行中タスクからの遷移
- 一覧の「詳細」は `#/reports/:report_id?task_id=<task_id>`（F1 の承認操作パネル。候補外 ADMIN は F1 側でも代理承認できる）。代理承認そのものは F3 のモーダルから `POST /approvals/:taskId/<action>` を直接呼ぶ（詳細画面を経由しない）。

### 3. I0: 動作確認の方法と未実施事項
- `node --check public/js/pages/admin*.js`、Node からの import（`routes` 11 件: users / departments / accounts / tax-codes / categories / payment-methods / roles / approval-tasks / audit / settings / backup）、`app.js` の import はすべて通る。
- 画面ロジックのスモークテストは scratchpad の `f3-smoke.mjs`（F1 の `fake-dom.mjs` を再利用。`startServer({ port: 0, seedSamples: false })` + B1 の実 API で承認待ち申請 3 件を投入）で 25 手順を実行し全件成功。tests/ には入れていない（DOM シムはテスト専用。取り込むかは I0 判断）。既存 `tests/admin-api.test.js` 36 件も成功のまま。
- **実ブラウザでの目視確認は未実施**（Browser ペインでは JS から設定した Cookie が保持されず、ログインフォームへのパスワード入力は行わない方針のため）。I0 の e2e / 目視で確認してほしい点: 管理メニュー各画面の表示、モーダル（作成/編集・代理承認・パスワード表示・affected_tasks・IN_USE）、フィルタ行（`.form-row` に `field.*` を横並び）の見た目、幅 768px で `.table-wrap` 内に横スクロールが収まること、CSP 違反が Console に出ないこと（`el()` のみ使用・style 属性なし・innerHTML 不使用なので理論上は出ない）。

### 4. 仕様の解釈で確定させた点（異論があれば I0 で調整）
- `#/admin/backup` は設定画面（`#/admin/settings`）と同一ページ（バックアップカードへスクロール）。ナビの ADMIN_MENU は変更不要。
- ユーザー一覧・各マスタ一覧の既定は **無効を含む全件**（`is_active` フィルタで絞る）。無効行は `row-muted` + 打消し表示。
- roles は `is_active` が無いので「無効化」ボタンを出さず、システムロール（is_system=1）には「削除」ボタンも出さない（サーバも 409）。
- code が PK のマスタ（accounts / tax-codes / roles）は編集時に code を読み取り専用表示し、PUT では送らない。表示順の空欄は 0 として送る。
- DELETE の 409 IN_USE は「参照している定義」を一覧表示し、`is_active` のあるマスタで有効行なら「無効化する」（`PUT {is_active:0}`）を同じモーダルに出す。無効化そのものが 409 IN_USE（有効ルート／テンプレートの JSON 参照）のときは参照先へのリンクだけ出す。
- ユーザー無効化の `affected_tasks` はモーダルで一覧表示し、`remaining_active_candidates=0` の行は「代理承認で処理」+ `#/admin/approval-tasks` へのリンク。編集モーダルで is_active を外して保存した場合も同じ表示。
- 409 LAST_ADMIN は行の「無効化」からはダイアログ、編集モーダルからはフォーム先頭に表示。
- 初期パスワード（作成応答の `initial_password`）と初期化後の `new_password` は、読み取り専用 input（選択可）+「コピー」ボタン（`navigator.clipboard` が使えなければ選択して Ctrl+C を案内）で 1 回だけ表示する。
- 代理承認モーダルの被代理者の既定値は「有効かつ委任先でない未行動候補」の先頭。無効ユーザーも選べる（ラベルに「無効ユーザー」）。操作ボタンは `is_current=1` の行にのみ出し、`all=1`（将来ステップ表示）では「詳細」リンクのみ。
- 設定保存は 5 キーすべてを送り、応答の `changed` が空なら「変更はありません」。`company_name` が変わったときだけ `app.refreshUser()` でヘッダを更新する。
- 監査ログのユーザー選択肢は `GET /admin/users?limit=500` から作る（無効ユーザーの操作も絞り込めるように）。取得に失敗したらマスタの有効ユーザーで代替。

### 5. F0（任意・変更不要。記録のみ）
- `modal()` の actions ボタンは `<form>` の外にあるため `type=submit` でフォームに紐付けられない。F3 は `save()` を `createForm.onSubmit`（Enter）と action の onClick の両方から呼び、例外は `save()` 内で `handleApiError(e, { form })` する形にした。
- ロール複数選択は `field.checkbox` を束ねた複合フィールド（`{ el, name:'roles', value, setError, clearError, focus, setDisabled }`）を admin-users.js 内に自前で組んだ。他画面でも要るなら `field.checkboxGroup` を core に置くとよい（任意）。

### 6. B3 / B1（変更依頼なし）
- B3 節・B1 節の応答形どおりで実装できた。`PUT /admin/users/:id` の `affected_tasks` は無効化時のみ非空、`GET /admin/approval-tasks` の `candidates[]` は `ui.candidateName()` にそのまま渡せる（`name` / `is_active` / `is_delegate` / `acted_at`）。


---

## F2 承認・経理画面 から（2026-09-05）

実装済み: `public/js/pages/approvals.js`（#/approvals）/ `accounting.js`（#/accounting）/ `accounting-journal.js`（#/accounting/journals/:id）/ `accounting-shared.js`（共通部品）。
F0 の core / app.js / styles.css は編集していない。**styles.css への追加 CSS は不要だった**（既存クラスのみで実装）。
確認: `node --check` / Node からの import（DOM 未参照）/ in-process 起動 + API 実測 13 ケース / ヘッドレス Edge（tools/screenshot.mjs の runScenario）で全画面を実描画し JS 例外 0 件。

### 1. B2（または B0）: 経理権限で仕訳テンプレート一覧を取得する API が無い【デモ ③ をブロック】
- **ファイル**: `src/api/journals.js` + `src/services/journals.js`（B2）。代替は `src/api/masters.js`（B0）
- **必要な変更（推奨）**: `GET /api/journals/templates?event=APPROVAL|PAYMENT&is_active=1`（auth `['ACCOUNTING','ADMIN']`）を **`/api/journals/:id` より前に**登録し、
  `{ "items": [ { "id", "code", "name", "event", "tax_mode", "entry_date_source", "description_template", "is_default", "is_active" } ], "total" }` を返す（`event` 省略時は全件、`is_active` 省略時は有効のみ）。
  代替案: `GET /api/masters` に `journal_templates: [{ id, code, name, event, tax_mode, entry_date_source, is_default }]`（有効のみ）を追加する。
- **理由**: 仕訳作成モーダル（SPEC 9 章「テンプレートは event 一致かつ有効のみ・is_default 初期選択」）に一覧が必要だが、`/admin/journal-templates` は ADMIN 専用（takahashi / suzuki は ACCOUNTING のみ）で、`/masters` にも無い。
  現状の画面は `app.masters.journal_templates` → `GET /journals/templates` → （ADMIN 保持時のみ）`GET /admin/journal-templates` の順に試し、いずれも無ければ「仕訳テンプレートの一覧を取得できません（経理権限で参照できる API が未提供です…）」とトーストして中断する。
  **どちらの案でも画面側の変更は不要**（両方に対応済み）。デモ ③（takahashi で仕訳作成）はこの追加が入るまで動かない。

### 2. F1: 承認画面からの遷移先 `#/reports/:id?task_id=<task_id>`
- **ファイル**: `public/js/pages/reports.js`（F1）
- **必要な変更**: 申請詳細で `ctx.query.task_id` があれば、そのタスクの承認操作パネル（承認 / 却下 / 差戻し + コメント）を表示する（SPEC 9 章 `#/approvals` 「詳細から 承認/却下/差戻し」）。経理画面の「申請を開く」は `#/reports/:id`（クエリなし）。
- **理由**: 承認一覧の「開く」と行クリックはこの hash へ遷移する。一覧上のクイック操作（モーダルでコメント）は F2 側で提供済みなので、詳細側が未対応でも承認自体は可能。

### 3. I0 / ツール: `tools/screenshot.mjs` の `login` ステップは SPA を再起動しない
- **ファイル**: `tools/screenshot.mjs`
- **必要な変更**: `login` 後の `navigate(base + '/#/')` は同一文書内の fragment 遷移になり `app.js` が再起動しない（ログイン画面のまま）。ログイン後に `Page.reload` するか、クエリを変えた URL（例 `base + '/?t=' + Date.now() + '#/'`）へ navigate する。
- **理由**: F2 の実描画チェックで判明。回避策としてシナリオ側で `{ "goto": "http://127.0.0.1:<port>/?boot=1#/" }` を login 直後に入れると動く（解説書用キャプチャの際に同じ問題が出る）。

### 4. I0: サンプル申請（`src/seed-samples.js`）が未作成のため、経理・承認画面はデモ起動直後は空になる
- **必要な変更**: SPEC 10.2 のとおり seed-samples.js を作成する（#5 JOURNALIZED / #6・#9 APPROVED（#9 は DRAFT 仕訳あり）/ #10 PAID / #4 ALL 1/2 など）。
- **理由**: F2 の確認は API で作ったフィクスチャ（提出→承認→仕訳）で行った。サンプルが入れば 10.3 の「takahashi: 仕訳待ち #6・#9（下書きあり）、支払待ち #5」がそのまま表示される想定（`pending-reports` の `draft_entry_id` を使用）。

### 5. 設計上の判断（F2。異論があれば I0 で調整）
- 承認待ちの「開く」は `#/reports/:id?task_id=`、行クリックも同じ。クイック操作は `ui.promptText`（承認はコメント任意、却下・差戻しは必須）。成功後は `app.router.refresh()` で再読込。
- 経理タブの件数（仕訳待ち / 支払待ち）は毎回 `pending-reports?limit=500` を 1 回呼んで client 側で `kind` 分割（ダッシュボードの `accounting` 件数と同じ定義）。
- 仕訳作成モーダルは「プレビュー」を必須にはしていない（「この内容で作成」は直接押せる。サーバ側で同じ検証が走り、失敗時は同じ details 表示を出す）。下書きがある行は「仕訳作成」の代わりに「下書きを開く」を出す（409 JOURNAL_DRAFT_EXISTS を避ける）。
- 仕訳詳細（DRAFT）の行編集は `tax_calc_kind` も編集可能にした（CSV の税計算区分に直結し、サーバの既定導出だと 1310 行の「対象外」が「別記」に変わるため。実測で保持を確認）。税区分なしの行は税計算 NA・税額 0 に固定。
- 確定ボタンは 差額 ≠ 0 / 行 0 件 / 借方合計 0 で無効化（`dataset.keepDisabled` で is-busy 復帰後も維持）。未保存の変更がある状態で確定を押すと「保存して確定」を確認してから PUT → confirm の順に実行する。
- CSV 出力は `mark_exported` オンかつ「確定」を含むときに件数付きの確認ダイアログを出す。0 件はヘッダのみ出力の確認を出す。
- 行編集グリッドの select / input は `.select{width:100%}` が td 内で潰れるため、既存の幅クラス（`size: xs/sm/md`）を明示している（styles.css の変更なし）。


---

## F4 設計画面 から（2026-09-05）

実装済み: `public/js/pages/admin-routes.js`（#/admin/routes, #/admin/routes/new, #/admin/routes/:id）/ `admin-templates.js`（#/admin/templates, #/admin/templates/new, #/admin/templates/:id）/ `admin-design-shared.js`（両画面の共通部品: チップ複数選択・JSON 入出力・定義チェック表示・行操作・表内エラー集約）。
F0 の core / app.js / styles.css・他担当のファイルは編集していない。**styles.css への追加 CSS は不要**（既存クラスのみ。動的な見た目は classList のみ）。呼ぶ API と送受信の形は `API_SHAPES.md` の F4 節。
確認: `node --check` / Node からの import（DOM 未参照・routes 各 3 件）/ in-process 起動（`tests/helpers.js` の startTestServer + scratchpad の f2-fixtures）+ ヘッドレス Edge（tools/screenshot.mjs の runScenario）で全画面を実操作し JS 例外 0 件。

### 1. I0 / docs: 16.3 の F4 行にファイルを 1 つ追加（所有権の明記）
- **ファイル**: `docs/SPEC.md` 16.3 / `docs/dev/FRONTEND_CONVENTIONS.md` §1
- **必要な変更**: F4 の所有ファイルに `public/js/pages/admin-design-shared.js` を追記する（`admin-routes.js` / `admin-templates.js` の分割ファイル。F2 の `accounting-shared.js`、F3 の `admin-common.js` と同じ位置付け）。
- **理由**: 名前が F3 の `admin-*.js` グロブに見えるが、設計画面専用で F3 は参照しない（F4 も F3 の admin-common.js に依存しない）。衝突回避のため所有者を明記したい。

### 2. F0: `FRONTEND_CONVENTIONS.md` §3 の hash 一覧に設計画面の hash を追記
- **必要な変更**: `#/admin/routes`（一覧。`?id=<id>` は `#/admin/routes/<id>` へ置換遷移）/ `#/admin/routes/new`（`?copy=<id>` で複製元を読み込む）/ `#/admin/routes/:id`（編集）。templates も同形（`#/admin/templates`, `/new?copy=`, `/:id`）。一覧のクエリは `is_active` / `q`（templates は `event` も）。
- **理由**: F3 の `admin-common.js` の `inUseList()` が `buildHash('/admin/routes', { id })` 形式でリンクしているため `?id=` 互換を残した。ナビの「管理」サブメニューは変更不要（`#/admin/routes` / `#/admin/templates` のまま）。

### 3. I0: サンプル申請（seed-samples.js）が入れば追加設定なしでデモ ⑤ が通る
- **確認済み**: R_HIGH の「テスト実行」（申請者 ito・150,000）は 田中 健 → 社長 太郎・専務 次郎（全員）→ 高橋 誠・鈴木 恵 を表示（API_SHAPES F4 節）。プレビューの申請 select は `GET /reports?scope=all&status=APPROVED,JOURNALIZED,PAID&limit=200` なので、10.2 の #5 / #6 / #9 / #10 が入れば選択肢に出る（チェックで全状態も可）。展示会出張（#2 相当）を APPROVED にして J_STD をプレビューすると 7.2 の 4 行が再現される（実測済み）。
- 解説書用の画面キャプチャは scratchpad（`shots-f4/`）に一時保存してある（routes-list / route-edit / route-test / route-copy-shadowed / templates-list / template-edit / template-preview / template-preview-unbalanced / template-filter-modal / template-new-jpay）。必要なら `tools/screenshot.mjs` で再取得できる（シナリオは scratchpad の `f4-browser.mjs`）。

### 4. B3（任意・変更不要）: 無効化だけの PUT でも priority 重複の warnings が返る
- `PUT /admin/approval-routes/:id {is_active:0}` の応答 warnings に「優先度 20 は有効ルート「R_STD」と重複しています」が毎回入る（validateRoute を全体に通しているため）。画面はそのままトーストしている。無効化時は抑止した方が親切だが、必須ではない。

### 5. B1 / B2（変更不要・記録）: 未保存定義の評価 API はそのまま使えた
- `POST /admin/approval-routes/test` の `route` に `id` を付けると同 id の保存済みルートは shadowed_by から除外される（既存ルートの編集中テストで自分自身が「先に一致」と出ない）。新規画面では `id` を送らず、`priority` は必ず送る（省略すると +∞ 扱いで shadowed_by が全件になる）。
- `POST /journals/preview` の `template` は `code` / `name` を付けると応答 `template.name` に反映される（画面は `name` を「(未保存)」の代わりに送っている）。

### 6. 設計上の判断（F4。異論があれば I0 で調整）
- **編集画面は 2 カラム**（左 = ヘッダ・条件・ステップ表 / ヘッダ・行ルール表、右 = 定義チェック・テスト実行 or プレビュー・JSON 入出力）。1280px 幅で左 766px・右 348px。ステップ表・行ルール表は「1 件 = 主行 + 詳細行の 2 段」にして横スクロールを出さない（scrollWidth で確認）。
- **定義チェックは入力のたびに実行**（debounce 250ms で `validateRoute` / `validateTemplate`）し、右ペイン上部に errors / warnings を表示。保存ボタン押下時は同じ検証で errors があれば送信せず、該当欄（ヘッダ・条件・ステップ行・行ルール行）へ振り分ける。表の中の欄は赤枠のみにし、メッセージは行の全幅の欄（`.field-error.pre`）にまとめる（セルが nowrap のため）。サーバ 422 も同じ経路で欄へ。
- **JSON 入出力**は「現在の定義を表示 / フォームへ反映 / コピー」。textarea を編集中は自動更新を止め、「フォームへ反映」で state に取り込む（保存は別途「保存」）。`condition_json` / `steps_json` は文字列でも受ける。
- **テスト実行 / プレビューは未保存定義を送る**（保存前確認が SPEC 0.1 の確認方法）。テスト結果は 採用ルート / 先に一致する既存ルート（shadowed_by）/ 判定条件 / ステップごとの結果と候補者 / 提出エラー / 注意。プレビューは右ペインに判定の要約（行数・貸借）、ページ下部の全幅カードに 生成行・合計・（不一致時）ヒントと差額内訳 を表示し scrollIntoView する（13 列の表は右ペインに収まらないため）。
- **複製**は `#/…/new?copy=<id>`: コードに `_COPY`、名称に「（複製）」を付け、既定フラグは引き継がない。**削除**は編集画面のみ（一覧は 編集 / 複製 / 無効化）。409 IN_USE は details を一覧表示。
- **雛形**: ステップは「部門長承認 / 役員承認（ANY・ALL）/ 経理確認 / 空」（ロールがマスタに無ければ非表示）。行ルールは 7 種、テンプレート全体は J_STD / J_INC / J_LINE / J_PAY 相当（1120 が無ければ科目未選択）。科目決定を変えると `tax_code_source` / `partner_source` を SPEC 7.1 の既定に合わせ直す（TAX を選ぶと金額も TAX に）。集約 = 負担部門 を選ぶと部門を「明細の負担部門」に自動設定。
- **フィルタ**は行ごとのモーダル（経費区分 / 支払方法 / 税区分 / 支払種別のチップ選択）。ボタンのラベルに要約（例: 「フィルタ: 支払種別: 立替払い（本人へ振込）」）を出す。
- マスタ未読込（`app.masters.users` が空）のときはクライアント検証の存在確認をスキップ（`masters=null`）し、サーバ 422 に任せる（存在確認の誤検知を避ける）。
- 一覧は全件取得（`limit=500`・ページングなし）。ルート・テンプレートは少数という前提。


---

## I0 統合 から（2026-09-05）— 上記各項目の処置結果

| 依頼 | 処置 |
|---|---|
| F0-1〜4（B0 API） | B0 実装済み・F0 確認済みのため対応なし |
| F0-5 / F0-6（B1 dashboard・tasks 形） | B1 実装済み（`src/api/dashboard.js` / `services/reports.js detail()`）。seed-samples.test.js / e2e.test.js で実値を固定 |
| F0-7（422 details を `path` で統一） | **不採用**。B1 は `field`、B2 / B3 は `path` + `field` の両方を返し、F0 の `groupDetails` は `path ?? field ?? name` で両対応済み。統一のためのコード変更は行わない |
| B2-1（B1 詳細に requires_payment / journals） | B1 実装済み（`detail()` が `requires_payment` / `reimburse_amount` / `journals[]` を返す） |
| B2-2（dashboard の accounting 件数） | B1 実装済み（`accountingCounts()`）。seed 後 `{2, 1, 1}` を確認 |
| B2-3（B3 の validateTemplate 保存） | B3 実装済み（`services/admin.js saveTemplate`） |
| B2-4（seed-samples の #5 / #9 / #10） | **実装**: `src/seed-samples.js`（takahashi の ctx で `generate` → `confirm`。#10 は AUTO_PAID になることを検査） |
| B2-8 / B1-5 / B3-4 / F1-4 / F2-5 / F3-4 / F4-6（仕様の解釈） | すべて採用（SPEC の解釈として妥当。異論なし）。SPEC には明記追加しない |
| B1-1（SPEC 10.2 #8 が 6.3 ⑥ と両立しない） | **(a) を採用**: #8 は R_STD 1 段目（部門長承認 = takahashi）で PENDING にする。SPEC 10.2 #8 / 10.3 takahashi 行を v1.2 で修正。takahashi が承認すると SAME_APPROVER で即 APPROVED（README 5 章に補足） |
| B1-2 / B1-3（B3 への依頼） | B3 実装済み（approval-tasks / routes/test は approvals.js のみ、validateRoute の normalized を保存） |
| B3-1〜3 | F3 / F4 で対応済み。seed-samples から管理 services は呼ばない |
| F1-1（F2 からの遷移 `?task_id=`） | F1 実装済み・F2 利用済み |
| F1-3 / F3-3（DOM シムのスモークテストを tests/ に入れるか） | **入れない**。scratchpad の `f1-smoke.mjs` / `f3-smoke.mjs` は検証専用（DOM シム依存）。tests/ は API e2e（`tests/e2e.test.js`）で 10.4 を担保する |
| F2-1（経理権限でテンプレート一覧を取る API が無い。デモ ③ のブロッカー） | **実装**: `GET /api/journals/templates?event=&is_active=`（auth `['ACCOUNTING','ADMIN']`、`/api/journals/:id` より前に登録）。応答形は API_SHAPES.md I0 節。SPEC 8 章にも追記。画面側の変更なし（`loadTemplates()` の 2 番目の経路で取得できることを e2e で確認） |
| F2-3（tools/screenshot.mjs のログイン後再読込） | 既に対応済み（`?session=<id>#/` へ navigate して完全再読込する実装になっている）。変更なし |
| F2-4 / F4-3（seed-samples 未作成） | **実装**: `src/seed-samples.js` + `tests/seed-samples.test.js`（10.2 の状態・現在ステップと 10.3 の見え方を固定） |
| F3-1（F4 の `?id=` 対応） | F4 実装済み（`#/admin/routes?id=` → `#/admin/routes/:id` へ置換遷移）。FRONTEND_CONVENTIONS §3 に追記 |
| F4-1（SPEC 16.3 / FRONTEND_CONVENTIONS §1 に admin-design-shared.js） | **反映済み**（SPEC v1.2、FRONTEND_CONVENTIONS §1） |
| F4-2（FRONTEND_CONVENTIONS §3 の設計画面 hash） | **反映済み** |
| F4-4（無効化だけの PUT でも priority 重複 warnings が出る） | **対応**: `services/admin.js` の `saveRoute` / `saveTemplate` で、無効化のみ（JSON に触れず `is_active:0`）のときは定義に関する warnings を返さない |
| F0 open issue（`GET /api/auth/config` が SPEC 8 章に無い） | SPEC 8 章に追記（v1.2） |

### I0 が行ったその他の修正

- `src/engines/journal.js`: 集約キーの区切りに**リテラルの U+0000** が埋め込まれていた（grep が「バイナリ」と判定する）。動作は同じまま `\u0000` のエスケープ表記に置換（journal-engine.test.js 40 件で確認）。
- 全体テスト: `tests/e2e.test.js`（10.4 ①〜⑤ + 11.7）と `tests/seed-samples.test.js` を追加。`node --test "tests/**/*.test.js"` の結果は `docs/test-result.txt`。
- 実サーバ確認: `startServer({port:8787, dataDir:<scratchpad>})` で静的配信（全 JS モジュールと CSS の MIME・CSP）と主要 API を確認後、`data/` を空にして本物の `node server.js`（EWF_OPEN_BROWSER=0）を spawn し `READY http://localhost:8787` と `data/expense.db` の生成を確認。終了後に `data/` は空へ戻した（初回起動時にシードされる状態）。
- README.md を SPEC 12 章 2 項の構成で作成（起動・他 PC 導入・フォルダ構成・デモアカウント・ウォークスルー・reset.cmd・テスト・実運用設定・トラブルシュート 6 項目）。`--reset-demo` は再シード後に終了する（サーバは起動しない）旨を記載。

### I0 のブラウザ確認（ヘッドレス Edge。scratchpad の i0-browser.mjs / i0-browser-admin.mjs = startTestServer + tools/screenshot.mjs）

サンプル投入済みの実サーバに対し、10.4 を**実画面の操作**で通した（幅 1280px。各セッションで window error / unhandledrejection / console.error を収集し **0 件**）:
① yamada: ダッシュボード「要対応 2 件（差戻し 1・下書き 1）」→ #3 詳細の差戻しバナー（部門長承認・佐藤 一郎・コメント）→ 編集画面で日付 2 行を修正・コメント入力 →「再提出」→ 承認ルート確認モーダル（R_STD / 佐藤 → 高橋・鈴木）→ 再提出 → 詳細「承認中」・第 2 回・1 段目 佐藤 ／ ② sato: 承認待ち 3 件・「再提出（第 2 回）」バッジ → クイック承認 → 2 件・トースト「次のステップ: 経理確認」／ ③ takahashi: 承認 → 経理 仕訳待ち 3 件（#9「下書きあり #3 を開く」）→ 仕訳作成モーダル（J_STD 既定・計上日 入力不可）→ プレビュー 5 行（会議費 T08 3,000 / T10 4,910・仮払消費税 240 / 490・未払金 8,640・差額 0）→ 作成 → 摘要 1 行修正 → 保存 → 確定 → `JE-2026-00003`・「仕訳済」／ ④ 支払待ち → J_PAY → 作成 → 確定 → `JE-2026-00004`・「支払済」、申請詳細に仕訳カード 2 件、CSV 出力タブ「対象: 2 件」／ ⑤ admin: 承認ルート一覧 → R_HIGH 編集 → テスト実行（伊藤・150,000）→ 採用ルート R_HIGH、田中 健 → 全員承認（2 人）: 社長 太郎、専務 次郎 → 高橋 誠、鈴木 恵。監査ログ・進行中タスク（5 件）・ユーザー一覧（9 件）・テンプレート一覧・部門一覧も描画確認。スクリーンショットは scratchpad/shots-i0/（プロジェクト外）。

### v1.3 レビュー反映（2026-09-05。バックエンド担当。フロント側で把握しておくべき応答形・挙動の変更）

| 変更 | 内容 | フロントへの影響 |
|---|---|---|
| 委任の提出時スナップショット（SEC-01 / APR-01〜05） | `approval_task_candidates.delegate_user_id`（DB v2。既存 DB は起動時にマイグレーション）。`act()` は `users.delegate_user_id` を見ない。候補者 `candidates[]` と `/admin/approval-tasks` の候補に `delegate_user_id` が増えた。履歴 `detail` に `credited_principal_ids` / `acted_as_principal`。委任元が処理済みの委任先は inbox から消え、操作は 409 | 追加キーのみ。表示は任意（委任先が本来候補を兼ねるケースでは履歴が「社長（代理: 専務）」になる） |
| ADMIN が候補者を兼ねるタスク（APR-03） | `on_behalf_of_user_id` に他の候補者を指定すれば本人行動後でも代理承認できる | `#/admin/approval-tasks` の代理モーダルはそのまま使える（候補者 select に ADMIN 自身が居ても可） |
| ACCOUNTING の閲覧範囲（SEC-06） | 他人の DRAFT は `GET /reports/:id` 403、`scope=all` に含まれない | 経理の「全申請」一覧で DRAFT が出なくなる（自分の下書きは出る） |
| 支払方法の `settlement_type`（ACC-1） | 提出済み明細が参照していると PUT が 409 `IN_USE` | F3 の IN_USE 表示（details 配列）で表示できる。`example_report_no` を含む |
| ボディがオブジェクト以外（SEC-05） | 400 `VALIDATION` | 通常の画面操作では発生しない |
| comment 1,000 文字（SEC-02） | submit / withdraw / cancel の comment 超過は 422 `comment` | 入力欄に `maxlength=1000` を付けると親切（任意） |
| 仕訳行 1,000 行（SEC-03） | PUT / preview / generate で 422 | 通常操作では発生しない |
| `mark_exported` の文字列（ACC-2）/ `tax_calc_kind` 既定（ACC-3）/ `demo_accounts` 常に配列（SC-04） | API_SHAPES の各節を参照 | 同梱フロントは影響なし |

### 残課題（人の目での確認が望ましい点）

- 上記は 1280px のヘッドレス描画。**幅 768px のレイアウト**（F1 明細 13 列 / F2 行編集グリッド / F3 フィルタ行 / F4 2 カラム）は F0 以外未確認（各表は `.table-wrap` 内の横スクロール前提）。
- F3 管理マスタ画面のモーダル操作（作成 / 編集 / 代理承認 / パスワード表示 / affected_tasks / IN_USE）は DOM シム + API で検証済みだが、実ブラウザでは一覧の描画のみ確認。
- CSV ダウンロード（`<a download>` click）はヘッドレスでは実行していない（API とバイト列は e2e で確認済み）。
- 実運用 `demoMode=false` の初期 admin パスワード表示は auth.test.js で確認済み。実端末での `start.cmd` ダブルクリック起動（ブラウザ自動起動・SmartScreen）は未実施。
