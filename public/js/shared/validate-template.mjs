/**
 * public/js/shared/validate-template.mjs — 仕訳テンプレート定義の検証（SPEC 7.1「テンプレート保存時の検証」）
 *
 * 役割:
 *   - validateTemplate(template, masters) … 画面（#/admin/templates）とサーバ（保存 API・プレビュー）で同一の検証
 *   - 列挙値・プレースホルダ名・行ルールの既定値補完（completeLineRule）・プレースホルダ展開（expandTemplate）を
 *     エクスポートし、サーバ側の仕訳エンジン（src/engines/journal.js）からも import して使う
 *
 * 制約: ブラウザ・Node のどちらからも副作用なしで import できること（DOM / fs / sqlite を参照しない）。
 *
 * 戻り値: { ok: boolean, errors: [{path, message}], warnings: [{path, message}] }
 *   - errors が 1 件でもあれば ok=false（サーバは 422。JSON 64 KB 超は code:'PAYLOAD_TOO_LARGE' を付けるので 413 にできる）
 *   - warnings は保存可（画面で行単位に表示する）
 *   - path は `event` / `lines_json` / `lines_json[0].account_code` の形（0 始まりの添字）
 *
 * masters は GET /api/masters と同じ形（有効マスタのみ）。配列が無いキーは「存在確認できない」として存在確認を省略する。
 */

/* ------------------------------------------------------------------ */
/* 列挙値                                                              */
/* ------------------------------------------------------------------ */

export const TEMPLATE_EVENTS = ['APPROVAL', 'PAYMENT'];
export const TAX_MODES = ['EXCLUSIVE', 'INCLUSIVE'];
export const ENTRY_DATE_SOURCES = ['APPROVED_AT', 'LINE_DATE_MAX', 'SUBMITTED_AT', 'TODAY'];
export const SIDES = ['DR', 'CR'];
export const ACCOUNT_SOURCES = ['FIXED', 'CATEGORY', 'PAYMENT_METHOD', 'TAX'];
export const AMOUNT_SOURCES = ['GROSS', 'NET', 'TAX'];
export const GROUP_BYS = ['LINE', 'CATEGORY', 'PAYMENT_METHOD', 'TAX_CODE', 'DEPARTMENT', 'REPORT'];
export const DEPARTMENT_SOURCES = ['APPLICANT', 'LINE', 'FIXED', 'NONE'];
export const TAX_CODE_SOURCES = ['LINE', 'NONE', 'FIXED'];
export const PARTNER_SOURCES = ['APPLICANT', 'PAYEE', 'NONE'];
export const SETTLEMENT_TYPES = ['REIMBURSE', 'EXTERNAL', 'NONE'];
export const FILTER_KEYS = ['category_ids', 'payment_method_ids', 'tax_codes', 'settlement_types'];

/** 伝票摘要で使えるプレースホルダ */
export const ENTRY_PLACEHOLDERS = ['report_no', 'applicant_name', 'department_name', 'title', 'entry_date', 'total_amount'];
/** 行摘要で使えるプレースホルダ（伝票用も併用可） */
export const LINE_PLACEHOLDERS = [
  'category_name', 'payment_method_name', 'line_description', 'payee', 'expense_date', 'expense_date_range',
  'tax_code_name', 'invoice_no', 'line_count', 'amount',
];

/** lines_json の上限（SPEC 7.1: 64 KB 超は 413） */
export const MAX_LINES_JSON_BYTES = 64 * 1024;

/* ------------------------------------------------------------------ */
/* 共通ヘルパ（エンジンと共有）                                         */
/* ------------------------------------------------------------------ */

/**
 * 行ルールの既定値を補完して完全な形にする（SPEC 7.1 の既定値。seed.js の completeLineRule と同じ規則）。
 *   tax_code_source: CATEGORY / TAX → LINE、PAYMENT_METHOD / FIXED → NONE
 *   partner_source:  PAYMENT_METHOD → APPLICANT、他 → NONE
 * @param {object} l 行ルール（省略形可）
 * @returns {object} 全キーを持つ行ルール
 */
