# バックエンド実装規約（B0 基盤 → B1 / B2 / B3 / I0 向け）

SPEC.md（特に 8.1 / 11 章 / 16 章）を前提に、基盤が提供する部品の**使い方**をまとめる。これだけ読めば API・services が書ける状態を目標にしている。

## 0. 起動と全体像

```
server.js         startServer(overrides) … 設定解決 → openDb → initDatabase → Router 生成 → API 登録 → listen
src/db.js         openDb(dbPath) / migrate(db) / initDatabase(db, {demoMode, seedSamples})
src/router.js     Router（add / get / post / put / del、共通ミドルウェア）
src/util.js       nowIso / bind / HttpError / HttpResponse / readJsonBody / 検証 / calcTax / 採番 / csvText / audit / paginate
src/auth.js       hashPassword / verifyPassword / passwordPolicy / loginGuard / セッション / Cookie / hasRole
src/api/*.js      export function register(router) { router.add(...) }   ← 各担当がここに API を足す
src/services/*.js 業務ロジック（同期関数。tx() を内側で使う）
src/engines/*.js  純関数
```

- `server.js` は `['auth','masters','dashboard','reports','approvals','journals','admin']` の順に `import('./src/api/<name>.js')` して `m.register(router)` を呼ぶ。**ファイルが無ければ警告して続行**する（未完成でも起動する）。ファイルはあるが中で例外が出た場合は起動失敗になるので注意。
- 全ファイル ES Modules。`__dirname` は `import.meta.dirname`。CommonJS 禁止。
- 実行は常に `node --disable-warning=ExperimentalWarning ...`。

## 1. DB アクセス

### 1.1 `db` に付いているヘルパ

`openDb()` が返す `db`（= `ctx.db`）は `node:sqlite` の `DatabaseSync` に次を付与したもの。

| メソッド | 内容 |
|---|---|
| `db.tx(fn)` | 同期トランザクション（SPEC 11.1 のコードそのまま）。入れ子は外側に参加。`fn` が Promise を返すと例外 |
| `db.run(sql, ...params)` | `prepare(sql).run(...bind(params))`。戻り値 `{ changes, lastInsertRowid }` |
| `db.get(sql, ...params)` | `prepare(sql).get(...)`。1 行（無ければ `undefined`） |
| `db.all(sql, ...params)` | `prepare(sql).all(...)`。配列 |

`db.run / get / all` は **params を自動で `util.bind()` に通す**。生の `db.prepare(...).run(...)` を使う場合は必ず `...bind([a, b, c])` を通すこと。

### 1.2 `bind()` の規則（重要）

`node:sqlite` は **boolean / undefined をバインドできず、number を常に REAL でバインドする**（TEXT 列に `3` を入れると `'3.0'` になる）。`bind()` は次に正規化する。

| 入力 | 出力 |
|---|---|
| `undefined` / `null` | `null` |
| `true` / `false` | `1n` / `0n` |
| 整数の number（`Number.isSafeInteger`） | `BigInt`（INTEGER としてバインド。読み出しは通常の number） |
| 非整数の number | そのまま（REAL） |
| `Date` | `nowIso(date)` 文字列 |
| string / bigint / Buffer | そのまま |
| 配列・プレーンオブジェクト（引数として） | 各要素を正規化 |
| それ以外のオブジェクト（単一値として） | `JSON.stringify`（JSON 列向け） |

読み出した行は `Object.create(null)` ベース（`[Object: null prototype]`）なので、`instanceof Object` は false。JSON 化・スプレッドは問題ない。

### 1.3 トランザクション規約

- 書込みは必ず `ctx.tx(() => { ... })`（= `db.tx`）の中で行う。**tx 内で `await` / `setTimeout` / ファイル I/O 禁止**。
- ハンドラの構造: `await` で入力を揃える（ボディは既にルータが読んでいる）→ 検証 → 同期 `tx()` → レスポンス。
- scrypt / 動的 import などの非同期処理は tx の前に済ませる。
- 採番は `nextSequence(db, 'report_no:2026')` を tx 内で呼ぶ（`fiscalYear(dateStr, settings.fiscal_year_start_month)` で年度を決める）。
- 例外が tx 内で投げられれば自動でロールバックされる。`HttpError` をそのまま投げてよい。

