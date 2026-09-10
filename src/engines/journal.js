/**
 * src/engines/journal.js — 仕訳エンジン（純関数。SPEC 7.2）
 *
 * 役割:
 *   generateJournal({ report, lines, template, masters, applicant, entryDate, now })
 *     → { ok:true, entry:{event, entry_date, entry_date_source, description, total_debit, total_credit}, lines:[...] }
 *     | { ok:false, error:{ code:'NO_TARGET_LINES'|'JOURNAL_UNBALANCED'|'TAX_ACCOUNT_MISSING'|'VALIDATION', message, details } }
 *
 * 規約（SPEC 4.3 / 7.2）:
 *   - 金額は明細値の合算のみ（GROSS=Σamount、NET=Σ(amount−tax_amount)、TAX=Σtax_amount）。税の再計算・再丸めはしない
 *   - 実効グループキー = group_by のキー ∪ account_source が要するキー ∪ tax_code_source=LINE→tax_code
 *                        ∪ department_source=LINE→department_id ∪ partner_source=PAYEE→line
 *   - 金額 0 の行は出力しない。全行 0 件なら NO_TARGET_LINES。借方≠貸方なら JOURNAL_UNBALANCED（details にヒント）
 *   - 集約行の明細単位プレースホルダ: グループ内で値が一意ならその値、複数なら先頭明細（seq 最小）の値 + 「 他N件」
 *     （N = 他の値の種類数）、空なら空文字
 *
 * 入力の形:
 *   report    … expense_reports の行 + applicant_name / department_code / department_name（任意）
 *   lines     … expense_lines の行 + category_name / category_code / category_account_code
 *               / payment_method_name / payment_method_credit_account_code / payment_method_settlement_type
 *               / tax_code_name / tax_rate / tax_account_code / department_code / department_name
 *   template  … { event, tax_mode, entry_date_source, description_template, lines_json(配列 or JSON 文字列) }
 *   masters   … { accounts:[{code,name}], departments:[{id,code,name}], tax_codes:[{code,name,rate,tax_account_code}], users:[{id,name}] }
 *               （FIXED 指定や名称スナップショットの解決に使う。GET /masters の形でよい）
 *   applicant … { id, name, department_id }
 *   entryDate … entry_date_source=TODAY（PAYMENT は常に TODAY）のときのみ採用する `YYYY-MM-DD`
 *   now       … 現在日時（ISO 文字列。省略時は現在時刻）
 *
 * DB や HTTP には依存しない。
 */

import {
  ACCOUNT_SOURCES, AMOUNT_SOURCES, GROUP_BYS, SIDES,
  completeLineRule, expandTemplate, parseLinesJson,
} from '../../public/js/shared/validate-template.mjs';

/**
 * 3 桁区切り。
 * @param {number} n
 * @returns {string}
 */
