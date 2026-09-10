/**
 * src/util.js — 共通ユーティリティ
 *
 * 役割:
 *   - 日時（nowIso / today: +09:00 固定書式）
 *   - node:sqlite 向けバインド値の正規化（bind）
 *   - HTTP エラー型（HttpError）と応答型（HttpResponse）
 *   - JSON ボディ読取（readJsonBody: 1 MiB 上限 / Content-Type 検査 / 構文エラー）
 *   - 入力検証ヘルパ（isDateStr / isInt / inRange / requireFields / requireId / parseBool）
 *   - 金額・消費税計算（calcTax: SPEC 4.3 の整数演算）
 *   - 年度・採番（fiscalYear / nextSequence / formatReportNo / formatEntryNo）
 *   - CSV セル生成（csvText: SPEC 7.4）
 *   - 監査ログ（audit）
 *   - ページング（paginate）
 *
 * 本モジュールは DB インスタンスや HTTP サーバに依存しない（引数で受け取る）。
 */

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** ボディ上限（1 MiB） */
export const MAX_BODY_BYTES = 1024 * 1024;

/**
 * 現在日時（または指定日時）を `YYYY-MM-DDTHH:mm:ss+09:00` 形式で返す。
 * process.env.TZ に依存せず、UTC からのオフセット計算で JST を求める。
 * @param {Date} [d]
 * @returns {string}
 */