export function completeLineRule(l) {
  const src = l?.account_source;
  const defaultTaxSource = (src === 'CATEGORY' || src === 'TAX') ? 'LINE' : 'NONE';
  const defaultPartner = src === 'PAYMENT_METHOD' ? 'APPLICANT' : 'NONE';
  return {
    seq: l?.seq,
    side: l?.side,
    account_source: src,
    account_code: l?.account_code ?? null,
    amount_source: l?.amount_source,
    group_by: l?.group_by ?? 'REPORT',
    filter: normalizeFilter(l?.filter),
    department_source: l?.department_source ?? 'APPLICANT',
    department_id: l?.department_id ?? null,
    tax_code_source: l?.tax_code_source ?? defaultTaxSource,
    tax_code: l?.tax_code ?? null,
    partner_source: l?.partner_source ?? defaultPartner,
    description_template: l?.description_template ?? '{category_name}',
  };
}

/**
 * filter を正規化する。全キーが空なら null、そうでなければ 4 キーすべてを持つオブジェクト（空は null）。
 * 不正な型はそのまま残す（validateTemplate が検出する）。
 * @param {object|null|undefined} f
 * @returns {object|null}
 */
export function normalizeFilter(f) {
  if (f === null || f === undefined) return null;
  if (typeof f !== 'object' || Array.isArray(f)) return f;
  const out = {};
  let any = false;
  for (const k of FILTER_KEYS) {
    const v = f[k];
    if (Array.isArray(v) && v.length > 0) { out[k] = [...v]; any = true; } else out[k] = null;
  }
  // 未知キーは検証で拾えるよう保持する
  for (const k of Object.keys(f)) if (!FILTER_KEYS.includes(k)) { out[k] = f[k]; any = true; }
  return any ? out : null;
}

/**
 * テンプレート文字列に含まれるプレースホルダ名を列挙する。
 * @param {string} s
 * @returns {string[]}
 */
export function placeholderNames(s) {
  const names = [];
  String(s ?? '').replace(/\{([a-z_]+)\}/g, (m, k) => { names.push(k); return m; });
  return names;
}

/**
 * プレースホルダ展開（SPEC 7.1 に固定された実装。Function / eval 不使用）。未知名はそのまま残す。
 * @param {string} s
 * @param {object} ctx
 * @returns {string}
 */
export function expandTemplate(s, ctx) {
  return String(s ?? '').replace(/\{([a-z_]+)\}/g, (m, k) => (Object.hasOwn(ctx, k) ? String(ctx[k]) : m));
}

/**
 * lines_json（配列 or JSON 文字列）を配列に解決する。
 * @param {*} v
 * @returns {{rules: object[]|null, error: string|null}}
 */
export function parseLinesJson(v) {
  if (Array.isArray(v)) return { rules: v, error: null };
  if (typeof v === 'string') {
    try {
      const parsed = JSON.parse(v);
      if (!Array.isArray(parsed)) return { rules: null, error: 'lines_json は配列で指定してください' };
      return { rules: parsed, error: null };
    } catch {
      return { rules: null, error: 'lines_json の JSON 構文が不正です' };
    }
  }
  return { rules: null, error: 'lines_json は配列で指定してください' };
}

/**
 * UTF-8 バイト数。
 * @param {string} s
 * @returns {number}
 */
function byteLength(s) {
  return new TextEncoder().encode(s).length;
}

/**
 * 正の整数か。
 * @param {*} v
 * @returns {boolean}
 */