export function formatAmount(n) {
  return String(n ?? 0).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * 現在日付（JST）を `YYYY-MM-DD` で返す（now が ISO 文字列ならその先頭 10 桁）。
 * @param {string|Date|undefined} now
 * @returns {string}
 */
function dateOfNow(now) {
  if (typeof now === 'string' && now.length >= 10) return now.slice(0, 10);
  const d = now instanceof Date ? now : new Date();
  const t = new Date(d.getTime() + 9 * 60 * 60 * 1000);
  const p = (x) => String(x).padStart(2, '0');
  return `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())}`;
}

/**
 * ISO 日時 / 日付文字列から `YYYY-MM-DD` を取り出す（無ければ null）。
 * @param {*} v
 * @returns {string|null}
 */
function dateOf(v) {
  if (typeof v !== 'string' || v.length < 10) return null;
  const s = v.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

/**
 * 計上日を決める（SPEC 7.1 entry_date_source。PAYMENT は TODAY 固定）。
 * @param {object} template
 * @param {object} report
 * @param {object[]} lines
 * @param {string|undefined} entryDate
 * @param {string} todayStr
 * @returns {{entry_date: string, source: string}}
 */
export function resolveEntryDate(template, report, lines, entryDate, todayStr) {
  const source = template.event === 'PAYMENT' ? 'TODAY' : (template.entry_date_source ?? 'APPROVED_AT');
  let d = null;
  switch (source) {
    case 'TODAY': d = dateOf(entryDate) ?? todayStr; break;
    case 'APPROVED_AT': d = dateOf(report?.decided_at); break;
    case 'SUBMITTED_AT': d = dateOf(report?.submitted_at); break;
    case 'LINE_DATE_MAX': {
      const ds = lines.map((l) => dateOf(l.expense_date)).filter(Boolean).sort();
      d = ds.length ? ds[ds.length - 1] : null;
      break;
    }
    default: d = null;
  }
  return { entry_date: d ?? todayStr, source };
}

/**
 * 明細が filter に一致するか（空 / null = 全明細）。
 * @param {object} line 正規化済み明細
 * @param {object|null} filter
 * @returns {boolean}
 */
export function lineMatchesFilter(line, filter) {
  if (!filter) return true;
  const inList = (arr, v) => !Array.isArray(arr) || arr.length === 0 || arr.map(String).includes(String(v));
  return inList(filter.category_ids, line.category_id)
    && inList(filter.payment_method_ids, line.payment_method_id)
    && inList(filter.tax_codes, line.tax_code)
    && inList(filter.settlement_types, line.payment_method_settlement_type);
}

/** group_by → キー */
const GROUP_KEYS = {
  LINE: ['line'], CATEGORY: ['category_id'], PAYMENT_METHOD: ['payment_method_id'],
  TAX_CODE: ['tax_code'], DEPARTMENT: ['department_id'], REPORT: [],
};
/** account_source → 必要なキー */
const ACCOUNT_KEYS = { FIXED: [], CATEGORY: ['category_id'], PAYMENT_METHOD: ['payment_method_id'], TAX: ['tax_code'] };
/** キーの並び順（決定的な出力順のため） */
const KEY_ORDER = ['line', 'category_id', 'payment_method_id', 'tax_code', 'department_id'];

/**
 * 行ルールの実効グループキーを求める（SPEC 7.2 の 2）。
 * @param {object} rule 既定値補完済みの行ルール
 * @returns {string[]} KEY_ORDER 順のキー名
 */
export function effectiveGroupKeys(rule) {
  const keys = new Set([...(GROUP_KEYS[rule.group_by] ?? []), ...(ACCOUNT_KEYS[rule.account_source] ?? [])]);
  if (rule.tax_code_source === 'LINE') keys.add('tax_code');
  if (rule.department_source === 'LINE') keys.add('department_id');
  if (rule.partner_source === 'PAYEE') keys.add('line');
  return KEY_ORDER.filter((k) => keys.has(k));
}

/**
 * 明細からキー値を取り出す（'line' は seq）。
 * @param {object} line
 * @param {string} key
 * @returns {*}
 */
function keyValue(line, key) {
  return key === 'line' ? line.seq : line[key];
}

/**
 * キー値の比較（null 先頭 → 数値 → 文字列）。
 * @param {*} a
 * @param {*} b
 * @returns {number}
 */
function compareKeyValue(a, b) {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a) < String(b) ? -1 : 1;
}

/**
 * 集約行での明細単位プレースホルダの値解決（SPEC 7.1）。
 * 値が一意ならその値、複数なら先頭明細の値 + 「 他N件」（N = 他の値の種類数）、空なら空文字。
 * @param {Array<*>} values seq 順の値
 * @returns {string}
 */
export function aggregateValue(values) {
  const distinct = [];
  for (const v of values) {
    const s = v === null || v === undefined ? '' : String(v).trim();
    if (s === '' || distinct.includes(s)) continue;
    distinct.push(s);
  }
  if (distinct.length === 0) return '';
  if (distinct.length === 1) return distinct[0];
  return `${distinct[0]} 他${distinct.length - 1}件`;
}

/**
 * `min〜max`（同日なら 1 つ）。
 * @param {string[]} dates
 * @returns {string}
 */
export function dateRange(dates) {
  const ds = dates.filter(Boolean).map(String).sort();
  if (!ds.length) return '';
  return ds[0] === ds[ds.length - 1] ? ds[0] : `${ds[0]}〜${ds[ds.length - 1]}`;
}

/**
 * 仕訳を生成する（SPEC 7.2 の 1〜8）。
 * @param {{report: object, lines: object[], template: object, masters?: object, applicant?: object, entryDate?: string, now?: string}} input
 * @returns {{ok: true, entry: object, lines: object[]} | {ok: false, error: {code: string, message: string, details: *}}}
 */
export function generateJournal(input) {
  const { report, template, masters, applicant, entryDate, now } = input ?? {};
  const fail = (code, message, details = {}) => ({ ok: false, error: { code, message, details } });

  /* ---------- 入力の最低限の検査 ---------- */
  if (!report || typeof report !== 'object') return fail('VALIDATION', '申請（report）が指定されていません');
  if (!template || typeof template !== 'object') return fail('VALIDATION', 'テンプレート（template）が指定されていません');
  const { rules: rawRules, error: parseError } = parseLinesJson(template.lines_json ?? template.lines);
  if (parseError) return fail('VALIDATION', parseError, [{ path: 'lines_json', message: parseError }]);
  const rules = rawRules.map(completeLineRule);
  for (let i = 0; i < rules.length; i++) {
    const r = rules[i];
    if (!SIDES.includes(r.side) || !ACCOUNT_SOURCES.includes(r.account_source) || !AMOUNT_SOURCES.includes(r.amount_source) || !GROUP_BYS.includes(r.group_by)) {
      return fail('VALIDATION', `行ルール ${i + 1} の列挙値が不正です（side / account_source / amount_source / group_by）`, [{ path: `lines_json[${i}]`, message: '列挙値が不正です' }]);
    }
  }

  /* ---------- マスタ索引 ---------- */
  const m = masters ?? {};
  const accountMap = new Map((m.accounts ?? []).map((a) => [String(a.code), a]));
  const deptMap = new Map((m.departments ?? []).map((d) => [Number(d.id), d]));
  const taxMap = new Map((m.tax_codes ?? []).map((t) => [String(t.code), t]));
  const userMap = new Map((m.users ?? []).map((u) => [Number(u.id), u]));
  const accountName = (code, fallback) => accountMap.get(String(code))?.name ?? fallback ?? '';

  /* ---------- 申請者・申請部門 ---------- */
  const applicantId = applicant?.id ?? report.applicant_id ?? null;
  const applicantName = applicant?.name ?? report.applicant_name ?? userMap.get(Number(applicantId))?.name ?? '';
  const reportDeptId = report.department_id ?? applicant?.department_id ?? null;
  const reportDept = reportDeptId === null ? null : (deptMap.get(Number(reportDeptId)) ?? null);
  const reportDeptCode = report.department_code ?? reportDept?.code ?? '';
  const reportDeptName = report.department_name ?? reportDept?.name ?? '';

  /* ---------- 明細の正規化 ---------- */
  const lines = (input.lines ?? []).map((l) => {
    const deptId = l.department_id ?? reportDeptId;
    const dept = deptId === null || deptId === undefined ? null : deptMap.get(Number(deptId));
    return {
      ...l,
      id: l.id === undefined || l.id === null ? null : Number(l.id),
      seq: Number(l.seq),
      amount: Number(l.amount ?? 0),
      tax_amount: Number(l.tax_amount ?? 0),
      category_id: l.category_id === undefined || l.category_id === null ? null : Number(l.category_id),
      payment_method_id: l.payment_method_id === undefined || l.payment_method_id === null ? null : Number(l.payment_method_id),
      tax_code: l.tax_code ?? null,
      department_id: deptId === undefined ? null : deptId,
      department_code: l.department_code ?? (l.department_id == null ? reportDeptCode : dept?.code) ?? '',
      department_name: l.department_name ?? (l.department_id == null ? reportDeptName : dept?.name) ?? '',
      tax_rate: l.tax_rate ?? taxMap.get(String(l.tax_code))?.rate ?? null,
      tax_code_name: l.tax_code_name ?? taxMap.get(String(l.tax_code))?.name ?? '',
      tax_account_code: l.tax_account_code !== undefined ? l.tax_account_code : (taxMap.get(String(l.tax_code))?.tax_account_code ?? null),
    };
  }).sort((a, b) => a.seq - b.seq);

  /* ---------- 計上日・伝票摘要 ---------- */
  const todayStr = dateOfNow(now);
  const { entry_date: entryDateStr, source: entryDateSource } = resolveEntryDate(template, report, lines, entryDate, todayStr);
  const totalAmount = report.total_amount ?? lines.reduce((s, l) => s + l.amount, 0);
  const entryCtx = {
    report_no: report.report_no ?? '',
    applicant_name: applicantName,
    department_name: reportDeptName,
    title: report.title ?? '',
    entry_date: entryDateStr,
    total_amount: formatAmount(totalAmount),
  };
  const descriptionTemplate = template.description_template ?? '{report_no} {title}';
  const description = expandTemplate(descriptionTemplate, entryCtx).trim();

  /* ---------- 行生成 ---------- */
  const out = [];
  const covered = { DR: new Set(), CR: new Set() };

  for (const rule of rules) {
    const target = lines.filter((l) => lineMatchesFilter(l, rule.filter));
    for (const l of target) covered[rule.side].add(l.seq);
    if (!target.length) continue;

    const keys = effectiveGroupKeys(rule);
    const groups = new Map();
    for (const l of target) {
      const kv = keys.map((k) => keyValue(l, k));
      const sig = JSON.stringify(kv);
      if (!groups.has(sig)) groups.set(sig, { kv, lines: [] });
      groups.get(sig).lines.push(l);
    }
    const ordered = [...groups.values()].sort((a, b) => {
      for (let i = 0; i < keys.length; i++) {
        const c = compareKeyValue(a.kv[i], b.kv[i]);
        if (c !== 0) return c;
      }
      return a.lines[0].seq - b.lines[0].seq;
    });

    for (const g of ordered) {
      const gl = g.lines;
      const first = gl[0];
      const sumGross = gl.reduce((s, l) => s + l.amount, 0);
      const sumTax = gl.reduce((s, l) => s + l.tax_amount, 0);
      const sumNet = sumGross - sumTax;
      const amount = rule.amount_source === 'GROSS' ? sumGross : rule.amount_source === 'NET' ? sumNet : sumTax;
      if (amount === 0) continue;                                  // 5. 金額 0 の行は出力しない
      if (amount < 0) {
        return fail('VALIDATION', `行ルール ${rule.seq} の金額が負になりました（明細の税額が金額を超えています）`, [{ path: `lines_json[${rule.seq - 1}]`, message: '金額が負です' }]);
      }

      // 科目
      let accountCode = null;
      let acctName = '';
      switch (rule.account_source) {
        case 'FIXED': accountCode = rule.account_code; acctName = accountName(accountCode); break;
        case 'CATEGORY': accountCode = first.category_account_code ?? null; acctName = accountName(accountCode, first.category_account_name); break;
        case 'PAYMENT_METHOD': accountCode = first.payment_method_credit_account_code ?? null; acctName = accountName(accountCode, first.payment_method_account_name); break;
        case 'TAX': {
          accountCode = first.tax_account_code ?? null;
          if (!accountCode) {
            return fail('TAX_ACCOUNT_MISSING',
              `税区分 ${first.tax_code ?? ''} に仮払消費税科目が設定されていません（行ルール ${rule.seq}）`,
              { rule_seq: rule.seq, tax_code: first.tax_code ?? null, line_seqs: gl.map((l) => l.seq) });
          }
          acctName = accountName(accountCode);
          break;
        }
        default: break;
      }
      if (!accountCode) {
        return fail('VALIDATION', `行ルール ${rule.seq} の科目を決定できません（${rule.account_source}）`, [{ path: `lines_json[${rule.seq - 1}].account_source`, message: '科目を決定できません' }]);
      }

      // 部門
      let deptId = null; let deptCode = null; let deptName = null;
      if (rule.department_source === 'APPLICANT') {
        deptId = reportDeptId; deptCode = reportDeptCode || null; deptName = reportDeptName || null;
      } else if (rule.department_source === 'LINE') {
        deptId = first.department_id ?? null; deptCode = first.department_code || null; deptName = first.department_name || null;
      } else if (rule.department_source === 'FIXED') {
        const d = deptMap.get(Number(rule.department_id));
        deptId = rule.department_id ?? null; deptCode = d?.code ?? null; deptName = d?.name ?? null;
      }
      if (deptId !== null && deptId !== undefined) deptId = Number(deptId);
      else deptId = null;

      // 税区分
      let tax = null;                                              // { code, name, rate }
      if (rule.tax_code_source === 'LINE' && first.tax_code) {
        tax = { code: first.tax_code, name: first.tax_code_name ?? '', rate: first.tax_rate ?? null };
      } else if (rule.tax_code_source === 'FIXED' && rule.tax_code) {
        const t = taxMap.get(String(rule.tax_code));
        tax = { code: rule.tax_code, name: t?.name ?? '', rate: t?.rate ?? null };
      }
      const taxAmount = (rule.amount_source === 'GROSS' && rule.tax_code_source !== 'NONE') ? sumTax : 0;
      const taxCalcKind = rule.amount_source === 'NET' ? 'SEPARATE' : (rule.amount_source === 'GROSS' && tax ? 'INCLUDED' : 'NA');

      // 相手先
      let partnerUserId = null; let partnerName = null;
      if (rule.partner_source === 'APPLICANT') {
        partnerUserId = applicantId === null ? null : Number(applicantId); partnerName = applicantName || null;
      } else if (rule.partner_source === 'PAYEE') {
        partnerName = first.payee ? String(first.payee) : null;
      }

      // 行摘要
      const ctx = {
        ...entryCtx,
        category_name: aggregateValue(gl.map((l) => l.category_name)),
        payment_method_name: aggregateValue(gl.map((l) => l.payment_method_name)),
        line_description: aggregateValue(gl.map((l) => l.description)),
        payee: aggregateValue(gl.map((l) => l.payee)),
        expense_date: aggregateValue(gl.map((l) => l.expense_date)),
        expense_date_range: dateRange(gl.map((l) => l.expense_date)),
        tax_code_name: aggregateValue(gl.map((l) => l.tax_code_name)),
        invoice_no: aggregateValue(gl.map((l) => l.invoice_no)),
        line_count: gl.length,
        amount: formatAmount(amount),
      };
      const lineDescription = expandTemplate(rule.description_template ?? '{category_name}', ctx).replace(/\s+/g, ' ').trim();

      out.push({
        seq: 0,
        rule_seq: rule.seq,
        side: rule.side,
        account_code: String(accountCode),
        account_name: acctName ?? '',
        department_id: deptId,
        department_code: deptCode,
        department_name: deptName,
        partner_user_id: partnerUserId,
        partner_name: partnerName,
        tax_code: tax?.code ?? null,
        tax_rate: tax ? (tax.rate === null || tax.rate === undefined ? null : Number(tax.rate)) : null,
        tax_amount: taxAmount,
        tax_calc_kind: taxCalcKind,
        amount,
        description: lineDescription,
        source_line_ids: gl.map((l) => l.id).filter((id) => id !== null),
        source_line_seqs: gl.map((l) => l.seq),
      });
    }
  }

  /* ---------- 行番号・集計 ---------- */
  out.forEach((row, i) => { row.seq = i + 1; });
  const totalDebit = out.filter((r) => r.side === 'DR').reduce((s, r) => s + r.amount, 0);
  const totalCredit = out.filter((r) => r.side === 'CR').reduce((s, r) => s + r.amount, 0);
  const entry = {
    event: template.event,
    entry_date: entryDateStr,
    entry_date_source: entryDateSource,
    description,
    total_debit: totalDebit,
    total_credit: totalCredit,
  };

  if (out.length === 0) {
    return fail('NO_TARGET_LINES', '対象となる明細がありません（テンプレートの filter を確認してください）', {
      line_count: lines.length,
      entry,
      lines: [],
    });
  }

  if (totalDebit !== totalCredit) {
    const allSeqs = lines.map((l) => l.seq);
    const uncovered = {
      DR: allSeqs.filter((s) => !covered.DR.has(s)),
      CR: allSeqs.filter((s) => !covered.CR.has(s)),
    };
    const bd = new Map();
    for (const r of out) {
      const k = `${r.account_code}\u0000${r.tax_code ?? ''}`;
      if (!bd.has(k)) bd.set(k, { account_code: r.account_code, account_name: r.account_name, tax_code: r.tax_code, debit: 0, credit: 0, difference: 0 });
      const b = bd.get(k);
      if (r.side === 'DR') b.debit += r.amount; else b.credit += r.amount;
      b.difference = b.debit - b.credit;
    }
    const hints = [];
    if (uncovered.DR.length) hints.push(`借方側で採用行ルールが 0 件の明細: seq ${uncovered.DR.join(', ')}（DR 行ルールの filter を確認してください）`);
    if (uncovered.CR.length) hints.push(`貸方側で採用行ルールが 0 件の明細: seq ${uncovered.CR.join(', ')}（CR 行ルールの filter を確認してください）`);
    if (!uncovered.DR.length && !uncovered.CR.length) {
      hints.push('全明細が両側で採用されています。amount_source の組合せ（GROSS = NET + TAX）が DR と CR で揃っているか確認してください');
    }
    const diff = totalDebit - totalCredit;
    return fail('JOURNAL_UNBALANCED',
      `借方合計 ${formatAmount(totalDebit)} と貸方合計 ${formatAmount(totalCredit)} が一致しません（差額 ${formatAmount(Math.abs(diff))}、${diff > 0 ? '借方' : '貸方'}が大きい）`,
      {
        difference: diff,
        total_debit: totalDebit,
        total_credit: totalCredit,
        uncovered_lines: uncovered,
        breakdown: [...bd.values()],
        hints,
        entry,
        lines: out,
      });
  }

  return { ok: true, entry, lines: out };
}
