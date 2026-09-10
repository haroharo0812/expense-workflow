# フロントエンド実装規約（F0 → F1〜F4 向け）

対象: `public/js/pages/*.js` を書く各ページ担当（F1 申請 / F2 承認・経理 / F3 管理マスタ / F4 設計画面）。
本書と `public/js/core/*.js` の JSDoc だけで、統一感のある画面を書けることを目的とする。仕様の正は `docs/SPEC.md`（特に 9 章・9.1・16 章）。

---

## 1. ファイル構成と所有権

```
public/
  index.html              F0  <link styles.css> と <script type="module" src="/js/app.js"> のみ（インライン禁止）
  styles.css              F0  全画面共通 CSS。ページ側で CSS を追加したい場合は INTEGRATION_NOTES.md に依頼（クラス名・用途）
  js/app.js               F0  起動・ヘッダ・ナビ・ルート登録・認可判定
  js/core/router.js       F0  hash ルータ（parseHash / buildHash / Router）
  js/core/api.js          F0  fetch ラッパ（api.get/post/put/del/download、ApiError）
  js/core/ui.js           F0  DOM 生成・書式・辞書・部品（table/form/modal/toast/badge/stepper/tabs/pagination …）
  js/core/store.js        F0  ログインユーザー・マスタキャッシュ・lookup
  js/pages/login.js       F0  #/login
  js/pages/dashboard.js   F0  #/
  js/pages/account.js     F0  #/account
  js/pages/reports*.js    F1  #/reports, #/reports/new, #/reports/:id/edit, #/reports/:id
  js/pages/approvals*.js  F2  #/approvals
  js/pages/accounting*.js F2  #/accounting, #/accounting/journals/:id
  js/pages/admin.js       F3  #/admin/users, departments, accounts, tax-codes, categories, payment-methods, roles, approval-tasks, audit, settings
  js/pages/admin-*.js     F3  admin.js から import する分割ファイル（admin-users.js 等）。app.js は admin.js だけを import する
  js/pages/admin-routes.js     F4  #/admin/routes, #/admin/routes/new, #/admin/routes/:id
  js/pages/admin-templates.js  F4  #/admin/templates, #/admin/templates/new, #/admin/templates/:id
  js/pages/admin-design-shared.js  F4  設計画面 2 本の共通部品（チップ複数選択・JSON ペイン・定義チェック表示・行操作・表内エラー集約）。
                                    名前は F3 の admin-*.js に似るが F4 所有で、F3 とは相互に依存しない（I0 追記）
  js/shared/validators.mjs     B0/B1/B2  validateRoute / validateTemplate（ブラウザと Node 共用）
```

- `app.js` が静的 import するのは次の 9 ファイルのみ: `login.js dashboard.js account.js reports.js approvals.js accounting.js admin.js admin-routes.js admin-templates.js`。
  ページを分割する場合は、これらのファイルから `import` して `routes` に連結する（例: `admin.js` が `admin-users.js` の routes を re-export）。
- 現在 F1〜F4 のファイルは `export const routes = [];` のスタブ。**ファイルごと上書き**してよい。

---

## 2. ページモジュール契約

```js
// public/js/pages/example.js
import { el, table, badge, fmtMoney, loading, replace, pageHeader } from '../core/ui.js';
import { buildHash } from '../core/router.js';

export const routes = [
  {
    path: '#/reports',             // hash パターン。':id' で可変セグメント。静的セグメントが多いものが優先される（'#/reports/new' > '#/reports/:id'）
    title: '申請一覧',              // ブラウザタブのタイトル（「申請一覧 - 経費精算ワークフロー」）
    auth: 'user',                  // 'public' | 'user' | 'ACCOUNTING' | 'ADMIN' | ['ACCOUNTING', 'ADMIN']（配列はいずれか保持で可）
    render,                        // async (container, ctx) => void | (() => void)
  },
];

async function render(container, ctx) {
  const { params, query, app } = ctx;
  container.appendChild(pageHeader('申請一覧'));
  const body = el('div', loading());
  container.appendChild(body);
  const { items, total } = await app.api.get('/reports', { scope: 'mine', status: query.status, limit: 50, offset: 0 });
  replace(body, table({ columns: [...], rows: items, onRowClick: (r) => app.navigate(`#/reports/${r.id}`) }));
  return () => { /* cleanup: setInterval の解除など。不要なら return しない */ };
}
```

### 2.1 ルール

| 項目 | 規約 |
|---|---|
| トップレベル | **`document` / `window` / `location` に触らない**（`render` 内でのみ）。`node --check` と Node からの `import` が通ること（F0 の確認手順 §16） |
| `container` | app.js が用意した空の `<div class="page">`（既に `#view` に挿入済み）。ページはこの中に追加する。`container` の外（`document.body` 等）へ直接追加しない（モーダル・トーストは ui.js が管理） |
| ローディング | ページ側で `ui.loading()` を置き、取得後に `ui.replace(body, …)` で差し替える |
| エラー | `render` 内で throw すると app.js がエラーブロック（再読込ボタン付き）を表示する。401 は api.js がログイン画面へ遷移済み、403 は「権限がありません」表示 |
| cleanup | `render` が関数を返すと、次のページへ移る前に呼ばれる（タイマー・`document` へのイベント登録を解除する） |
| 遷移 | `app.navigate('#/reports/3')` または `<a href="#/reports/3">`。クエリは `buildHash('/reports', { status: 'DRAFT' })` |
| 認可 | `auth` はナビの利便性のため。API 側で必ず再判定される。画面内の一部だけロールで出し分けるときは `app.hasRole('ADMIN')` |