function isPosInt(v) {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

/* ------------------------------------------------------------------ */
/* 検証本体                                                            */
/* ------------------------------------------------------------------ */

/**
 * 仕訳テンプレート定義を検証する（SPEC 7.1 の表）。
 * @param {{code?: string, name?: string, event?: string, tax_mode?: string, entry_date_source?: string,
 *   description_template?: string|null, lines_json?: object[]|string, lines?: object[]}} template
 * @param {object} [masters] GET /api/masters と同じ形
 * @returns {{ok: boolean, errors: Array<{path: string, message: string, code?: string}>, warnings: Array<{path: string, message: string}>}}
 */
export function validateTemplate(template, masters) {
  const errors = [];
  const warnings = [];
  const err = (path, message, extra) => errors.push(extra ? { path, message, ...extra } : { path, message });
  const warn = (path, message) => warnings.push({ path, message });

  if (!template || typeof template !== 'object' || Array.isArray(template)) {
    err('', 'テンプレート定義がオブジェクトではありません');
    return { ok: false, errors, warnings };
  }

  const m = masters && typeof masters === 'object' ? masters : {};
  const has = (arr) => Array.isArray(arr);
  const accountCodes = has(m.accounts) ? new Set(m.accounts.map((a) => String(a.code))) : null;
  const departmentIds = has(m.departments) ? new Set(m.departments.map((d) => Number(d.id))) : null;
  const taxCodes = has(m.tax_codes) ? new Set(m.tax_codes.map((t) => String(t.code))) : null;
  const categoryIds = has(m.categories) ? new Set(m.categories.map((c) => Number(c.id))) : null;
  const paymentMethodIds = has(m.payment_methods) ? new Set(m.payment_methods.map((p) => Number(p.id))) : null;

  /* ---------- ヘッダ ---------- */
  if ('code' in template && !(typeof template.code === 'string' && template.code.trim() !== '' && template.code.length <= 50)) {
    err('code', 'コードは 1〜50 文字で指定してください');
  }
  if ('name' in template && !(typeof template.name === 'string' && template.name.trim() !== '' && template.name.length <= 100)) {
    err('name', '名称は 1〜100 文字で指定してください');
  }
  if (!TEMPLATE_EVENTS.includes(template.event)) err('event', `event は ${TEMPLATE_EVENTS.join(' / ')} のいずれかです`);
  if (!TAX_MODES.includes(template.tax_mode)) err('tax_mode', `tax_mode は ${TAX_MODES.join(' / ')} のいずれかです`);
  if (!ENTRY_DATE_SOURCES.includes(template.entry_date_source)) {
    err('entry_date_source', `entry_date_source は ${ENTRY_DATE_SOURCES.join(' / ')} のいずれかです`);
  } else if (template.event === 'PAYMENT' && template.entry_date_source !== 'TODAY') {
    err('entry_date_source', '支払仕訳（PAYMENT）の計上日は TODAY 固定です');
  }
  if (template.description_template !== undefined && template.description_template !== null) {
    if (typeof template.description_template !== 'string') {
      err('description_template', '伝票摘要は文字列で指定してください');
    } else {
      if (template.description_template.length > 200) err('description_template', '伝票摘要は 200 文字以内です');
      const unknown = placeholderNames(template.description_template).filter((k) => !ENTRY_PLACEHOLDERS.includes(k));
      if (unknown.length) {
        err('description_template', `伝票摘要に使えないプレースホルダがあります: ${[...new Set(unknown)].map((k) => `{${k}}`).join(' ')}（使用可: ${ENTRY_PLACEHOLDERS.map((k) => `{${k}}`).join(' ')}）`);
      }
    }
  }

  /* ---------- 行ルール ---------- */
  const { rules: rawRules, error: parseError } = parseLinesJson(template.lines_json ?? template.lines);
  if (parseError) {
    err('lines_json', parseError);
    return { ok: false, errors, warnings };
  }
  if (rawRules.length === 0) {
    err('lines_json', '行ルールを 1 件以上定義してください（借方・貸方 各 1 行以上）');
    return { ok: false, errors, warnings };
  }
  const jsonBytes = byteLength(JSON.stringify(rawRules));
  if (jsonBytes > MAX_LINES_JSON_BYTES) {
    err('lines_json', `行ルールの JSON が大きすぎます（${jsonBytes} バイト。上限 ${MAX_LINES_JSON_BYTES} バイト）`, { code: 'PAYLOAD_TOO_LARGE' });
  }

  const rules = [];
  const lineAllowed = new Set([...LINE_PLACEHOLDERS, ...ENTRY_PLACEHOLDERS]);
  rawRules.forEach((raw, i) => {
    const p = (k) => `lines_json[${i}].${k}`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      err(`lines_json[${i}]`, '行ルールがオブジェクトではありません');
      return;
    }
    const r = completeLineRule(raw);
    rules.push(r);

    if (r.seq !== i + 1) err(p('seq'), `seq は 1 からの連番で指定してください（期待値 ${i + 1}）`);
    if (!SIDES.includes(r.side)) err(p('side'), 'side は DR / CR のいずれかです');
    if (!ACCOUNT_SOURCES.includes(r.account_source)) err(p('account_source'), `account_source は ${ACCOUNT_SOURCES.join(' / ')} のいずれかです`);
    if (!AMOUNT_SOURCES.includes(r.amount_source)) err(p('amount_source'), `amount_source は ${AMOUNT_SOURCES.join(' / ')} のいずれかです`);
    if (!GROUP_BYS.includes(r.group_by)) err(p('group_by'), `group_by は ${GROUP_BYS.join(' / ')} のいずれかです`);
    if (!DEPARTMENT_SOURCES.includes(r.department_source)) err(p('department_source'), `department_source は ${DEPARTMENT_SOURCES.join(' / ')} のいずれかです`);
    if (!TAX_CODE_SOURCES.includes(r.tax_code_source)) err(p('tax_code_source'), `tax_code_source は ${TAX_CODE_SOURCES.join(' / ')} のいずれかです`);
    if (!PARTNER_SOURCES.includes(r.partner_source)) err(p('partner_source'), `partner_source は ${PARTNER_SOURCES.join(' / ')} のいずれかです`);

    // FIXED 系の必須と存在
    if (r.account_source === 'FIXED') {
      if (!(typeof r.account_code === 'string' && r.account_code.trim() !== '')) err(p('account_code'), 'account_source=FIXED では科目コードが必須です');
      else if (accountCodes && !accountCodes.has(r.account_code)) err(p('account_code'), `科目 ${r.account_code} は存在しないか無効です`);
    } else if (r.account_code !== null && r.account_code !== undefined && r.account_code !== '') {
      warn(p('account_code'), 'account_source が FIXED 以外のため account_code は使われません');
    }
    if (r.department_source === 'FIXED') {
      if (!isPosInt(r.department_id)) err(p('department_id'), 'department_source=FIXED では部門 ID が必須です');
      else if (departmentIds && !departmentIds.has(r.department_id)) err(p('department_id'), `部門 ID ${r.department_id} は存在しないか無効です`);
    }
    if (r.tax_code_source === 'FIXED') {
      if (!(typeof r.tax_code === 'string' && r.tax_code.trim() !== '')) err(p('tax_code'), 'tax_code_source=FIXED では税区分コードが必須です');
      else if (taxCodes && !taxCodes.has(r.tax_code)) err(p('tax_code'), `税区分 ${r.tax_code} は存在しないか無効です`);
    }

    // 組合せ制約
    if (r.partner_source === 'PAYEE' && r.group_by !== 'LINE') err(p('partner_source'), 'partner_source=PAYEE は group_by=LINE のときのみ使えます');
    if (r.group_by === 'DEPARTMENT' && r.department_source !== 'LINE') err(p('department_source'), 'group_by=DEPARTMENT では department_source=LINE を指定してください');
    if (template.tax_mode === 'INCLUSIVE') {
      if (r.amount_source === 'NET' || r.amount_source === 'TAX') err(p('amount_source'), '税込経理（INCLUSIVE）では NET / TAX は使えません');
      if (r.account_source === 'TAX') err(p('account_source'), '税込経理（INCLUSIVE）では account_source=TAX は使えません');
    }
    if (r.account_source === 'TAX' && r.amount_source !== 'TAX') warn(p('amount_source'), 'account_source=TAX（仮払消費税）の行は通常 amount_source=TAX にします');
    if (template.event === 'PAYMENT' && (r.amount_source === 'NET' || r.amount_source === 'TAX')) {
      warn(p('amount_source'), '支払仕訳（PAYMENT）で NET / TAX を使うと未払金の消込額と一致しません');
    }

    // filter
    const f = r.filter;
    if (f !== null) {
      if (typeof f !== 'object' || Array.isArray(f)) {
        err(p('filter'), 'filter はオブジェクトまたは null で指定してください');
      } else {
        for (const k of Object.keys(f)) {
          if (!FILTER_KEYS.includes(k)) { err(p(`filter.${k}`), `filter に未知のキーがあります（使用可: ${FILTER_KEYS.join(' / ')}）`); continue; }
          const v = f[k];
          if (v === null) continue;
          if (!Array.isArray(v)) { err(p(`filter.${k}`), `filter.${k} は配列または null で指定してください`); continue; }
          v.forEach((x, j) => {
            const q = p(`filter.${k}[${j}]`);
            if (k === 'category_ids') {
              if (!isPosInt(x)) err(q, '経費区分 ID は正の整数です');
              else if (categoryIds && !categoryIds.has(x)) err(q, `経費区分 ID ${x} は存在しないか無効です`);
            } else if (k === 'payment_method_ids') {
              if (!isPosInt(x)) err(q, '支払方法 ID は正の整数です');
              else if (paymentMethodIds && !paymentMethodIds.has(x)) err(q, `支払方法 ID ${x} は存在しないか無効です`);
            } else if (k === 'tax_codes') {
              if (typeof x !== 'string' || x === '') err(q, '税区分コードは文字列です');
              else if (taxCodes && !taxCodes.has(x)) err(q, `税区分 ${x} は存在しないか無効です`);
            } else if (k === 'settlement_types') {
              if (!SETTLEMENT_TYPES.includes(x)) err(q, `settlement_types は ${SETTLEMENT_TYPES.join(' / ')} のいずれかです`);
            }
          });
        }
      }
    }

    // 行摘要
    if (r.description_template !== null && r.description_template !== undefined) {
      if (typeof r.description_template !== 'string') {
        err(p('description_template'), '行摘要は文字列で指定してください');
      } else {
        if (r.description_template.length > 200) err(p('description_template'), '行摘要は 200 文字以内です');
        const unknown = placeholderNames(r.description_template).filter((k) => !lineAllowed.has(k));
        if (unknown.length) {
          err(p('description_template'), `行摘要に使えないプレースホルダがあります: ${[...new Set(unknown)].map((k) => `{${k}}`).join(' ')}`);
        }
      }
    }
  });

  /* ---------- 行群の検証 ---------- */
  const drCount = rules.filter((r) => r.side === 'DR').length;
  const crCount = rules.filter((r) => r.side === 'CR').length;
  if (drCount === 0) err('lines_json', '借方（DR）の行ルールが 1 件以上必要です');
  if (crCount === 0) err('lines_json', '貸方（CR）の行ルールが 1 件以上必要です');

  if (template.tax_mode === 'EXCLUSIVE' && !rules.some((r) => r.amount_source === 'NET' || r.amount_source === 'TAX')) {
    warn('tax_mode', '税抜経理（EXCLUSIVE）ですが NET / TAX を使う行がありません（税込計上になります）');
  }

  // 構造検証: filter が同一の行群ごとに (NET 係数, TAX 係数) を DR − CR で比較。GROSS=(1,1) NET=(1,0) TAX=(0,1)
  const coef = { GROSS: [1, 1], NET: [1, 0], TAX: [0, 1] };
  const groups = new Map();
  for (const r of rules) {
    if (!SIDES.includes(r.side) || !coef[r.amount_source]) continue;
    const sig = JSON.stringify(canonicalFilter(r.filter));
    if (!groups.has(sig)) groups.set(sig, { net: 0, tax: 0, label: describeFilter(r.filter) });
    const g = groups.get(sig);
    const s = r.side === 'DR' ? 1 : -1;
    g.net += s * coef[r.amount_source][0];
    g.tax += s * coef[r.amount_source][1];
  }
  for (const g of groups.values()) {
    if (g.net !== 0 || g.tax !== 0) {
      warn('lines_json', `構造的に貸借不一致になります（${g.label}: NET 係数差 ${g.net}、TAX 係数差 ${g.tax}。GROSS = NET + TAX として DR と CR を揃えてください）`);
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}

/**
 * filter を比較用に正規化する（配列はソート、空は null）。
 * @param {object|null} f
 * @returns {object|null}
 */
function canonicalFilter(f) {
  if (!f || typeof f !== 'object') return null;
  const out = {};
  for (const k of FILTER_KEYS) {
    const v = f[k];
    out[k] = Array.isArray(v) && v.length ? [...v].map(String).sort() : null;
  }
  return out;
}

/**
 * filter の表示用ラベル。
 * @param {object|null} f
 * @returns {string}
 */
function describeFilter(f) {
  if (!f || typeof f !== 'object') return 'filter なし';
  const parts = [];
  for (const k of FILTER_KEYS) if (Array.isArray(f[k]) && f[k].length) parts.push(`${k}=[${f[k].join(',')}]`);
  return parts.length ? `filter ${parts.join(' ')}` : 'filter なし';
}