### 1.4 スキーマ上の補足（SPEC 4.1 に加えて基盤が決めたこと）

- 主キーは `INTEGER PRIMARY KEY AUTOINCREMENT`（削除後に id を再利用しない）。
- `expense_lines.report_id` / `approval_tasks.report_id` / `approval_history.report_id` は `ON DELETE CASCADE`（DRAFT の物理削除は `DELETE FROM expense_reports WHERE id = ?` だけでよい）。`journal_lines.entry_id` も CASCADE（DRAFT 仕訳の破棄）。`journal_entries.report_id` は CASCADE しない。
- `approval_tasks.approver_ref` / `audit_logs.target_id` は TEXT。数値 id を入れると `'3'` として保存される（`bind()` 経由なら `'3.0'` にはならない）。
- `journal_entries.created_by / confirmed_by / cancelled_by` は `INTEGER REFERENCES users(id)`（ユーザー id を入れる）。
- `journal_templates.tax_mode / entry_date_source` には CHECK 制約あり（SPEC 7.1 の列挙値）。
- `app_settings.value` は TEXT。数値設定は `Number(...)` して使う（`loadMasters(db).settings` は変換済み）。
- FK は常に有効（`PRAGMA foreign_keys=ON`。起動時に assert）。

## 2. ルータへの登録

```js
// src/api/reports.js
import { HttpError, requireId, paginate } from '../util.js';
import * as reports from '../services/reports.js';

export function register(router) {
  router.add('GET',  '/api/reports',        { auth: 'user' },  async (ctx) => reports.list(ctx, ctx.query));
  router.add('POST', '/api/reports',        { auth: 'user' },  async (ctx) => ({ status: 201, json: reports.create(ctx, ctx.body) }));
  router.add('GET',  '/api/reports/:id',    { auth: 'user' },  async (ctx) => reports.detail(ctx, requireId(ctx.params.id)));
  router.add('GET',  '/api/journals',       { auth: 'ACCOUNTING' }, async (ctx) => ...);
  router.add('POST', '/api/journals/preview', { auth: ['ACCOUNTING', 'ADMIN'] }, async (ctx) => ...);
  router.add('GET',  '/api/auth/config',    { auth: 'public' }, async (ctx) => ...);
}
```

- `pattern` は **`/api/` を含むフルパス**。`:name` がパスパラメータ（値は文字列。`requireId()` で正の整数に変換、失敗は 404）。
- 末尾スラッシュは無視。同じパスでメソッド違いは別ルート。一致しなければ 404 `NOT_FOUND`（405 は使わない）。
- `opts.auth`: `'public'` | `'user'`（既定）| `'ADMIN'` | `'ACCOUNTING'` | `['ADMIN','ACCOUNTING']`（いずれか保持で可）。
  - 未ログイン → 401 `UNAUTHORIZED`。ロール不足 → 403 `FORBIDDEN` + 監査 `ACCESS_DENIED`（ルータが tx 外で記録。ハンドラで書かなくてよい）。
  - 「本人のみ」「候補者のみ」など**行単位の認可は `auth:'user'` にしてハンドラ／services で判定**し、`throw new HttpError(403, 'FORBIDDEN', '...')` する。この 403 の監査はルータが行わないので、必要なら services で `audit(ctx, 'ACCESS_DENIED', ...)` を tx 外で呼ぶ。
- 省略形: `router.get(p, opts, h)` / `post` / `put` / `del`。`opts` を省略して `router.get(p, h)` も可（`auth:'user'`）。

### 2.1 ルータが済ませている共通処理（ハンドラでは気にしなくてよい）