export function nowIso(d = new Date()) {
  const t = new Date(d.getTime() + JST_OFFSET_MS);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())}` +
    `T${p(t.getUTCHours())}:${p(t.getUTCMinutes())}:${p(t.getUTCSeconds())}+09:00`;
}

/**
 * 今日の日付（JST）を `YYYY-MM-DD` で返す。
 * @param {Date} [d]
 * @returns {string}
 */
export function today(d = new Date()) {
  return nowIso(d).slice(0, 10);
}

/**
 * node:sqlite にバインドできる値へ正規化する。
 *   undefined → null、boolean → 1/0、Date → nowIso() 文字列、
 *   整数の number → BigInt（node:sqlite は number を常に REAL でバインドするため、TEXT 列や
 *   型親和性の無い式で '3.0' になるのを防ぎ INTEGER として渡す。読み出しは通常の number で返る）、
 *   bigint/string/null/Buffer はそのまま。非整数の number はそのまま（REAL）。
 * 配列を渡すと各要素を、プレーンオブジェクト（名前付きパラメータ）を渡すと各値を正規化して返す。
 * @param {*} v
 * @returns {*}
 */
export function bind(v) {
  if (Array.isArray(v)) return v.map(bindScalar);
  if (v !== null && typeof v === 'object' && !(v instanceof Date) && !Buffer.isBuffer(v) && !(v instanceof Uint8Array)) {
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = bindScalar(val);
    return out;
  }
  return bindScalar(v);
}

/**
 * 単一値のバインド正規化。
 * @param {*} v
 * @returns {*}
 */
function bindScalar(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1n : 0n;
  if (v instanceof Date) return nowIso(v);
  if (typeof v === 'number') return Number.isSafeInteger(v) ? BigInt(v) : v;
  if (typeof v === 'bigint' || typeof v === 'string') return v;
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return v;
  // オブジェクト・配列は JSON 文字列として保存する（JSON 列向け）
  return JSON.stringify(v);
}

/**
 * HTTP エラー。ルータが `{ error: { code, message, details } }` に変換する。
 */
export class HttpError extends Error {
  /**
   * @param {number} status HTTP ステータス
   * @param {string} code エラーコード（SPEC 8.1 の一覧）
   * @param {string} message 日本語メッセージ
   * @param {*} [details] 追加情報（422 は [{field, message}] の配列）
   * @param {Object<string,string>} [headers] 追加レスポンスヘッダ（例: Retry-After）
   */
  constructor(status, code, message, details = [], headers = undefined) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.headers = headers;
  }
}

/**
 * ハンドラが JSON 以外（CSV 等）やステータス指定で応答したいときに返す型。
 * body がオブジェクトなら JSON、Buffer / string ならそのまま送る。
 */
export class HttpResponse {
  /**
   * @param {number} status
   * @param {*} body
   * @param {Object<string,string>} [headers]
   */
  constructor(status, body, headers = {}) {
    this.status = status;
    this.body = body;
    this.headers = headers;
  }
}

/**
 * 422 VALIDATION エラーを生成する。
 * @param {Array<{field:string, message:string}>} details
 * @param {string} [message]
 * @returns {HttpError}
 */
export function validationError(details, message = '入力内容に誤りがあります') {
  return new HttpError(422, 'VALIDATION', message, details);
}

/**
 * 404 NOT_FOUND エラーを生成する。
 * @param {string} [message]
 * @returns {HttpError}
 */
export function notFound(message = '対象が見つかりません') {
  return new HttpError(404, 'NOT_FOUND', message);
}

/**
 * リクエストボディを JSON として読み取る。
 *   - ボディ無し（0 バイト）→ null
 *   - Content-Length または実受信量が 1 MiB 超 → 413
 *   - Content-Type が application/json でない → 415
 *   - JSON 構文エラー → 400 VALIDATION
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<any|null>}
 */
export async function readJsonBody(req) {
  const declared = Number(req.headers['content-length'] ?? 0);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    req.resume();
    throw new HttpError(413, 'VALIDATION', 'リクエストボディが大きすぎます（上限 1 MiB）');
  }
  const chunks = [];
  let total = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    if (tooLarge) continue; // 上限超過後は読み捨てる
    total += chunk.length;
    if (total > MAX_BODY_BYTES) { tooLarge = true; chunks.length = 0; continue; }
    chunks.push(chunk);
  }
  if (tooLarge) throw new HttpError(413, 'VALIDATION', 'リクエストボディが大きすぎます（上限 1 MiB）');
  if (total === 0) return null;
  const ct = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (ct !== 'application/json') {
    throw new HttpError(415, 'VALIDATION', 'Content-Type は application/json を指定してください');
  }
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'VALIDATION', 'JSON の構文が不正です');
  }
}

/**
 * `YYYY-MM-DD` 形式かつ実在する日付か。
 * @param {*} s
 * @returns {boolean}
 */
export function isDateStr(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/**
 * 整数か（数値型のみ。文字列 "1" は false）。
 * @param {*} v
 * @returns {boolean}
 */
export function isInt(v) {
  return typeof v === 'number' && Number.isInteger(v);
}

/**
 * 整数で min ≤ v ≤ max か。
 * @param {*} v
 * @param {number} min
 * @param {number} max
 * @returns {boolean}
 */
export function inRange(v, min, max) {
  return isInt(v) && v >= min && v <= max;
}

/**
 * 非空文字列か（前後空白のみは false）。
 * @param {*} v
 * @param {number} [maxLen]
 * @returns {boolean}
 */
export function isNonEmptyString(v, maxLen = Infinity) {
  return typeof v === 'string' && v.trim().length > 0 && v.length <= maxLen;
}

/**
 * 必須項目の存在検査。欠落（undefined / null / 空文字）があれば 422 を投げる。
 * @param {object} obj 入力オブジェクト（null 可）
 * @param {string[]} fields 必須フィールド名
 * @param {Object<string,string>} [labels] フィールド名 → 表示名
 */
export function requireFields(obj, fields, labels = {}) {
  const details = [];
  for (const f of fields) {
    const v = obj == null ? undefined : obj[f];
    if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) {
      details.push({ field: f, message: `${labels[f] ?? f} は必須です` });
    }
  }
  if (details.length) throw validationError(details);
}

/**
 * パスパラメータ等を正の整数 ID に変換する。不正なら 404。
 * @param {*} v
 * @param {string} [name]
 * @returns {number}
 */
export function requireId(v, name = 'id') {
  const s = String(v ?? '');
  if (!/^[1-9]\d{0,15}$/.test(s)) throw notFound(`${name} が不正です`);
  return Number(s);
}

/**
 * 真偽値らしい入力を boolean に変換する（'1' 'true' 'yes' → true、'0' 'false' 'no' → false）。
 * 判定できなければ def を返す。
 * @param {*} v
 * @param {boolean} [def]
 * @returns {boolean}
 */
export function parseBool(v, def = false) {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(s)) return true;
    if (['0', 'false', 'no', 'off', ''].includes(s)) return false;
  }
  return def;
}

/**
 * 文字列・数値を整数へ変換する。整数でなければ null。
 * @param {*} v
 * @returns {number|null}
 */
export function toInt(v) {
  if (typeof v === 'number') return Number.isInteger(v) ? v : null;
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return Number(v.trim());
  return null;
}

/**
 * 消費税額の自動計算（SPEC 4.3。すべて整数演算）。
 *   n = amount × rate, d = 100 + rate
 *   FLOOR = trunc(n / d), ROUND = trunc((2n + d) / (2d))
 *   deductible_rate < 100 のときは同じ丸めで × deductible_rate ÷ 100
 * @param {number} amount 税込金額（整数）
 * @param {number} rate 税率（百分率整数 10 / 8 / 0）
 * @param {number} [deductibleRate] 仕入税額控除割合（100 / 80 / 50 / 0）
 * @param {'FLOOR'|'ROUND'} [rounding]
 * @returns {number}
 */
export function calcTax(amount, rate, deductibleRate = 100, rounding = 'FLOOR') {
  if (!isInt(amount) || !isInt(rate) || rate <= 0) return 0;
  const useRound = rounding === 'ROUND';
  const div = (n, d) => (useRound ? Math.trunc((2 * n + d) / (2 * d)) : Math.trunc(n / d));
  let tax = div(amount * rate, 100 + rate);
  if (isInt(deductibleRate) && deductibleRate < 100) {
    tax = div(tax * deductibleRate, 100);
  }
  return tax;
}

/**
 * 日付から年度を求める（開始月より前の月は前年）。
 * @param {string} dateStr `YYYY-MM-DD`
 * @param {number} [startMonth] 年度開始月（既定 4）
 * @returns {number}
 */
export function fiscalYear(dateStr, startMonth = 4) {
  const y = Number(String(dateStr).slice(0, 4));
  const m = Number(String(dateStr).slice(5, 7));
  return m < startMonth ? y - 1 : y;
}

/**
 * 連番を 1 進めて返す（SPEC 4.4）。呼出側のトランザクション内で使うこと。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} name 例: 'report_no:2026'
 * @returns {number}
 */
export function nextSequence(db, name) {
  const sql = 'UPDATE sequences SET value = value + 1 WHERE name = ? RETURNING value';
  let row = db.prepare(sql).get(name);
  if (!row) {
    db.prepare('INSERT OR IGNORE INTO sequences(name, value) VALUES (?, 0)').run(name);
    row = db.prepare(sql).get(name);
  }
  return Number(row.value);
}

/**
 * 申請番号 `EXP-{年度}-{5桁}` を生成する。
 * @param {number} year
 * @param {number} seq
 * @returns {string}
 */
export function formatReportNo(year, seq) {
  return `EXP-${year}-${String(seq).padStart(5, '0')}`;
}

/**
 * 仕訳番号 `JE-{年度}-{5桁}` を生成する。
 * @param {number} year
 * @param {number} seq
 * @returns {string}
 */
export function formatEntryNo(year, seq) {
  return `JE-${year}-${String(seq).padStart(5, '0')}`;
}

/**
 * CSV の文字列セルを生成する（SPEC 7.4）。必ず "…" で囲み、" は "" に、
 * 先頭が = + - @ タブ CR のいずれかなら先頭に ' を付与する（数式インジェクション対策）。
 * 金額など数値列にはこの関数を使わない。
 * @param {*} v
 * @returns {string}
 */
export function csvText(v) {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}

/**
 * 監査ログを 1 行追加する。ctx.user が無ければ user_id は NULL。
 * 成功系は呼出側の tx 内で、LOGIN_FAIL / ACCESS_DENIED 等は tx 外で呼ぶ。
 * @param {{db: import('node:sqlite').DatabaseSync, user?: {id:number}|null, ip?: string, now?: string}} ctx
 * @param {string} action SPEC 8.2 の action
 * @param {string|null} targetType 例: 'expense_reports' / 'users'
 * @param {string|number|null} targetId
 * @param {*} [detail] JSON 化して detail_json に保存
 */
export function audit(ctx, action, targetType = null, targetId = null, detail = null) {
  ctx.db.prepare(
    'INSERT INTO audit_logs(user_id, ip, action, target_type, target_id, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(...bind([
    ctx.user?.id ?? null,
    ctx.ip ?? null,
    action,
    targetType,
    targetId === null || targetId === undefined ? null : String(targetId),
    detail === null || detail === undefined ? null : JSON.stringify(detail),
    ctx.now ?? nowIso(),
  ]));
}

/**
 * クエリからページング条件を取り出す（limit 既定 50・最大 500、offset 既定 0）。
 * @param {Object<string,string>} query
 * @returns {{limit:number, offset:number}}
 */
export function paginate(query = {}) {
  let limit = toInt(query.limit);
  let offset = toInt(query.offset);
  if (limit === null || limit < 1) limit = 50;
  if (limit > 500) limit = 500;
  if (offset === null || offset < 0) offset = 0;
  return { limit, offset };
}

/**
 * JSON 文字列を安全にパースする（失敗時は fallback）。
 * @param {string|null} s
 * @param {*} [fallback]
 * @returns {*}
 */
export function parseJson(s, fallback = null) {
  if (s === null || s === undefined || s === '') return fallback;
  try { return JSON.parse(s); } catch { return fallback; }
}

/**
 * 3 桁区切りの数値表記（例: 15000 → "15,000"）。
 * @param {number} n
 * @returns {string}
 */
export function formatNumber(n) {
  return String(n ?? 0).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}
