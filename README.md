# 経費精算ワークフロー（expense-workflow）

Windows 11 のローカル PC で「申請 → 承認 → 仕訳作成 → CSV 出力」までを完結させる、依存パッケージゼロ（Node.js 標準モジュールのみ）の Web アプリです。
承認フロー（ルート・ステップ）と複合仕訳（テンプレート）を管理画面から自由に設計でき、ログインしたアカウントごとに「自分の申請状況」と「自分の承認対象」を確認できます。

- 仕様書: `docs/SPEC.md`（実装の契約）
- 設計書 / 解説書: `docs/設計書.html` / `docs/解説書.html`（SPEC 12 章の成果物 3・4。解説書の画面キャプチャは `docs/img/`。再取得は `tools/capture-docs.mjs`、PDF 化は `tools/export-pdf.mjs`）
- 実装メモ: `docs/dev/`（API の実応答形・実装規約・統合メモ）
- テスト結果: `docs/test-result.txt`

---

## 1. 起動手順（このPC）

前提: Node.js **v22.16 以上**（推奨 **v24 LTS**。`node -v` で確認）。`npm install` やビルドは不要です。

| 方法 | 手順 |
|---|---|
| ダブルクリック | `start.cmd` をダブルクリック → 数秒後にブラウザで `http://localhost:8787` が開く |
| コマンド | フォルダで `node --disable-warning=ExperimentalWarning server.js`（または `npm start`）→ `http://localhost:8787` を開く |

- 初回起動時に `data/expense.db` が自動作成され、デモ用のマスタとサンプル申請 12 件が投入されます（`config.json` の `demoMode=true` のとき）。
- コンソールに `READY http://localhost:8787` が出れば起動完了です。終了は起動したウィンドウで `Ctrl+C`（DB を安全に閉じます）。
- 待受は `127.0.0.1` のみ（他 PC からは接続できません。変更は 7 章）。

## 2. 他 PC への導入（無償）