### 2.2 `ctx` の内容

```js
ctx = {
  params,          // { id: '3' } など（文字列）。数値が必要なら Number(params.id)
  query,           // { status: 'DRAFT', tab: 'pending' } など（文字列）
  hash, path,      // 現在の hash / path
  isCurrent,       // () => boolean。await の後に「まだこの画面が表示中か」を判定する。遷移・トーストなど画面外に出る副作用は
                   //   if (!isCurrent()) return; で止める（遅い fetch の完了後に古い画面が別画面を操作しないため）。
                   //   app.setTitle はディスパッチごとに保護済み（古い画面からの呼び出しは無視される）
  app: {
    user,                    // ログインユーザー { id, login_id, name, email, department_id, department_name, roles: ['ACCOUNTING'], must_change_password, ... }
    masters,                 // 読み込み済みマスタ（store.getMasters() と同じ。§7）
    refreshMasters(),        // マスタ再取得（マスタ保存後に呼ぶ）
    api, ui, store, router,  // core モジュール
    navigate(hash, { replace }), buildHash(path, query),
    hasRole(...codes), requireRole(...codes),   // requireRole は不足時に「権限がありません」トーストを出して false
    refreshUser(),           // /auth/me を再取得しヘッダを更新
    setTitle(text),
  },
};
```

---

## 3. 画面 hash とクエリの規約

| hash | 画面 | クエリ |
|---|---|---|
| `#/login` | ログイン | `next`（ログイン後の復帰先 hash。api.js が 401 時に自動付与） |
| `#/` | ダッシュボード | — |
| `#/reports` | 申請一覧 | `status`（申請状態コード。ダッシュボードの要対応・状態カードから遷移）/ `scope`（`mine` 既定 / `all`）/ `q` |
| `#/reports/new` `#/reports/:id/edit` `#/reports/:id` | 申請 | `#/reports/:id/edit?copy=1` 等はページ側で自由に定義可 |
| `#/approvals` | 承認 | `tab=inbox`（承認待ち。既定）/ `tab=history`（処理済） |
| `#/accounting` | 経理 | `tab=pending`（仕訳待ち。既定）/ `tab=payment`（支払待ち）/ `tab=journals`（仕訳一覧。`status=DRAFT` 等を併用）/ `tab=export`（CSV出力）。**ダッシュボードの経理カードはこのキーで遷移する** |
| `#/accounting/journals/:id` | 仕訳詳細 | — |
| `#/admin/users` `departments` `accounts` `tax-codes` `categories` `payment-methods` `roles` | マスタ管理 | ページ側で自由 |
| `#/admin/routes` `#/admin/templates` | 設計画面（一覧） | `is_active` / `q`（templates は `event` も）。`?id=<id>` は `#/admin/routes/<id>` / `#/admin/templates/<id>` へ置換遷移（F3 の IN_USE 表示からのリンク互換） |
| `#/admin/routes/new` `#/admin/templates/new` | 設計画面（新規） | `copy=<id>` で複製元を読み込む（コードに `_COPY`、名称に「（複製）」。既定フラグは引き継がない） |
| `#/admin/routes/:id` `#/admin/templates/:id` | 設計画面（編集） | — （保存前テスト実行 / プレビュー・JSON 入出力を含む） |
| `#/admin/approval-tasks` | 進行中タスク | — |
| `#/admin/audit` | 監査ログ | `action` `target_type` `target_id` `user_id` `from` `to` |
| `#/admin/settings` | 設定（バックアップもここ） | — |
| `#/account` | アカウント | — |

- ナビの「管理」サブメニューは app.js の `ADMIN_MENU` に上記の順で定義済み。hash を変えたい場合は INTEGRATION_NOTES.md に記載する。
- 未登録の hash はダッシュボードへ置換遷移する（スタブ状態の画面もダッシュボードに戻る）。

---

## 4. core/api.js

```js
import { api, ApiError } from '../core/api.js';

await api.get('/reports', { scope: 'mine', status: 'DRAFT', limit: 50, offset: 0 });  // → { items, total }。undefined/null/'' のキーは省略
await api.post(`/reports/${id}/submit`, { version, comment });                          // body 省略時は {}
await api.put(`/reports/${id}`, { version, title, purpose, lines });
await api.del(`/reports/${id}`);
await api.download('/journals/exports', { from, to, status: ['CONFIRMED'], mark_exported: true }, 'journal.csv');
//   ↑ POST → blob → Content-Disposition の filename*（UTF-8）を解釈 → <a download> click。戻り値 { filename, size, type }
```

- パスは `/reports` のように書く（`/api` は自動付与）。全リクエストに `X-Requested-With: fetch` と `credentials: 'same-origin'` が付く。
- 成功時は JSON をそのまま返す（204 は `null`）。
- 失敗時は `ApiError` を throw:

| プロパティ | 内容 |
|---|---|
| `status` | HTTP ステータス（ネットワーク不通は 0） |
| `code` | `VALIDATION` `UNAUTHORIZED` `FORBIDDEN` `NOT_FOUND` `WRONG_PASSWORD` `LAST_ADMIN` `IN_USE` `NO_ROUTE` `NO_APPROVER` `NO_DEPARTMENT` `TAX_CODE_OUT_OF_PERIOD` `STALE_VERSION` `STATE_CHANGED` `SELF_APPROVAL_FORBIDDEN` `NO_TARGET_LINES` `JOURNAL_UNBALANCED` `JOURNAL_DRAFT_EXISTS` `PAYMENT_EXISTS` `LOCKED` … |
| `message` | 日本語メッセージ（サーバ未指定時はステータス別の既定文） |
| `details` | 422 の項目別エラー `[{ path, message }]` や 409 IN_USE の参照一覧、JOURNAL_UNBALANCED の内訳など（サーバ定義のまま） |
| `retryAfter` | 429 のとき再試行までの秒数 |
| `isValidation` / `isStale` | 422 / 409(STALE_VERSION・STATE_CHANGED) の判定 |
| `fieldErrors()` | `Map<path, string[]>`（`lines[1].amount` は `lines.1.amount` に正規化） |
| `handled` | 自分で表示したら `true` にする（共通ハンドラの二重表示を防ぐ） |

共通挙動（自動）:

- **401** → ユーザー状態を破棄し `#/login?next=<現在 hash>` へ遷移（`{ redirectOn401: false }` で抑止。ログイン API 用）。
- **409 `STALE_VERSION` / `STATE_CHANGED`** → 「他の操作で更新されています。再読込してください」トースト（`handled=true` 済）。呼び出し側は catch して**再読込（render をやり直す）**する。
- **422** → 何もしない。呼び出し側で `form.setErrors(err.details)` または `ui.handleApiError(err, { form })`。
- 上記以外の catch 漏れ（unhandledrejection）はトーストで表示される。

推奨パターン:

```js
try {
  await api.post(`/reports/${id}/submit`, { version: report.version });
  ui.toast('提出しました', 'success');
  app.navigate(`#/reports/${id}`);
} catch (e) {
  if (e.isStale) { await reload(); return; }      // 楽観ロック衝突 → 最新を読み直す
  ui.handleApiError(e, { form });                  // 422 は項目へ、他はトースト
}
```

`ui.button(label, { onClick: async () => … })` / `modal` のアクション / `createForm` の `onSubmit` は、Promise 中は自動で is-busy（二重送信防止）になり、例外は `reportError`（トースト）に流れる。

---

## 5. core/ui.js

### 5.1 DOM 生成

```js
import { el, append, clear, replace, esc } from '../core/ui.js';