1. Host 検証（400 `BAD_HOST`）
2. `X-Requested-With: fetch` 必須（400 `VALIDATION`）
3. `Sec-Fetch-Site` が `cross-site` / `same-site` なら 403
4. ルート解決（404）
5. Cookie `ewf_session` → `verifySession` → `ctx.user`（期限切れ・無効ユーザーは未ログイン扱い）
6. 権限判定（401 / 403 + 監査）
7. POST / PUT / DELETE のボディ読取（`readJsonBody`: 1 MiB 超 413、`Content-Type` 不一致 415、構文エラー 400。**ボディ無しは `{}`**。JSON がオブジェクト以外（文字列・数値・真偽値・配列）は 400 `VALIDATION` — services は `ctx.body` がプレーンオブジェクトであることを前提にしてよい。v1.3）
8. ハンドラ呼出 → 応答 → 1 行アクセスログ。API 応答は常に `Cache-Control: no-store`

### 2.2 ハンドラ署名と `ctx`

```js
async (ctx) => result
ctx = {
  req, res,          // node:http の生オブジェクト（Set-Cookie 等は ctx.res.setHeader で）
  params,            // { id: '12' } パスパラメータ（文字列）
  query,             // { status: 'PENDING', limit: '50' } クエリ（文字列。Object.fromEntries(searchParams)）
  body,              // パース済み JSON（GET は null、ボディ無しの POST/PUT/DELETE は {}）
  user,              // ログインユーザー（public ルートでは null）。形は 2.3
  ip,                // 接続元アドレス
  db, tx,            // DB とトランザクションヘルパ（tx === db.tx）
  now,               // リクエスト開始時刻の nowIso() 文字列。DB 保存にはこれを使う
  sessionId, token,  // 現セッションの sha256 id と平文トークン（auth API 以外は通常使わない）
  config,            // 解決済み設定（demoMode / sessionHours / cookieSecure / dataDir / dbPath など）
}
```

services へはこの `ctx` をそのまま渡してよい（services は `{ db, tx, user, ip, now }` だけを使う約束）。

### 2.3 `ctx.user` の形

```json
{ "id": 5, "login_id": "yamada", "name": "山田 花子", "email": "yamada@example.com",
  "department_id": 2, "department_name": "営業部",
  "roles": ["ACCOUNTING"], "is_manager_of": [4], "must_change_password": 0,
  "delegate_user_id": null, "delegate_from": null, "delegate_to": null }
```

`hasRole(user, 'ADMIN')` / `hasAnyRole(user, [...])`（`src/auth.js`）で判定する。`is_manager_of` は `departments.manager_user_id = user.id AND is_active = 1` の部門 id 配列。

### 2.4 ハンドラの戻り値

| 戻り値 | 応答 |
|---|---|
| プレーンオブジェクト / 配列 | 200 JSON |
| `{ status: 201, json: {...} }` | 指定ステータスで JSON（`status` が **number** で `json` か `body` キーがあるときだけこの解釈。`{status:'DRAFT', ...}` のような業務オブジェクトはそのまま JSON になる） |
| `{ status: 200, headers: {...}, body: Buffer|string }` | そのまま送信（CSV 用。`Content-Type` は headers で指定） |
| `new HttpResponse(status, body, headers)` | 同上（明示型。`util.js`） |
| `undefined` / `null` | 204 No Content |

Cookie などのヘッダは `ctx.res.setHeader(...)` で事前に設定しておけば応答時にマージされる。

### 2.5 エラーの投げ方

```js
import { HttpError, validationError, notFound } from '../util.js';

throw new HttpError(409, 'STALE_VERSION', '他の操作で更新されています。再読込してください');
throw new HttpError(422, 'NO_ROUTE', '適用できる承認ルートがありません');
throw validationError([{ field: 'lines[0].amount', message: '金額は 1〜99,999,999 の整数です' }]);   // 422 VALIDATION
throw notFound('申請が見つかりません');                                                              // 404 NOT_FOUND
throw new HttpError(429, 'LOCKED', '...', { retry_after_sec: 120 }, { 'Retry-After': '120' });      // 第 5 引数は追加ヘッダ
```

応答は常に `{ "error": { "code", "message", "details" } }`（`details` 省略時は `[]`）。想定外の例外は 500 `INTERNAL` になり `console.error` に出る。コードは SPEC 8.1 の一覧から選ぶ。422 の `details` はフロントが `field` でフォーム項目に紐付けるので `[{field, message}]` にする（`JOURNAL_UNBALANCED` のようにヒント構造を返す場合はオブジェクトでも可。API_SHAPES.md に書く）。