1. [nodejs.org](https://nodejs.org/) から **v24 LTS** の Windows インストーラを入手してインストールする（無償。既定設定のままでよい）
2. この `expense-workflow` フォルダをまるごとコピーする（`node_modules` は存在しません。`data/` はコピー不要）
3. `start.cmd` をダブルクリックする

- 別の PC で使っていた DB を持ち込むときは、**サーバ停止後**の `data/expense.db` をコピーするか、管理画面の「バックアップ」（`data/backup-YYYYMMDD-HHmmss.db`）を `expense.db` に改名して `data/` に置いてください（WAL 使用中の `-wal` / `-shm` ファイルはコピーしないこと）。
- 完全にオフラインで動作します（外部 CDN・Web フォントを参照しません）。

## 3. フォルダ構成

```
expense-workflow/
  start.cmd                 ダブルクリック起動
  reset.cmd                 デモデータ初期化（node server.js --reset-demo）
  server.js                 エントリ（バージョン検査・HTTP サーバ・静的配信・API 登録・終了処理）
  config.json               設定（省略可。1 章 / 7 章）
  package.json              "type": "module" と scripts（start / test / reset）のみ。依存なし
  src/
    db.js                   DB オープン（PRAGMA）・tx() ヘルパ・マイグレーション・シード呼出
    seed.js                 デモマスタ（部門・ユーザー・科目・税区分・区分・支払方法・ルート 4 本・テンプレート 4 本）
    seed-samples.js         サンプル申請 12 件（services 経由で 作成 → 提出 → 承認 → 仕訳 を実行）
    auth.js / router.js / util.js / refs.js
    engines/approval.js     承認エンジン（純関数: ルート選択・候補者解決・ステップ実体化）
    engines/journal.js      仕訳エンジン（純関数: テンプレート → 仕訳行・貸借検証）
    services/*.js           業務ロジック（reports / approvals / journals / admin）
    api/*.js                HTTP ハンドラ（auth / masters / dashboard / reports / approvals / journals / admin）
  public/
    index.html  styles.css  js/app.js  js/core/*.js  js/pages/*.js   Vanilla JS の SPA（hash ルーティング）
    js/shared/validators.mjs  ルート定義・テンプレート定義の検証のバレル（validate-route.mjs / validate-template.mjs を再エクスポート。ブラウザとサーバで共用）
  data/                     実行時生成（expense.db、backup-*.db）
  tests/                    node --test 用テスト（unit + e2e）
  tools/                    screenshot.mjs / capture-docs.mjs / export-pdf.mjs   解説書の画面キャプチャ・PDF 変換用（任意。ヘッドレス Edge）
  docs/                     SPEC.md / 設計書.html / 解説書.html / img/（解説書の画面キャプチャ 28 枚）/ test-result.txt / dev/（実装メモ）
```

## 4. デモアカウント

パスワードは `admin` のみ `admin1234`、他はすべて `pass1234`。ログイン画面のヒント一覧をクリックすると ID とパスワードが転記されます。

| ログインID | 氏名 | 所属 | 役割 |
|---|---|---|---|
| `admin` | 管理者 | 管理部 | ADMIN（全マスタ保守・ルート／テンプレート設計・監査ログ・代理承認・バックアップ） |
| `shacho` | 社長 太郎 | 経営（部門長） | EXECUTIVE |
| `senmu` | 専務 次郎 | 経営 | EXECUTIVE |
| `sato` | 佐藤 一郎 | 営業部（部門長） | 一般 |
| `yamada` | 山田 花子 | 営業部 | 一般 |
| `tanaka` | 田中 健 | 開発部（部門長） | 一般 |
| `ito` | 伊藤 美咲 | 開発部 | 一般 |
| `takahashi` | 高橋 誠 | 管理部（部門長） | ACCOUNTING（経理） |
| `suzuki` | 鈴木 恵 | 管理部 | ACCOUNTING（経理） |

起動直後に各アカウントで見えるもの（サンプル申請 12 件。番号は `docs/SPEC.md` 10.2 の #）:

| ログイン | ダッシュボード | 承認待ち | 経理 | 管理 |
|---|---|---|---|---|
| yamada | 要対応: 差戻し 1・下書き 1、承認中 2 | 0 | — | — |
| sato | 自分の申請 承認済 1 | #2、#11（部門長承認） | — | — |
| shacho | — | #12 | — | — |
| senmu | 承認中 1 | #4（役員承認 ALL、残り 1） | — | — |
| takahashi | 自分の申請 承認済 1（#9） | #8（部門長承認） | 仕訳待ち #6・#9（下書きあり）、支払待ち #5、未確定仕訳 1 | — |
| admin | — | 0 | — | 進行中タスク 5 件、監査ログ |

## 5. デモウォークスルー

| 手順 | 操作 | 期待結果 |
|---|---|---|
| ① | `yamada` でログイン → ダッシュボードの要対応「差戻し 1」→ 申請 #3「打合せ会議費」を開き、差戻しバナーの理由（佐藤: 日付が領収書と不一致）を確認 → 編集で日付を修正 → コメント「日付修正しました」で **再提出** | 状態「承認中」、round=2、ステッパー 1 段目が 佐藤 |
| ② | `sato` でログイン → 承認 > 承認待ち 3 件 → #3（再提出バッジ）を **承認** | 承認待ち 2 件。#3 は 経理確認 へ |
| ③ | `takahashi` でログイン → 承認待ちで #3 を **承認** → 経理 > 仕訳待ち から #3 を **仕訳作成** → テンプレート `J_STD`（標準・税抜経理）→ **プレビュー** で会議費が T08 / T10 の 2 行に分かれることを確認 → この内容で作成 → 仕訳詳細で摘要を 1 行修正して **保存** → **確定** | #3 は「仕訳済」、仕訳番号 `JE-2026-000nn` |
| ④ | 経理 > 支払待ち から #3 を **仕訳作成** → `J_PAY`（支払・振込）→ **確定** → 経理 > CSV出力 で当月を出力 | #3 は「支払済」。CSV に 承認・支払 の 2 伝票（UTF-8 BOM 付き・20 列） |
| ⑤ | `admin` でログイン → 管理 > 承認ルート → `R_HIGH` を開き **テスト実行**（申請者 伊藤、金額 150,000）→ 管理 > 監査ログ で ①〜④ の記録を確認 | 候補者 田中 → 社長・専務（全員承認）→ 高橋・鈴木 が表示。監査ログに `REPORT_SUBMIT` / `APPROVE` / `JOURNAL_CONFIRM` / `JOURNAL_EXPORT` |

補足: takahashi が #8「事務用品」（suzuki の申請）の部門長承認を承認すると、次の経理確認は候補が高橋本人だけ（鈴木は申請者本人のため除外）で前ステップ承認済みのため自動スキップされ、そのまま「承認済」になります（`skip_if_same_approver` の実演）。

## 6. デモの初期化（やり直し）

`reset.cmd` をダブルクリック（または `node server.js --reset-demo` / `npm run reset`）。

- `data/expense.db`（`-wal` / `-shm` 含む）を削除し、マスタとサンプル申請を投入し直して**終了します（サーバは起動しません）**。続けて `start.cmd` で起動してください。
- サーバが起動中のまま実行するとファイルが使用中のため失敗し、「初期化に失敗しました: … を削除できません（サーバが起動中の可能性があります。先に停止してください）」と表示されて終了します（DB は変更されません）。先にサーバを停止してください。

## 7. 実運用時の設定

`config.json`（省略時は既定値）:

```json
{ "host": "127.0.0.1", "port": 8787, "dataDir": "data", "sessionHours": 12,
  "cookieSecure": false, "allowedHosts": ["localhost", "127.0.0.1", "[::1]"],
  "openBrowser": true, "demoMode": true }
```

環境変数 `EWF_PORT` / `EWF_HOST` / `EWF_DATA_DIR` / `EWF_OPEN_BROWSER=0|1` / `EWF_DEMO=0|1` でも上書きできます（優先順位: 環境変数 > config.json > 既定値）。

| 項目 | 手順 |
|---|---|
| デモデータ無しで開始 | `demoMode` を `false` にして**新規の DB**（`data/` を空にする）で起動する。`admin` だけが作成され、初期パスワードが起動時のコンソールに **1 回だけ**表示される。初回ログイン時にパスワード変更画面（アカウント）が表示され、変更するまで他の画面は使えない |
| ユーザー・部門・マスタの登録 | `admin` でログインし、管理メニューから 部門 → ユーザー（所属・ロール）→ 部門長 の順に登録する。承認ルート・仕訳テンプレートは既定のもの（`R_STD` / `J_STD` / `J_PAY`）が入っているので、必要に応じて編集する |
| 他 PC から使う | `host` を `"0.0.0.0"` にし、`allowedHosts` に接続に使うホスト名／IP を追加する（例 `["localhost","127.0.0.1","[::1]","192.168.1.10"]`）。**その際は必ず全デモアカウントのパスワードを変更するか `demoMode=false` で運用する**。HTTPS リバースプロキシ配下で使う場合のみ `cookieSecure` を `true` にする |
| パスワード変更 | 各利用者は右上の「アカウント」から変更（8〜128 文字、英字と数字を各 1 文字以上、ログインIDと同一不可）。忘れた場合は `admin` が 管理 > ユーザー > パスワード初期化（新パスワードは応答で 1 回だけ表示。次回ログインで変更を強制） |
| バックアップ | 管理 > 設定 > バックアップ（`VACUUM INTO 'data/backup-YYYYMMDD-HHmmss.db'`。稼働中でも整合したコピー）。DB ファイルを直接コピーする場合はサーバ停止後に `data/expense.db` のみをコピーする |
| ポート変更 | `config.json` の `port` を変更（例 `8788`）。ブラウザで `http://localhost:<port>` を開く |

## 8. テストの実行

```
node --disable-warning=ExperimentalWarning --test "tests/**/*.test.js"
```

（`npm test` と同じ）。結果を保存する場合:

```
node --disable-warning=ExperimentalWarning --test "tests/**/*.test.js" --test-reporter=spec > docs/test-result.txt 2>&1
```

- テストは一時ディレクトリに DB を作って in-process でサーバを起動するため、`data/expense.db` には影響しません。稼働中のサーバを止める必要もありません（ポートは自動割当）。
- 内訳: `util` / `auth` / `approval-engine` / `journal-engine` の unit、`reports-api` / `journals-api` / `admin-api` の API e2e、`seed-samples`（デモデータの再現）、`e2e`（デモウォークスルー ①〜⑤ + 409 / 403 / 代理承認 / 確定取消 / 反対仕訳 / CSV）、`frontend-pages`（画面モジュールを最小 DOM シムで描画）、`db-migration`（v1 → v2）、`server-cli`（`server.js` を子プロセスで起動: Node 版検査のメッセージ・`--reset-demo`）。

## 9. トラブルシュート

| 症状 | 対処 |
|---|---|
| **Node のバージョン不足**: `Node.js v22.16 以上が必要です（現在: vXX）` と表示されて終了する（`node:sqlite` が使えない起動も同じメッセージ） | nodejs.org から v24 LTS をインストールし直す。複数版が入っている場合は `node -v` で使われる版を確認する |
| **ポート競合**: `ポート 8787 は使用中です。config.json の port を変更してください` | 別のアプリ（または二重起動したこのアプリ）が 8787 を使っている。`config.json` の `port` を変更するか、`netstat -ano | findstr :8787` で PID を調べて該当プロセスを終了する |
| **start.cmd の SmartScreen 警告**: 「Windows によって PC が保護されました」 | ダウンロードしたフォルダの `.cmd` に付く警告。「詳細情報」→「実行」で起動できる。内容は `node server.js` を呼ぶだけの 5 行（文字コード設定・フォルダ移動・node 起動・pause。メモ帳で確認可）。気になる場合はコマンドプロンプトから `node --disable-warning=ExperimentalWarning server.js` を直接実行する |
| **DB を初期化したい** | サーバを停止して `reset.cmd` を実行（6 章）。手動で `data/expense.db`・`expense.db-wal`・`expense.db-shm` を削除して起動しても同じ |
| **ログインロック**: 「ログイン試行が上限に達しました。N 分後に再試行してください」と表示され、入力欄の下に「ログイン失敗が続いたため一時的にロックされています。あと N 秒後に再試行できます。」の秒読みが出る（5 回目の失敗までは「ログインIDまたはパスワードが違います」、6 回目以降の試行でロック表示） | 同じログインIDで 5 分以内に 5 回失敗すると 5 分間ロックされる。5 分待つか、**サーバを再起動すると解除される**（ロックはメモリ上のみで永続化しない） |
| **CSV を Shift_JIS で欲しい** | 出力は UTF-8（BOM 付き）固定で Excel ではそのまま開ける。Shift_JIS（CP932）が必要な会計ソフトへ渡す場合は、Excel で開いて「名前を付けて保存」→ 形式「CSV (コンマ区切り)」で保存し直す（Node 標準に CP932 エンコーダが無いため本アプリでは変換しない） |

その他:

- 画面が真っ白／レイアウトが崩れる: ブラウザのキャッシュを消して再読込（`Ctrl+F5`）。`file://` で `index.html` を直接開くと動きません（必ず `http://localhost:8787` 経由）。
- 「他の操作で更新されています。再読込してください」（409）: 別のタブや他の利用者が同じ申請・仕訳を先に更新した。画面を再読込して最新状態から操作し直す。
- 承認者が不在: `admin` が 管理 > 進行中タスク から代理承認（被代理者とコメントが必須）できる。期間を区切った委任は 管理 > ユーザー の委任設定（委任は**提出時点**の設定で候補者に固定される。提出後に委任を設定・変更・解除しても、既に承認中の申請には反映されない）。