el('div', { class: ['card', cond && 'is-active'], dataset: { id: 3 }, on: { click: fn }, hidden: !show, title: '…' }, '文字列', childNode, [配列も可], null /* 無視 */)
el('input', { type: 'text', value: '初期値', disabled: true, maxlength: 100 })   // value/checked/disabled/hidden/selected/readOnly/required はプロパティとして設定
el('span', 'テキストだけ')                                                      // attrs 省略可
append(parent, ...children); clear(node); replace(node, ...children);
esc(str)   // innerHTML に渡すときは必ず通す（原則 el() を使い innerHTML は使わない）
```

- 文字列は常に `textContent`（HTML 解釈されない）。
- `style` 属性を渡すと例外（CSP のため）。動的スタイルは `node.classList` / `node.style.width = '80px'`。

### 5.2 書式

| 関数 | 例 |
|---|---|
| `fmtMoney(v, { blank })` | `1234567 → '1,234,567'`、`null → ''`（`blank: '—'` で置換可）。件数にも使う（`fmtNumber` 同じ） |
| `parseMoney(s)` | `'1,234' → 1234`、全角数字可、不正は `NaN`、空は `NaN` |
| `fmtDate(v)` | `'2026-09-05' / ISO 日時 / Date → '2026/09/05'` |
| `fmtDateTime(v, { seconds })` | `'2026-09-05T13:04:05+09:00' → '2026/09/05 13:04'`（タイムゾーン変換せず文字列整形） |
| `toInputDate(v)` | `<input type="date">` 用 `'YYYY-MM-DD'`。`todayInputDate()` |
| `fmtPercent(10)` | `'10%'`。`fmtDays(3)` → `'3日'` |

### 5.3 表示名辞書（export 済み。コード → 日本語）

| 定数 | 内容 |
|---|---|
| `REPORT_STATUS` / `REPORT_STATUS_ORDER` | DRAFT 下書き / PENDING 承認中 / RETURNED 差戻し / WITHDRAWN 取下げ / REJECTED 却下 / CANCELLED 取消 / APPROVED 承認済 / JOURNALIZED 仕訳済 / PAID 支払済 |
| `JOURNAL_STATUS` / `JOURNAL_STATUS_ORDER` | DRAFT 下書き / CONFIRMED 確定 / EXPORTED 出力済 / CANCELLED 取消 / REVERSED 反対仕訳済 |
| `TASK_STATUS` | PENDING 承認待ち / APPROVED 承認 / REJECTED 却下 / RETURNED 差戻し / SKIPPED スキップ / CANCELLED 取消 |
| `SKIP_REASON` | AMOUNT_BELOW 金額基準未満 / SELF 申請者本人のため / NO_CANDIDATE 候補者なし / SAME_APPROVER 前ステップと同一承認者 |
| `HISTORY_ACTION` | SUBMIT 提出 / RESUBMIT 再提出 / APPROVE 承認 / REJECT 却下 / RETURN 差戻し / WITHDRAW 取下げ / CANCEL 取消 / SKIP スキップ / AUTO_APPROVE 自動承認 / COPY_FROM 複製 / JOURNALIZE 仕訳確定 / PAY 支払仕訳確定 / AUTO_PAID 支払不要 / CANCEL_JOURNAL 仕訳確定取消 / REVERSE_JOURNAL 反対仕訳 |
| `JOURNAL_EVENT` | APPROVAL 承認仕訳 / PAYMENT 支払仕訳。`JOURNAL_KIND`（CSV 伝票種別: 承認 / 支払 / 反対仕訳） |
| `APPROVER_TYPE` `STEP_MODE` `SELF_ACTION` `ON_EMPTY` | 承認ルート設計用 |
| `SETTLEMENT_TYPE` `ACCOUNT_KIND` `TAX_MODE` `ENTRY_DATE_SOURCE` `ACCOUNT_SOURCE` `AMOUNT_SOURCE` `GROUP_BY` `DEPARTMENT_SOURCE` `TAX_CODE_SOURCE` `PARTNER_SOURCE` `TAX_CALC_KIND` `SIDE` `TAX_ROUNDING` | マスタ・仕訳テンプレート設計用 |
| `ROLE_NAMES` | ADMIN 管理者 / ACCOUNTING 経理 / EXECUTIVE 役員（追加ロールは `store.roleName(code)` がマスタから引く） |
| `AUDIT_ACTION` | 監査ログ action の表示名 |

ヘルパ: `statusLabel('report', code)`、`labelOf(DICT, code)`（無ければコードのまま）、`dictOptions(DICT, { withCode })`（select 用 options）。

### 5.4 部品一覧（署名は JSDoc 参照）

| 部品 | 署名 | 戻り値 |
|---|---|---|
| `button(label, { kind, size, onClick, type, disabled, title, className })` | kind: `primary` `secondary`(既定) `danger` `danger-outline` `ghost` `link`。size: `sm` `xs` | `<button>`（async onClick 中は is-busy） |
| `link(label, hash, { className })` | `link('詳細', '#/reports/3', { className: 'btn btn-sm btn-secondary' })` | `<a>` |
| `badge(code, kind)` | kind: `report`(既定) `journal` `task` `bool`(1/0→有効/無効) `info` `ok` `warn` `danger` `muted` | `<span class="badge …">` |
| `badgeText(text, kind)` / `countBadge(n)` | 汎用（`'再提出'` は `badgeText('再提出', 'resubmit')`、`'下書きあり'` は `'draft-exists'`） | |
| `table({ columns, rows, empty, onRowClick, rowClass, footer, compact, sticky })` | columns: `{ key, label, num, render(row,i), money, date, datetime, badge, className, title, center }` | `.table-wrap` 要素。`wrap.update(rows)` で行差し替え |
| `field.text/password/number/date/select/textarea/checkbox/radio/readonly(opts)` | §9 | フィールドオブジェクト `{ el, input, value, setError, clearError, focus, setDisabled, setHidden }` |
| `createForm({ fields, onSubmit, layout, actions })` | §9 | `{ el, fields, values(), setValues(), setErrors(details), clearErrors(), setSummary(), setDisabled(), focusFirstError() }` |
| `modal({ title, body, actions, size, closable, onClose })` | §10 | `{ el, body, close(result), setActionsDisabled(), buttons, closed: Promise }` |
| `closeAllModals(result)` | 開いているモーダルをすべて閉じる（app.js がルート遷移時に呼ぶ。§10） | 閉じた数 |
| `confirm(message, { title, okLabel, cancelLabel, danger })` | | `Promise<boolean>` |
| `promptText({ title, label, message, required, multiline, okLabel, danger, initial })` | コメント入力（却下・差戻し・取下げ等） | `Promise<string \| null>` |
| `alertDialog(message, { title })` | | `Promise<void>` |
| `toast(message, kind, { duration })` | kind: `info` `success` `error` `warn` | |
| `stepper(tasks, { currentSeq, currentRound })` / `stepperByRound(tasks, …)` | §11 | 要素 |
| `tabs({ items: [{ key, label, count }], active, onChange })` | | `{ el, active, setActive(key, { silent }), setCount(key, n) }` |
| `pagination({ total, limit, offset, onChange(offset) })` | | 要素。`.update({ total, limit, offset })` |
| `emptyState(text, { action })` / `loading(text)` / `errorBlock(message, { retry })` | | 要素 |
| `pageHeader(title, { subtitle, actions, badge })` / `card({ title, body, actions, footer, flush })` / `banner({ kind, title, body, meta, comment, actions })` / `kv([[label, value], …], { wide })` | レイアウト | 要素（card は `{ el, body, header }`） |
| `handleApiError(err, { form })` / `reportError(err)` | エラー表示 | |
| `debounce(fn, ms)` / `setBusy(btn, bool)` | | |

`table` の例:

```js
table({
  columns: [
    { key: 'report_no', label: '申請番号', render: (r) => r.report_no || el('span', { class: 'muted' }, '未採番') },
    { key: 'title', label: '件名', className: 'wrap' },
    { key: 'total_amount', label: '金額', num: true, money: true },
    { key: 'status', label: '状態', badge: 'report' },
    { key: 'submitted_at', label: '提出日時', datetime: true },
    { label: '', className: 'cell-actions', render: (r) => button('複製', { size: 'sm', onClick: () => copy(r) }) },
  ],
  rows: items,
  empty: '申請はありません',
  onRowClick: (r) => app.navigate(`#/reports/${r.id}`),   // 行内の button/a/input はクリックスルーしない
  footer: [{ label: '合計', colspan: 2 }, { label: fmtMoney(sum), num: true }, { label: '' }, { label: '' }, { label: '' }],
});
```

---

## 6. core/router.js

```js
import { buildHash, parseHash } from '../core/router.js';
buildHash('/reports', { status: 'DRAFT', q: '' })   // '#/reports?status=DRAFT'（空・null は省略）
parseHash('#/reports/3?tab=x')                       // { path: '/reports/3', query: { tab: 'x' } }
```

ページから `Router` を直接触る必要はない（`app.navigate` / `app.router.refresh()` で十分）。同じ hash へ `navigate` すると再描画される（＝リロード）。

---

## 7. core/store.js

```js
import * as store from '../core/store.js';   // または ctx.app.store