### 2.6 検証ヘルパ（`util.js`）

`requireFields(body, ['title','lines'], {title:'件名'})`（欠落を 422 にまとめる）/ `isDateStr` / `isInt` / `inRange(v,1,99999999)` / `isNonEmptyString(v, maxLen)` / `toInt` / `parseBool` / `requireId` / `paginate(ctx.query)` → `{limit, offset}`（既定 50・最大 500）。

## 3. services の書き方

```js
// src/services/reports.js
import { HttpError, audit, nextSequence, fiscalYear, formatReportNo } from '../util.js';

/** @param {{db, tx, user, ip, now}} ctx */
export function submit(ctx, reportId, { version, comment }) {
  const { db, tx, user, now } = ctx;
  return tx(() => {
    const r = db.get('SELECT * FROM expense_reports WHERE id = ?', reportId);
    if (!r) throw new HttpError(404, 'NOT_FOUND', '申請が見つかりません');
    if (r.applicant_id !== user.id) throw new HttpError(403, 'FORBIDDEN', '本人のみ操作できます');
    if (r.version !== version) throw new HttpError(409, 'STALE_VERSION', '他の操作で更新されています');
    // ... エンジン（純関数）を呼び、結果を INSERT/UPDATE ...
    db.run('UPDATE expense_reports SET status = ?, version = version + 1, updated_at = ? WHERE id = ?', 'PENDING', now, reportId);
    audit(ctx, 'REPORT_SUBMIT', 'expense_reports', reportId, { round: r.round + 1 });
    return detail(ctx, reportId);
  });
}
```

- 第 1 引数は `ctx`（`{ db, tx, user, ip, now }` を使う）。シードや e2e からは `{ db, tx: db.tx, user: <対象ユーザー>, ip: 'seed', now: nowIso() }` を作って直接呼ぶ。
- **同期関数**にする（tx 内で await できないため）。
- 監査は `audit(ctx, action, targetType, targetId, detail)`。成功系は tx 内で呼ぶ（失敗時に一緒にロールバック）。`action` は SPEC 8.2 の一覧、`targetType` はテーブル名。
- 楽観ロック: `{version}` 不一致は 409 `STALE_VERSION`。状態を変える操作は `version = version + 1`。
- 現在時刻は `ctx.now` を使い、DB の日時列はすべて `+09:00` の ISO 文字列（`nowIso()`）。日付は `YYYY-MM-DD`（`today()`）。
- マスタの形が必要なら `loadMasters(db)`（`src/api/masters.js`）が `GET /api/masters` と同じオブジェクトを返す。`validateRoute(route, masters)` / `validateTemplate(template, masters)`（`public/js/shared/validators.mjs`）にそのまま渡せる。

## 4. 認証部品（`src/auth.js`）

| 関数 | 用途 |
|---|---|
| `await hashPassword(pw)` → `{salt, hash}` | パスワード初期化（`POST /admin/users/:id/reset-password`）。tx の外で await |
| `hashPasswordSync(pw)` | シード専用 |
| `await verifyPassword(pw, salt, hash)` | 照合 |
| `passwordPolicy(pw, loginId)` → 文字列 or null | ポリシー違反メッセージ |
| `generatePassword(12)` | 英数字 12 文字 |
| `deleteUserSessions(db, userId)` | 無効化・ロール変更時に全セッション削除（SPEC 11.3） |
| `loadUser(db, userId)` | `ctx.user` と同じ形を再取得 |
| `hasRole / hasAnyRole` | 認可 |
| `loginGuard`（Map）/ `guardKey` / `lockRemainingSec` / `recordLoginFailure` / `clearLoginFailures` | ログインガード（テストでは `loginGuard.clear()`） |

## 5. シード