store.getUser(); store.hasRole('ACCOUNTING', 'ADMIN'); store.isAdmin(); store.isAccounting();
store.getMasters()      // { categories, payment_methods, tax_codes, departments, users, accounts, roles, settings, byId }
await store.refreshMasters();   // マスタ保存後（F3）に呼ぶ。app.refreshMasters() と同じ

// 単体 lookup（見つからなければ null）
store.category(id); store.paymentMethod(id); store.taxCode(code); store.department(id); store.userRef(id); store.account(code); store.role(code)
// 名称（見つからなければ '#id' / code、null は ''）
store.categoryName(id); store.paymentMethodName(id); store.taxCodeName(code); store.departmentName(id); store.departmentPath(id)
store.userName(id); store.accountName(code); store.accountLabel(code) /* '6110 旅費交通費' */; store.roleName(code)
store.settings(); store.companyName(); store.managedDepartments(user)

// select 用 options（有効のみ。includeValue + includeLabel で編集中の無効値を「名称（無効）」として保持）
store.categoryOptions({ includeValue: line.category_id, includeLabel: line.category_name }); store.paymentMethodOptions(); store.taxCodeOptions()
store.departmentOptions(); store.userOptions(); store.accountOptions({ kind: ['EXPENSE'] }); store.roleOptions()
```

`GET /masters` は有効マスタのみを返す（無効化された行は含まれない）。そのため `includeValue` だけでは無効値を保持できず、
`includeLabel` に API 応答のスナップショット列（`category_name` / `department_name` 等）を渡すと、一覧に無い `includeValue` が
「includeLabel（無効）」（無ければ「#値（無効）」）の選択肢として末尾に補われ、select が空にならない（空のまま送ると `null` 扱いになり、
サーバ側で既定値に置き換わる項目がある。例: 明細の `department_id` は申請者の所属部門になる）。無効値を選択したままの保存はサーバの 422 で止まるので、
画面側は `store.category(id)` 等が `null` を返す項目に「無効化されています。変更してください」のエラーを付けて変更を促す（`reports-edit.js` の `markInactive`）。
過去データの表示は API 応答のスナップショット列を優先し、lookup は補助に使う。

---

## 8. ページの標準構成

### 8.1 一覧画面

```
pageHeader(タイトル, { actions: [新規作成ボタン] })
card / フィルタ行（.row: select・検索 input・検索ボタン）   ← 状態は query に反映（buildHash で navigate。戻る操作で再現できる）
table（onRowClick で詳細へ） + pagination
空状態は table の empty 文言（SPEC 固定文言: 「申請はありません」「現在、承認待ちの申請はありません」）
```

### 8.2 詳細画面

```
pageHeader(件名, { badge: badge(status,'report'), subtitle: 申請番号, actions: [状態と権限で出し分けたボタン群] })
grid-main-side: 左 = 明細テーブル・ステッパー(card)・履歴 timeline(card)、右 = kv(申請者/部門/金額/支払要否…)・仕訳(card)
差戻しバナーは pageHeader の直下に banner({ kind: 'return', … })
```

### 8.3 編集画面

```
banner（RETURNED のとき差戻し理由）
card: ヘッダ項目（createForm layout 'row-2'。申請部門は field.readonly）
card(flush): 明細グリッド（table を自前で組む。行ごとの field.* を td に入れる。金額は field.number({ money: true })）
              1 明細 = 2 段構成（.table-wrap.line-grid）: 上段 tr.line-main = # / 日付 / 経費区分 / 支払方法 / 税区分 / 金額 / 税額（差分表示付き）/ 削除、
              下段 tr.line-detail = td + td[colSpan=7] > div.row.line-detail-fields に 負担部門 / 適格請求書 / 支払先 / 摘要 / インボイス登録番号（field.*({ inline: true, label })）/ 行複製。
              上段の固定幅入力の合計を 1,166px（1,280px 表示時の .table-wrap 幅）以内に収め、横スクロールを出さない
.totals: 合計金額 / 消費税
form-actions: 保存 / 提出（または 再提出）/ キャンセル。保存は進行中ガード付き（保存中は保存 / 提出を無効化し、Enter は無視）
```

### 8.4 ボタン文言（SPEC 9 章。固定）

保存 / 提出 / 再提出 / 取下げ / 取消 / 複製 / 承認 / 却下 / 差戻し / 仕訳作成 / プレビュー / 確定 / 確定取消 / 反対仕訳 / 破棄 / CSV出力。
破壊的操作（却下・差戻し・取消・破棄・確定取消・削除）は `kind: 'danger'` または `'danger-outline'` + `confirm()`/`promptText()`。主操作（保存・提出・承認・確定・仕訳作成）は `kind: 'primary'`。

---

## 9. フォームと 422 details の表示

```js
const title = field.text({ name: 'title', label: '件名', required: true, maxlength: 100, value: report.title });
const amount = field.number({ name: 'amount', label: '金額（税込）', money: true, required: true, min: 1, max: 99999999, onChange: recalc });
const date = field.date({ name: 'expense_date', label: '日付', required: true, value: line.expense_date });
const cat = field.select({ name: 'category_id', label: '経費区分', options: store.categoryOptions(), value: line.category_id, number: true, required: true,
                           onChange: (id) => { tax.value = store.category(id)?.default_tax_code; } });
const memo = field.textarea({ name: 'purpose', label: '目的', rows: 3 });
const qi = field.checkbox({ name: 'has_qualified_invoice', label: '適格請求書あり', checked: true });
const dept = field.readonly({ label: '申請部門', value: store.departmentName(user.department_id) });

const form = createForm({
  fields: [title, memo],
  layout: 'row-2',                       // 'stack'(既定) | 'row' | 'row-2' | 'row-3'
  actions: [el('button', { type: 'submit', class: 'btn btn-primary' }, '保存')],
  onSubmit: async (values) => {          // Enter でも発火。例外は自動で handleApiError(e, { form })
    await api.put(`/reports/${id}`, { ...values, version, lines: collectLines() });
    toast('保存しました', 'success');
  },
});
```

- `field.*.value` は取得・設定の両方（number は `Number|null|NaN`、select は文字列（`number: true` で Number）、checkbox は boolean、date は `'YYYY-MM-DD'`）。
- 入力すると項目エラーは自動で消える。`f.setError(msg)` / `f.clearError()`。
- **422 の表示**: `form.setErrors(err.details)`。`details` は `[{ path: 'title', message }]` 形式（`field` / `name` キーも可）。`path` がフィールド名と一致すれば項目下に赤字、一致しないもの（例 `lines[1].amount`）は戻り値の配列で返り、フォーム先頭の `.form-error` に「path: message」で表示される。
- 明細グリッドなど自前で組む部分は `err.fieldErrors()`（`Map<'lines.1.amount', [msg]>`）を使って該当セルの `field.setError` に振り分ける。
- クライアント側の事前検証は最小限（必須・数値・一致）。業務検証はサーバ（422）に任せ、二重実装しない。
- `WRONG_PASSWORD` のように `details` が無い 422 は `err.code` で判定して特定項目へ（account.js 参照）。

---

## 10. モーダル・確認・入力ダイアログ

```js
// 確認
if (!(await confirm('この申請を取り下げます。よろしいですか？', { okLabel: '取下げ', danger: true }))) return;

// コメント必須の操作（却下・差戻し・確定取消・反対仕訳）
const comment = await promptText({ title: '差戻し', label: 'コメント（必須）', required: true, okLabel: '差戻し', danger: true });
if (comment === null) return;   // キャンセル