- `src/seed.js` の `seedMasters(db, {demoMode})` はマスタのみ（SPEC 10.1）。`initDatabase` が **users が 0 件のとき** 1 つの tx 内で `seedMasters(db)` → `seedSamples(db)`（`src/seed-samples.js` が存在し `export function seedSamples(db)` を持つとき）の順に呼ぶ。
- `seedSamples(db)` は**同期関数**で、services を `{ db, tx: db.tx, user, ip: 'seed', now }` の ctx で直接呼んで投入する（I0 担当）。例外を投げると tx 全体がロールバックされ、次回起動時に再度シードが走る。
- `seedMasters` の戻り値 `{ users: {login_id: id}, departments: {code: id}, categories: {code: id}, paymentMethods: {code: id} }` は seed-samples から再利用できないので、必要な id は `db.get('SELECT id FROM users WHERE login_id = ?', 'yamada')` 等で引く。
- 補助エクスポート: `completeStep(step)` / `completeCondition(cond)` / `completeLineRule(rule)` は既定値を補完して完全形にする（ルート・テンプレート保存時の「既定値を明示保存」に流用可）。`DEMO_ACCOUNTS` はログイン画面ヒント用。
- テストで seed-samples を外したいときは `startServer({ seedSamples: false })`。

## 6. テストの書き方

```js
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { makeClient, startTestServer } from './helpers.js';

describe('reports API', () => {
  let app;
  before(async () => { app = await startTestServer(); });        // 一時 dataDir に demoMode:true で in-process 起動
  after(async () => { await app.close(); });                       // 停止・DB クローズ・一時ディレクトリ削除

  test('下書き作成', async () => {
    const c = makeClient(app.baseUrl);                             // Cookie ジャー付き。X-Requested-With は自動付与
    await c.login('yamada');                                       // 第 2 引数省略時 'pass1234'
    const r = await c.post('/api/reports', { title: 't', purpose: 'p', lines: [] });
    assert.equal(r.status, 201);                                   // r = { status, json, text, headers, setCookies }
    assert.equal(app.db.get('SELECT COUNT(*) AS n FROM expense_reports').n, 1);   // DB を直接確認してよい
  });
});
```

- 実行: `node --disable-warning=ExperimentalWarning --test "tests/**/*.test.js"`。ファイル名は `tests/<担当>-*.test.js`。
- `app` は `{ server, db, port, baseUrl, config, router, init, dataDir, close }`。`app.router.add(...)` でテスト専用ルートも足せる。
- `startTestServer({ seedSamples: false, demoMode: false })` のように上書き可。`log:false` 既定（アクセスログ抑止）。
- `loginGuard` はプロセス内共有。ロックを起こすテストの後は `loginGuard.clear()`。
- fetch で `Host` ヘッダは付けられないので、必要なら `rawRequest({port, path, headers})` を使う。
- fetch の `text()` は UTF-8 BOM を除去する。CSV の BOM は `arrayBuffer()` で確認する。
- 他担当のモジュールが未完成でも動くように、依存フィクスチャは `app.db.run(...)` で直接投入する。
- サーバは必ず `close()` すること（node を残さない）。

## 7. API_SHAPES.md への追記ルール

- `docs/dev/API_SHAPES.md` に **実装した API ごと**に「メソッド パス / 権限 / リクエスト例 / 応答例（JSON のキーと型が分かる実値）/ エラーコード」を追記する。既存の節は消さない。
- 応答の日時は `+09:00` の ISO 文字列、日付は `YYYY-MM-DD`、真偽フラグは 0/1 の整数、金額は整数。一覧は `{items: [], total: n}`。
- 変更したら同じ節を更新し、末尾の改訂履歴に 1 行足す。

## 8. その他

- 他担当のファイルに手を入れたいときは編集せず `docs/dev/INTEGRATION_NOTES.md` に「ファイル / 必要な変更 / 理由」を追記する。
- 起動ログ: `READY http://localhost:<port>`、1 行アクセスログ `時刻 メソッド パス ステータス ms`。
- `--reset-demo` は DB ファイルを削除して再シードし**終了する**（サーバは起動しない）。
- 設定の上書き優先順位: `startServer(overrides)` > 環境変数 `EWF_PORT / EWF_HOST / EWF_DATA_DIR / EWF_OPEN_BROWSER / EWF_DEMO` > `config.json` > 既定値。`dataDir` の相対パスは `server.js` の場所基準。