// フォーム付きモーダル（仕訳作成など）
const m = modal({
  title: '仕訳作成',
  size: 'lg',                                   // 'sm'(560px 既定) | 'md'(720) | 'lg'(960) | 'xl'(1160)
  body: (api) => el('div', { class: 'stack' }, form.el, previewArea),
  actions: [
    { label: 'キャンセル' },                                            // onClick 無し → 閉じる
    { label: 'プレビュー', onClick: async () => { await preview(); } },   // 閉じない（Promise 中は全ボタン無効）
    { label: 'この内容で作成', kind: 'primary', onClick: async ({ close }) => { const r = await api.post('/journals/generate', body); close(r); app.navigate(`#/accounting/journals/${r.id}`); } },
  ],
});
const result = await m.closed;   // close(result) の値（× や Esc は undefined）
```

- モーダル内の例外は自動でトースト（`handled=true` のものは除く）。422 をフォームに出したいときは onClick 内で `handleApiError(e, { form })` してから return。
- モーダルの入れ子は可（Esc は最前面のみ閉じる）。
- **ルート遷移（`dispatch`。`router.refresh()` / 同一 hash への `navigate` を含む）で app.js が `ui.closeAllModals()` を呼び、開いているモーダルをすべて閉じる**
  （戻る / 進む・hash 変更で前画面のモーダルが新画面の上に残らない）。`confirm` は false、`promptText` は null、`modal().closed` は undefined で解決される。
  モーダルを開いたまま `refresh()` / `navigate()` を呼ぶ設計は不可（先に `close()` する。既存ページはすべてこの順）。

---

## 11. ステッパー（承認ステップ）

```js
// GET /reports/:id の tasks（全 round）をそのまま渡す。最新 round を展開、前 round は折り畳み
stepperByRound(report.tasks, { currentSeq: report.current_step, currentRound: report.round })
// 1 round 分だけ
stepper(tasksOfRound, { currentSeq })
```

タスク 1 件に期待する項目（B1 の `GET /reports/:id` 応答。無い項目は無視される）:
`seq, step_name, status, skip_reason, mode('ANY'|'ALL'), round, candidates:[{ user_id, name, is_active, is_delegate, acted_at, action }], acted_by, acted_by_name, acted_at, comment, on_behalf, on_behalf_of_name`

表示: 済（緑 ✓）/ 現在（青・強調）/ 待ち（灰）/ スキップ（破線 –・理由）/ 取消（×）/ 却下・差戻し（赤 !）。ALL は「全員承認 済 n/m」（m = 有効かつ委任先でない候補者数）。無効候補者は打消し線、委任先は「（代理人）」、代理承認は「山田（代理: 管理者）」（`actorLabel(task)`）。

履歴タイムラインは `ul.timeline > li.timeline-item.tl-approve|tl-reject|tl-return|tl-submit|tl-journal` を `el` で組む（`.timeline-head` に `HISTORY_ACTION` の表示名・actor・`.timeline-time`、コメントは `.timeline-comment`）。

---

## 12. CSS クラス一覧（`public/styles.css`。用途別）

| 用途 | クラス |
|---|---|
| レイアウト | `.page`（container。縦 gap） `.page-header` `.page-title` `.page-subtitle` `.page-actions` `.section-title` `.grid` + `.grid-2/.grid-3/.grid-4/.grid-5` `.grid-main-side`（2:1） `.dashboard-grid` `.stack` `.stack-sm` `.row` `.row-between` `.spacer` `.divider` |
| カード | `.card` `.card-header` `.card-title` `.card-actions` `.card-body` `.card-body-flush`（テーブルを縁なしで入れる） `.card-footer` `.stat-card`（+ `.accent-primary/.accent-success/.accent-warn/.accent-danger`） `.stat-label` `.stat-value`（`.is-zero`） `.stat-note` |
| テーブル | `.table-wrap`（横スクロール） `.table` `.table-compact` `.table-sticky-wrap`（max-height 60vh + ヘッダ固定） `th/td.num`（右寄せ） `.center` `.wrap`（折返し許可） `.cell-muted` `.cell-strike` `.cell-actions` `tr.clickable` `tr.row-selected` `tr.row-muted` `tr.table-empty` `tfoot` `.table-total` `.line-grid`（申請明細の 2 段グリッド: `tr.line-main` `tr.line-detail` `.line-detail-fields` `td.cell-tax`） |
| フォーム | `.form` `.form-row` `.form-row-2` `.form-row-3` `.form-actions` `.form-error` `.field` `.field-inline` `.field-label` `.required` `.field-help` `.field-error` `.field.has-error` `.input` `.input-num` `.input-sm` `.input-w-xs/sm/md/lg` `.select` `.select-sm` `.textarea` `.json-area`（等幅・pre） `.checkbox` `.readonly-value` `.diff-warn` `.diff-ok` |
| ボタン | `.btn` + `.btn-primary/.btn-secondary/.btn-danger/.btn-danger-outline/.btn-ghost` `.btn-sm` `.btn-xs` `.btn-link` `.btn-block` `.btn-group` `.is-busy` |
| バッジ | `.badge` + `.badge-report-<STATUS>`（9） `.badge-journal-<STATUS>`（5） `.badge-task-<STATUS>`（6） `.badge-info/.badge-ok/.badge-warn/.badge-danger/.badge-muted/.badge-resubmit/.badge-draft-exists` `.badge-count` `.role-chip` `.chip` |
| モーダル | `.modal-backdrop` `.modal` `.modal-md/.modal-lg/.modal-xl` `.modal-header` `.modal-title` `.modal-close` `.modal-body` `.modal-footer` `.modal-message` |
| トースト | `.toast-container` `.toast` `.toast-success/.toast-error/.toast-warn/.toast-info` |
| ステッパー | `.stepper` `.step` + `.step-done/.step-current/.step-waiting/.step-skipped/.step-cancelled/.step-stopped(.step-returned)` `.step-marker` `.step-name` `.step-state` `.step-meta` `.step-candidates` `.step-comment` `.candidate-inactive` `.candidate-delegate` `.candidate-acted` `.stepper-round` `.stepper-round-title` `details.stepper-prev` |
| タブ・ページング | `.tabs` `.tab` `.tab.active` `.tab-count` `.tab-panel` `.pagination` `.pagination-info` |
| 要対応・空状態・ローディング | `.action-required`（`.is-empty`） `.action-required-title` `.action-items` `.action-item`（`.is-zero`） `.action-count` `.empty-state` `.loading` `.spinner` `.spinner-sm` `.error-block` |
| バナー | `.banner` + `.banner-return`（差戻し） `.banner-warn` `.banner-info` `.banner-error` `.banner-success` `.banner-title` `.banner-body` `.banner-meta` `.banner-comment` `.notice-must-change` |
| タイムライン・KV・合計 | `.timeline` `.timeline-item` + `.tl-approve/.tl-reject/.tl-return/.tl-submit/.tl-journal` `.timeline-head` `.timeline-action` `.timeline-time` `.timeline-comment` `.kv` `.kv-wide` `.totals` `.totals-item` `.totals-label` `.totals-value`（`.is-balanced/.is-unbalanced`） `.amount-lg` |
| ユーティリティ | `.muted` `.text-2` `.text-sm` `.text-right` `.text-center` `.text-danger` `.text-success` `.text-warn` `.text-strong` `.text-strike` `.nowrap` `.pre` `.mono` `.num` `.mt-0/2/3/4` `.mb-0/2/3/4` `.ml-auto` `.w-full` `.hint` `.help-list` `.sr-only` `.no-print` |
| 表示切替 | `el.hidden = true`（`[hidden]{display:none!important}`）。`style.display` は使わない |

印刷時（`@media print`）はヘッダ・ボタン・`.page-actions` `.form-actions` `.no-print` が非表示になる。

追加クラスが必要なときは INTEGRATION_NOTES.md に「クラス名 / 用途 / 望ましい見た目」を書く（F0 が styles.css に追加する。ページ側で `<style>` を作らない）。

---

## 13. 金額・日付・数値の規約

| 項目 | 表示 | 入力 | 送信 |
|---|---|---|---|
| 金額 | `fmtMoney` で 3 桁区切り、右寄せ（`td.num`） | `field.number({ money: true })`（blur で区切り表示、focus で生数値） | 整数（円） |
| 税額の差分 | 自動計算値との差が ±1 円超なら `.diff-warn` で「自動計算: 1,363（差 +2）」 | | |
| 日付 | `fmtDate` → `YYYY/MM/DD` | `field.date`（`YYYY-MM-DD`） | `YYYY-MM-DD` |
| 日時 | `fmtDateTime` → `YYYY/MM/DD HH:mm` | — | — |
| 件数 | `fmtNumber` | — | — |
| 率 | `fmtPercent(rate)` → `10%` | 整数 | 整数 |
| 空値 | `—`（kv は自動。テーブルは `el('span', { class: 'muted' }, '—')`） | | |
| 申請番号 | `report_no` が null なら「未採番」（`.muted`）。仕訳は `entry_no` が null なら「(下書き #id)」 | | |

---

## 14. 命名規則

| 対象 | 規則 | 例 |
|---|---|---|
| ファイル | kebab-case。ページは `pages/<画面>.js`、分割は `pages/<画面>-<部分>.js` | `admin-users.js` `reports-edit.js` |
| 関数 | camelCase。描画 `render*`、取得 `load*`、操作 `on*` / 動詞 | `renderLines()` `loadReport()` `onSubmit()` |
| API 由来のデータ | サーバのキー名（snake_case）をそのまま使う。変換しない | `report.total_amount` `line.expense_date` |
| ローカル状態 | `state` オブジェクト 1 つにまとめ、render 内クロージャで保持（モジュール変数に置かない＝画面再入で初期化される） | `const state = { report: null, lines: [] }` |
| CSS クラス | kebab-case。状態は `is-*` / `has-*`、種類は `<部品>-<種類>` | `.is-busy` `.has-error` `.btn-primary` |
| data 属性 | `dataset.<camelCase>` | `dataset.lineSeq` → `data-line-seq` |
| ボタン文言 | SPEC 9 章の固定文言。「〜する」を付けない | 提出 / 承認 / 確定 |
| メッセージ | 日本語・です/ます調。成功トーストは「〜しました」 | 「保存しました」「提出しました」 |
| コメント | 各ファイル先頭に役割説明、主要関数に JSDoc（日本語） | |

---

## 15. 禁止事項（SPEC 9.1 / 11.5）

- `innerHTML` / `outerHTML` / `insertAdjacentHTML` に**エスケープしていない文字列**を渡す（原則 `el()` を使う。どうしても使う場合は `esc()`）。
- `style=` 属性、`on*=` 属性、`javascript:` URL、`<style>` / `<script>` の動的生成（CSP でブロックされる）。`el()` に `style` を渡すと例外。
- 外部 CDN・Web フォント・外部画像。画像は `data:` URL のみ。
- ページモジュールのトップレベルで `document` / `window` / `location` / `localStorage` に触る。
- `fetch` を直接呼ぶ（必ず `api.*`。ヘッダ・401・409 の共通処理が抜ける）。
- `alert()` / `window.confirm()` / `prompt()`（`ui.alertDialog` / `ui.confirm` / `ui.promptText` を使う）。
- `total_amount` / `status` 等のサーバ計算値をクライアントで決めて送る（送っても無視される。表示の合計はクライアント計算でよい）。
- 他担当のファイルの編集（必要な変更は `docs/dev/INTEGRATION_NOTES.md` へ）。

---

## 16. 動作確認の手順（各担当共通）

```bash
cd "C:/Users/HideoA/Desktop/Calude/expense-workflow"
# 1. 構文
node --check public/js/pages/reports.js
# 2. トップレベルで DOM に触っていないこと（document 未定義で落ちない）
node --disable-warning=ExperimentalWarning --input-type=module -e "const m = await import('file:///C:/Users/HideoA/Desktop/Calude/expense-workflow/public/js/pages/reports.js'); console.log(m.routes.map(r => r.path))"
# 3. サーバがあれば起動して実画面で確認（B0 完成後）
EWF_OPEN_BROWSER=0 node --disable-warning=ExperimentalWarning server.js   # → http://localhost:8787
```

- ブラウザの開発者ツールで **Console に CSP 違反・例外が出ていないこと**を確認する。
- ページ内の全ボタンを一度は押し、409（別タブで先に操作）と 422（必須欠落）の表示を確認する。
- 幅 768px でも横スクロールが `.table-wrap` の内側に収まり、ページ全体が横に広がらないこと。
