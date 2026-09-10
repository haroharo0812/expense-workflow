/**
 * tests/journal-engine.test.js — 仕訳エンジン（src/engines/journal.js）と validateTemplate の単体テスト
 *
 *   - SPEC 7.2 の例（旅費 10,000 + 会議費 5,000 → 9,091 / 4,546 / 1,363 = 15,000）
 *   - 税区分混在の分割、PAYMENT_METHOD 混在の自動分割（実効グループキー）、J_LINE の明細別、J_PAY の filter で ADV 除外
 *   - 0 行（NO_TARGET_LINES）、貸借不一致とヒント、TAX_ACCOUNT_MISSING、プレースホルダ解決、tax_calc_kind、計上日
 *   - validateTemplate の 7.1 検証表（エラー・警告・構造的貸借検証）
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  aggregateValue, dateRange, effectiveGroupKeys, generateJournal, lineMatchesFilter, resolveEntryDate,
} from '../src/engines/journal.js';
import { validateTemplate } from '../public/js/shared/validators.mjs';
import { completeLineRule, expandTemplate } from '../public/js/shared/validate-template.mjs';

/* ------------------------------------------------------------------ */
/* フィクスチャ                                                        */
/* ------------------------------------------------------------------ */

const masters = {
  accounts: [
    { code: '1120', name: '普通預金', kind: 'ASSET' }, { code: '1310', name: '仮払消費税', kind: 'ASSET' }, { code: '1320', name: '仮払金', kind: 'ASSET' },
    { code: '2110', name: '未払金', kind: 'LIABILITY' }, { code: '2130', name: '未払金（法人カード）', kind: 'LIABILITY' },
    { code: '6110', name: '旅費交通費', kind: 'EXPENSE' }, { code: '6140', name: '会議費', kind: 'EXPENSE' },
  ],
  departments: [{ id: 1, code: 'EXEC', name: '経営（役員室）' }, { id: 2, code: 'SALES', name: '営業部' }, { id: 3, code: 'DEV', name: '開発部' }],
  tax_codes: [
    { code: 'T10', name: '課税仕入10%', rate: 10, deductible_rate: 100, tax_account_code: '1310' },
    { code: 'T08', name: '課税仕入8%（軽減）', rate: 8, deductible_rate: 100, tax_account_code: '1310' },
    { code: 'TEX', name: '非課税', rate: 0, deductible_rate: 100, tax_account_code: null },
    { code: 'TBAD', name: '科目未設定', rate: 10, deductible_rate: 100, tax_account_code: null },
  ],
  categories: [{ id: 1, code: 'TRAVEL', name: '旅費交通費', account_code: '6110' }, { id: 4, code: 'MEETING', name: '会議費', account_code: '6140' }],
  payment_methods: [
    { id: 1, code: 'CASH', name: '立替払い', credit_account_code: '2110', settlement_type: 'REIMBURSE' },
    { id: 2, code: 'CARD', name: '法人カード', credit_account_code: '2130', settlement_type: 'EXTERNAL' },
    { id: 3, code: 'ADV', name: '仮払金精算', credit_account_code: '1320', settlement_type: 'NONE' },
  ],
  users: [{ id: 5, name: '山田 花子' }],
};
const CAT = { TRAVEL: masters.categories[0], MEETING: masters.categories[1] };
const PM = { CASH: masters.payment_methods[0], CARD: masters.payment_methods[1], ADV: masters.payment_methods[2] };
const TAX = Object.fromEntries(masters.tax_codes.map((t) => [t.code, t]));
const DEPT = Object.fromEntries(masters.departments.map((d) => [d.code, d]));

const report = {
  id: 2, report_no: 'EXP-2026-00002', applicant_id: 5, department_id: 2, title: '展示会出張', purpose: '',
  total_amount: 15000, total_tax: 1363, status: 'APPROVED',
  submitted_at: '2026-09-01T10:00:00+09:00', decided_at: '2026-09-03T11:00:00+09:00',
};
const applicant = { id: 5, name: '山田 花子', department_id: 2 };
const NOW = '2026-09-05T12:00:00+09:00';

/**
 * エンジン入力形の明細を作る。
 * @param {number} seq
 * @param {object} cat
 * @param {object} pm
 * @param {string} tax
 * @param {number} amount
 * @param {number} taxAmount
 * @param {object} [extra]
 * @returns {object}
 */
function line(seq, cat, pm, tax, amount, taxAmount, extra = {}) {
  const deptCode = extra.department_code ?? 'SALES';
  const t = TAX[tax];
  return {
    id: 100 + seq, report_id: 2, seq, expense_date: extra.expense_date ?? '2026-08-20',
    category_id: cat.id, payment_method_id: pm.id, tax_code: tax,
    department_id: extra.department_id ?? DEPT[deptCode].id, amount, tax_amount: taxAmount,
    tax_amount_is_manual: 0, has_qualified_invoice: 1,
    payee: extra.payee ?? null, description: extra.description ?? null, invoice_no: extra.invoice_no ?? null,
    category_code: cat.code, category_name: cat.name, category_account_code: cat.account_code,
    payment_method_code: pm.code, payment_method_name: pm.name, payment_method_credit_account_code: pm.credit_account_code,
    payment_method_settlement_type: pm.settlement_type,
    tax_code_name: t.name, tax_rate: t.rate, tax_account_code: t.tax_account_code,
    department_code: DEPT[deptCode].code, department_name: DEPT[deptCode].name,
  };
}

/** SPEC 10.1 の 4 テンプレート（seed.js と同じ定義） */
const J_STD = {
  code: 'J_STD', name: '標準（税抜経理）', event: 'APPROVAL', tax_mode: 'EXCLUSIVE', entry_date_source: 'APPROVED_AT',
  description_template: '経費精算 {report_no} {applicant_name}',
  lines_json: [
    { seq: 1, side: 'DR', account_source: 'CATEGORY', amount_source: 'NET', group_by: 'CATEGORY', tax_code_source: 'LINE', description_template: '{category_name}' },
    { seq: 2, side: 'DR', account_source: 'TAX', amount_source: 'TAX', group_by: 'TAX_CODE', tax_code_source: 'LINE', description_template: '仮払消費税 {tax_code_name}' },
    { seq: 3, side: 'CR', account_source: 'PAYMENT_METHOD', amount_source: 'GROSS', group_by: 'PAYMENT_METHOD', partner_source: 'APPLICANT', description_template: '{payment_method_name}' },
  ],
};
const J_INC = {
  code: 'J_INC', name: '税込経理', event: 'APPROVAL', tax_mode: 'INCLUSIVE', entry_date_source: 'APPROVED_AT',
  description_template: '経費精算 {report_no} {applicant_name}',
  lines_json: [
    { seq: 1, side: 'DR', account_source: 'CATEGORY', amount_source: 'GROSS', group_by: 'CATEGORY', tax_code_source: 'LINE', description_template: '{category_name}' },
    { seq: 2, side: 'CR', account_source: 'PAYMENT_METHOD', amount_source: 'GROSS', group_by: 'PAYMENT_METHOD', partner_source: 'APPLICANT', description_template: '{payment_method_name}' },
  ],
};
const J_LINE = {
  code: 'J_LINE', name: '明細別（税抜）', event: 'APPROVAL', tax_mode: 'EXCLUSIVE', entry_date_source: 'APPROVED_AT',
  description_template: '経費精算 {report_no} {applicant_name}',
  lines_json: [
    { seq: 1, side: 'DR', account_source: 'CATEGORY', amount_source: 'NET', group_by: 'LINE', department_source: 'LINE', tax_code_source: 'LINE', partner_source: 'PAYEE', description_template: '{category_name} {payee} {line_description}' },
    { seq: 2, side: 'DR', account_source: 'TAX', amount_source: 'TAX', group_by: 'LINE', department_source: 'LINE', tax_code_source: 'LINE', description_template: '仮払消費税 {tax_code_name}' },
    { seq: 3, side: 'CR', account_source: 'PAYMENT_METHOD', amount_source: 'GROSS', group_by: 'REPORT', partner_source: 'APPLICANT', description_template: '{payment_method_name}' },
  ],
};
const reimburse = { category_ids: null, payment_method_ids: null, tax_codes: null, settlement_types: ['REIMBURSE'] };
const J_PAY = {
  code: 'J_PAY', name: '支払（振込）', event: 'PAYMENT', tax_mode: 'INCLUSIVE', entry_date_source: 'TODAY',
  description_template: '経費精算 支払 {report_no} {applicant_name}',
  lines_json: [
    { seq: 1, side: 'DR', account_source: 'PAYMENT_METHOD', amount_source: 'GROSS', group_by: 'PAYMENT_METHOD', filter: reimburse, tax_code_source: 'NONE', partner_source: 'APPLICANT', description_template: '{payment_method_name} 精算' },
    { seq: 2, side: 'CR', account_source: 'FIXED', account_code: '1120', amount_source: 'GROSS', group_by: 'REPORT', filter: reimburse, tax_code_source: 'NONE', partner_source: 'NONE', description_template: '経費精算 振込' },
  ],
};

/** 7.2 の例と同じ明細（旅費 10,000 T10 / 会議費 5,000 T10、いずれも立替払い、FLOOR） */
const exampleLines = [
  line(1, CAT.TRAVEL, PM.CASH, 'T10', 10000, 909, { payee: 'JR東日本', description: '新幹線', invoice_no: 'T1234567890123', expense_date: '2026-08-20' }),
  line(2, CAT.MEETING, PM.CASH, 'T10', 5000, 454, { payee: '喫茶店', description: '打合せ', expense_date: '2026-08-21' }),
];

const run = (template, lines, extra = {}) => generateJournal({ report, lines, template, masters, applicant, now: NOW, ...extra });
const pick = (rows, side, code) => rows.filter((r) => r.side === side && r.account_code === code);

/* ------------------------------------------------------------------ */
/* 生成                                                                */
/* ------------------------------------------------------------------ */

describe('journal engine: SPEC 7.2 の例（J_STD）', () => {
  const res = run(J_STD, exampleLines);

  test('生成成功・4 行・貸借 15,000', () => {
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.lines.length, 4);
    assert.equal(res.entry.total_debit, 15000);
    assert.equal(res.entry.total_credit, 15000);
    assert.deepEqual(res.lines.map((l) => l.seq), [1, 2, 3, 4]);
  });

  test('借方 6110 9,091 / 6140 4,546 は NET の合算（15,000×100÷110=13,636 の再計算ではない）', () => {
    const travel = pick(res.lines, 'DR', '6110')[0];
    const meeting = pick(res.lines, 'DR', '6140')[0];
    assert.equal(travel.amount, 9091);
    assert.equal(meeting.amount, 4546);
    assert.equal(travel.amount + meeting.amount, 13637);          // ΣNET = 13,637（13,636 ではない）
    assert.equal(travel.tax_code, 'T10');
    assert.equal(travel.tax_rate, 10);
    assert.equal(travel.tax_calc_kind, 'SEPARATE');
    assert.equal(travel.tax_amount, 0);
    assert.equal(travel.account_name, '旅費交通費');
    assert.equal(travel.description, '旅費交通費');
    assert.deepEqual(travel.source_line_ids, [101]);
    assert.equal(travel.department_id, 2);
    assert.equal(travel.department_code, 'SALES');
    assert.equal(travel.department_name, '営業部');
    assert.equal(travel.partner_user_id, null);
  });

  test('借方 1310 仮払消費税 1,363 は TAX の合算（対象外・税区分 T10）', () => {
    const tax = pick(res.lines, 'DR', '1310')[0];
    assert.equal(tax.amount, 1363);
    assert.equal(tax.tax_code, 'T10');
    assert.equal(tax.tax_calc_kind, 'NA');
    assert.equal(tax.tax_amount, 0);
    assert.equal(tax.description, '仮払消費税 課税仕入10%');
    assert.deepEqual(tax.source_line_ids, [101, 102]);
  });

  test('貸方 2110 未払金 15,000・相手先は申請者・税区分なし', () => {
    const cr = pick(res.lines, 'CR', '2110')[0];
    assert.equal(cr.amount, 15000);
    assert.equal(cr.partner_user_id, 5);
    assert.equal(cr.partner_name, '山田 花子');
    assert.equal(cr.tax_code, null);
    assert.equal(cr.tax_rate, null);
    assert.equal(cr.tax_calc_kind, 'NA');
    assert.equal(cr.description, '立替払い');
  });

  test('計上日は APPROVED_AT（decided_at の日付）・伝票摘要はプレースホルダ展開', () => {
    assert.equal(res.entry.entry_date, '2026-09-03');
    assert.equal(res.entry.entry_date_source, 'APPROVED_AT');
    assert.equal(res.entry.description, '経費精算 EXP-2026-00002 山田 花子');
    assert.equal(res.entry.event, 'APPROVAL');
  });

  test('APPROVED_AT のテンプレートでは entryDate 指定を無視する', () => {
    const r2 = run(J_STD, exampleLines, { entryDate: '2026-12-01' });
    assert.equal(r2.entry.entry_date, '2026-09-03');
  });
});

describe('journal engine: 税区分混在の分割（実効グループキーに tax_code）', () => {
  const lines = [
    line(1, CAT.MEETING, PM.CASH, 'T08', 3240, 240, { description: '弁当' }),
    line(2, CAT.MEETING, PM.CASH, 'T10', 5400, 490, { description: '会議室' }),
  ];
  const res = run(J_STD, lines);

  test('同じ会議費でも T08 / T10 で費用行が 2 行に分かれる', () => {
    assert.equal(res.ok, true, JSON.stringify(res));
    const meeting = pick(res.lines, 'DR', '6140');
    assert.equal(meeting.length, 2);
    assert.deepEqual(meeting.map((l) => [l.tax_code, l.amount]), [['T08', 3000], ['T10', 4910]]);
  });

  test('仮払消費税も TAX_CODE 集約で 2 行、貸方は支払方法 1 行 8,640', () => {
    const tax = pick(res.lines, 'DR', '1310');
    assert.deepEqual(tax.map((l) => [l.tax_code, l.amount]), [['T08', 240], ['T10', 490]]);
    const cr = pick(res.lines, 'CR', '2110');
    assert.equal(cr.length, 1);
    assert.equal(cr[0].amount, 8640);
    assert.equal(res.entry.total_debit, 8640);
  });
});

describe('journal engine: J_LINE 明細別 + 支払方法混在の自動分割', () => {
  const lines = [
    line(1, CAT.TRAVEL, PM.CASH, 'T10', 10000, 909, { payee: 'JR東日本', description: '新幹線', department_code: 'SALES' }),
    line(2, CAT.MEETING, PM.CARD, 'T10', 5000, 454, { payee: '喫茶店', description: '打合せ', department_code: 'DEV' }),
  ];
  const res = run(J_LINE, lines);

  test('費用行は明細ごと（相手先 = 支払先、部門 = 負担部門）', () => {
    assert.equal(res.ok, true, JSON.stringify(res));
    const travel = pick(res.lines, 'DR', '6110')[0];
    const meeting = pick(res.lines, 'DR', '6140')[0];
    assert.equal(travel.amount, 9091);
    assert.equal(travel.partner_name, 'JR東日本');
    assert.equal(travel.partner_user_id, null);
    assert.equal(travel.department_code, 'SALES');
    assert.equal(travel.description, '旅費交通費 JR東日本 新幹線');
    assert.equal(meeting.amount, 4546);
    assert.equal(meeting.partner_name, '喫茶店');
    assert.equal(meeting.department_code, 'DEV');
    assert.equal(meeting.department_name, '開発部');
  });

  test('仮払消費税も明細ごと 2 行', () => {
    const tax = pick(res.lines, 'DR', '1310');
    assert.deepEqual(tax.map((l) => l.amount), [909, 454]);
    assert.deepEqual(tax.map((l) => l.source_line_ids), [[101], [102]]);
  });

  test('貸方 group_by=REPORT でも支払方法（科目）が違えば 2110 / 2130 に自動分割', () => {
    const cr = res.lines.filter((l) => l.side === 'CR');
    assert.deepEqual(cr.map((l) => [l.account_code, l.amount, l.account_name]), [['2110', 10000, '未払金'], ['2130', 5000, '未払金（法人カード）']]);
    assert.ok(cr.every((l) => l.partner_user_id === 5 && l.partner_name === '山田 花子'));
    assert.equal(res.entry.total_debit, res.entry.total_credit);
    assert.equal(res.entry.total_credit, 15000);
  });

  test('実効グループキー', () => {
    assert.deepEqual(effectiveGroupKeys(completeLineRule(J_STD.lines_json[0])), ['category_id', 'tax_code']);
    assert.deepEqual(effectiveGroupKeys(completeLineRule(J_STD.lines_json[1])), ['tax_code']);
    assert.deepEqual(effectiveGroupKeys(completeLineRule(J_STD.lines_json[2])), ['payment_method_id']);
    assert.deepEqual(effectiveGroupKeys(completeLineRule(J_LINE.lines_json[0])), ['line', 'category_id', 'tax_code', 'department_id']);
    assert.deepEqual(effectiveGroupKeys(completeLineRule(J_LINE.lines_json[2])), ['payment_method_id']);
    assert.deepEqual(effectiveGroupKeys(completeLineRule(J_PAY.lines_json[1])), []);
    assert.deepEqual(effectiveGroupKeys(completeLineRule({ side: 'DR', account_source: 'FIXED', account_code: '6190', amount_source: 'GROSS', group_by: 'DEPARTMENT', department_source: 'LINE' })), ['department_id']);
  });
});

describe('journal engine: J_PAY（filter settlement_types=REIMBURSE）', () => {
  test('ADV（NONE）明細は除外され、立替分だけ 2110 / 1120 で消込む。計上日は TODAY', () => {
    const lines = [
      line(1, CAT.TRAVEL, PM.CASH, 'T10', 10000, 909),
      line(2, CAT.TRAVEL, PM.ADV, 'T10', 30000, 2727),
    ];
    const res = run(J_PAY, lines);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.lines.length, 2);
    const dr = res.lines[0]; const cr = res.lines[1];
    assert.deepEqual([dr.side, dr.account_code, dr.amount, dr.partner_name, dr.tax_calc_kind], ['DR', '2110', 10000, '山田 花子', 'NA']);
    assert.deepEqual([cr.side, cr.account_code, cr.amount, cr.partner_name, cr.account_name], ['CR', '1120', 10000, null, '普通預金']);
    assert.deepEqual(dr.source_line_ids, [101]);
    assert.equal(res.entry.entry_date, '2026-09-05');
    assert.equal(res.entry.entry_date_source, 'TODAY');
    assert.equal(res.entry.description, '経費精算 支払 EXP-2026-00002 山田 花子');
    assert.equal(dr.description, '立替払い 精算');
  });

  test('PAYMENT は entryDate を採用する（TODAY 固定）', () => {
    const res = run({ ...J_PAY, entry_date_source: 'APPROVED_AT' }, [line(1, CAT.TRAVEL, PM.CASH, 'T10', 10000, 909)], { entryDate: '2026-09-10' });
    assert.equal(res.ok, true);
    assert.equal(res.entry.entry_date, '2026-09-10');
  });

  test('ADV のみなら NO_TARGET_LINES', () => {
    const res = run(J_PAY, [line(1, CAT.TRAVEL, PM.ADV, 'T10', 30000, 2727)]);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'NO_TARGET_LINES');
    assert.match(res.error.message, /filter/);
    assert.deepEqual(res.error.details.lines, []);
  });

  test('明細 0 件でも NO_TARGET_LINES', () => {
    const res = run(J_STD, []);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'NO_TARGET_LINES');
  });

  test('lineMatchesFilter', () => {
    const l = line(1, CAT.TRAVEL, PM.CASH, 'T10', 100, 9);
    assert.equal(lineMatchesFilter(l, null), true);
    assert.equal(lineMatchesFilter(l, { settlement_types: ['REIMBURSE'] }), true);
    assert.equal(lineMatchesFilter(l, { settlement_types: ['EXTERNAL'] }), false);
    assert.equal(lineMatchesFilter(l, { category_ids: [1], tax_codes: ['T08'] }), false);
    assert.equal(lineMatchesFilter(l, { category_ids: [1], payment_method_ids: [1], tax_codes: ['T10'] }), true);
  });
});

describe('journal engine: 貸借不一致とヒント', () => {
  test('NET だけで TAX 行が無い → JOURNAL_UNBALANCED、差額 −1,363、内訳と行を返す', () => {
    const tpl = { ...J_STD, lines_json: [J_STD.lines_json[0], { ...J_STD.lines_json[2], seq: 2 }] };
    const res = run(tpl, exampleLines);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'JOURNAL_UNBALANCED');
    const d = res.error.details;
    assert.equal(d.difference, -1363);
    assert.equal(d.total_debit, 13637);
    assert.equal(d.total_credit, 15000);
    assert.deepEqual(d.uncovered_lines, { DR: [], CR: [] });
    assert.ok(d.hints.some((h) => /GROSS = NET \+ TAX/.test(h)), JSON.stringify(d.hints));
    assert.equal(d.lines.length, 3);
    assert.ok(d.breakdown.some((b) => b.account_code === '6110' && b.tax_code === 'T10' && b.debit === 9091 && b.difference === 9091));
    assert.ok(d.breakdown.some((b) => b.account_code === '2110' && b.credit === 15000 && b.difference === -15000));
    assert.match(res.error.message, /13,637/);
  });

  test('貸方の filter が全明細を除外 → CR 側で採用 0 件の明細 seq を列挙', () => {
    const tpl = { ...J_STD, lines_json: [J_STD.lines_json[0], J_STD.lines_json[1], { ...J_STD.lines_json[2], filter: { payment_method_ids: [2] } }] };
    const res = run(tpl, exampleLines);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'JOURNAL_UNBALANCED');
    assert.deepEqual(res.error.details.uncovered_lines, { DR: [], CR: [1, 2] });
    assert.ok(res.error.details.hints.some((h) => /貸方側で採用行ルールが 0 件の明細: seq 1, 2/.test(h)));
    assert.equal(res.error.details.total_credit, 0);
  });

  test('借方の filter で明細 2 だけ落ちる → DR 側の未採用 seq と科目別内訳', () => {
    const tpl = { ...J_INC, lines_json: [{ ...J_INC.lines_json[0], filter: { category_ids: [1] } }, J_INC.lines_json[1]] };
    const res = run(tpl, exampleLines);
    assert.equal(res.ok, false);
    assert.deepEqual(res.error.details.uncovered_lines, { DR: [2], CR: [] });
    assert.equal(res.error.details.difference, -5000);
  });
});

describe('journal engine: 税科目・0 円行・tax_calc_kind', () => {
  test('仮払消費税科目の無い税区分に税額があれば TAX_ACCOUNT_MISSING', () => {
    const res = run(J_STD, [line(1, CAT.TRAVEL, PM.CASH, 'TBAD', 10000, 909)]);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'TAX_ACCOUNT_MISSING');
    assert.equal(res.error.details.tax_code, 'TBAD');
    assert.equal(res.error.details.rule_seq, 2);
    assert.deepEqual(res.error.details.line_seqs, [1]);
  });

  test('非課税（税額 0）は TAX 行を出力せずエラーにもならない', () => {
    const res = run(J_STD, [line(1, CAT.TRAVEL, PM.CASH, 'TEX', 1000, 0), line(2, CAT.MEETING, PM.CASH, 'T10', 5000, 454)]);
    assert.equal(res.ok, true, JSON.stringify(res));
    const tax = pick(res.lines, 'DR', '1310');
    assert.equal(tax.length, 1);
    assert.equal(tax[0].tax_code, 'T10');
    const travel = pick(res.lines, 'DR', '6110')[0];
    assert.equal(travel.amount, 1000);
    assert.equal(travel.tax_code, 'TEX');
    assert.equal(travel.tax_rate, 0);
    assert.equal(travel.tax_calc_kind, 'SEPARATE');
    assert.equal(res.entry.total_debit, 6000);
  });

  test('J_INC（税込経理）: 費用行は INCLUDED で tax_amount = Σ税額、貸方は NA', () => {
    const res = run(J_INC, exampleLines);
    assert.equal(res.ok, true);
    const travel = pick(res.lines, 'DR', '6110')[0];
    assert.deepEqual([travel.amount, travel.tax_amount, travel.tax_calc_kind, travel.tax_code, travel.tax_rate], [10000, 909, 'INCLUDED', 'T10', 10]);
    const cr = pick(res.lines, 'CR', '2110')[0];
    assert.deepEqual([cr.amount, cr.tax_amount, cr.tax_calc_kind, cr.tax_code], [15000, 0, 'NA', null]);
    assert.equal(res.lines.length, 3);
  });

  test('FIXED 部門 / FIXED 税区分 / group_by=DEPARTMENT のスナップショット', () => {
    const tpl = {
      event: 'APPROVAL', tax_mode: 'INCLUSIVE', entry_date_source: 'LINE_DATE_MAX', description_template: '{title} {total_amount}',
      lines_json: [
        { seq: 1, side: 'DR', account_source: 'CATEGORY', amount_source: 'GROSS', group_by: 'DEPARTMENT', department_source: 'LINE', tax_code_source: 'NONE', description_template: '{category_name} {department_name}' },
        { seq: 2, side: 'CR', account_source: 'FIXED', account_code: '2110', amount_source: 'GROSS', group_by: 'REPORT', department_source: 'FIXED', department_id: 1, tax_code_source: 'FIXED', tax_code: 'T10', partner_source: 'APPLICANT', description_template: '未払 {line_count}件 {amount}' },
      ],
    };
    const lines = [
      line(1, CAT.TRAVEL, PM.CASH, 'T10', 10000, 909, { department_code: 'SALES', expense_date: '2026-08-01' }),
      line(2, CAT.TRAVEL, PM.CASH, 'T10', 3000, 272, { department_code: 'DEV', expense_date: '2026-08-15' }),
      line(3, CAT.TRAVEL, PM.CASH, 'T10', 2000, 181, { department_code: 'DEV', expense_date: '2026-08-10' }),
    ];
    const res = run(tpl, lines);
    assert.equal(res.ok, true, JSON.stringify(res));
    const dr = res.lines.filter((l) => l.side === 'DR');
    assert.deepEqual(dr.map((l) => [l.department_code, l.amount, l.tax_calc_kind, l.tax_amount]), [['SALES', 10000, 'NA', 0], ['DEV', 5000, 'NA', 0]]);
    assert.equal(dr[1].description, '旅費交通費 営業部');       // {department_name} は伝票用（申請部門）。負担部門は department_* 列に入る
    assert.equal(dr[1].department_name, '開発部');
    const cr = res.lines.find((l) => l.side === 'CR');
    assert.deepEqual([cr.department_id, cr.department_code, cr.department_name], [1, 'EXEC', '経営（役員室）']);
    assert.deepEqual([cr.tax_code, cr.tax_rate, cr.tax_amount, cr.tax_calc_kind], ['T10', 10, 1362, 'INCLUDED']);
    assert.equal(cr.description, '未払 3件 15,000');
    assert.equal(res.entry.entry_date, '2026-08-15');            // LINE_DATE_MAX
    assert.equal(res.entry.description, '展示会出張 15,000');
  });
});

describe('journal engine: プレースホルダ解決', () => {
  test('集約行: 一意ならその値、複数なら先頭 + 他N件、日付範囲、件数、金額、未知名はそのまま', () => {
    const tpl = {
      ...J_INC,
      lines_json: [
        { seq: 1, side: 'DR', account_source: 'CATEGORY', amount_source: 'GROSS', group_by: 'CATEGORY', tax_code_source: 'NONE',
          description_template: '{category_name}|{payee}|{line_count}件|{amount}|{expense_date_range}|{expense_date}|{invoice_no}|{line_description}|{report_no}|{unknown_key}' },
        J_INC.lines_json[1],
      ],
    };
    const lines = [
      line(1, CAT.TRAVEL, PM.CASH, 'T10', 10000, 909, { payee: 'JR東日本', expense_date: '2026-08-01', invoice_no: 'T1234567890123', description: '' }),
      line(2, CAT.TRAVEL, PM.CASH, 'T10', 5000, 454, { payee: 'JR東日本', expense_date: '2026-08-03', invoice_no: null, description: null }),
      line(3, CAT.TRAVEL, PM.CASH, 'T10', 3000, 272, { payee: 'タクシー', expense_date: '2026-08-02', invoice_no: 'T1234567890123', description: '  ' }),
    ];
    const res = run(tpl, lines);
    assert.equal(res.ok, true, JSON.stringify(res));
    const dr = res.lines[0];
    assert.equal(dr.description, '旅費交通費|JR東日本 他1件|3件|18,000|2026-08-01〜2026-08-03|2026-08-01 他2件|T1234567890123||EXP-2026-00002|{unknown_key}');
  });

  test('同日なら日付範囲は 1 つ・空なら空文字', () => {
    assert.equal(dateRange(['2026-08-01', '2026-08-01']), '2026-08-01');
    assert.equal(dateRange([]), '');
    assert.equal(aggregateValue(['', null, undefined]), '');
    assert.equal(aggregateValue(['A', 'A']), 'A');
    assert.equal(aggregateValue(['A', 'B', 'A', 'C']), 'A 他2件');
    assert.equal(aggregateValue(['', 'B']), 'B');
  });

  test('expandTemplate は Object.hasOwn のキーだけ置換する', () => {
    assert.equal(expandTemplate('{a}-{b}-{toString}', { a: 1, b: 'x' }), '1-x-{toString}');
    assert.equal(expandTemplate(null, {}), '');
  });

  test('計上日の解決', () => {
    const lines = exampleLines;
    assert.deepEqual(resolveEntryDate({ event: 'APPROVAL', entry_date_source: 'SUBMITTED_AT' }, report, lines, undefined, '2026-09-05'), { entry_date: '2026-09-01', source: 'SUBMITTED_AT' });
    assert.deepEqual(resolveEntryDate({ event: 'APPROVAL', entry_date_source: 'LINE_DATE_MAX' }, report, lines, undefined, '2026-09-05'), { entry_date: '2026-08-21', source: 'LINE_DATE_MAX' });
    assert.deepEqual(resolveEntryDate({ event: 'APPROVAL', entry_date_source: 'TODAY' }, report, lines, undefined, '2026-09-05'), { entry_date: '2026-09-05', source: 'TODAY' });
    assert.deepEqual(resolveEntryDate({ event: 'APPROVAL', entry_date_source: 'TODAY' }, report, lines, '2026-09-30', '2026-09-05'), { entry_date: '2026-09-30', source: 'TODAY' });
    assert.deepEqual(resolveEntryDate({ event: 'PAYMENT', entry_date_source: 'APPROVED_AT' }, report, lines, undefined, '2026-09-05'), { entry_date: '2026-09-05', source: 'TODAY' });
    assert.deepEqual(resolveEntryDate({ event: 'APPROVAL', entry_date_source: 'APPROVED_AT' }, { ...report, decided_at: null }, lines, undefined, '2026-09-05'), { entry_date: '2026-09-05', source: 'APPROVED_AT' });
  });
});

describe('journal engine: 入力不備', () => {
  test('lines_json が配列でない → VALIDATION', () => {
    const res = run({ ...J_STD, lines_json: 'oops' }, exampleLines);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'VALIDATION');
  });
  test('列挙値が不正 → VALIDATION', () => {
    const res = run({ ...J_STD, lines_json: [{ seq: 1, side: 'XX', account_source: 'CATEGORY', amount_source: 'NET' }] }, exampleLines);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'VALIDATION');
  });
  test('lines_json は JSON 文字列でも受け付ける（DB の保存形）', () => {
    const res = run({ ...J_STD, lines_json: JSON.stringify(J_STD.lines_json) }, exampleLines);
    assert.equal(res.ok, true);
    assert.equal(res.lines.length, 4);
  });
});

/* ------------------------------------------------------------------ */
/* validateTemplate（SPEC 7.1）                                         */
/* ------------------------------------------------------------------ */

describe('validateTemplate: 7.1 の検証表', () => {
  const clone = (t, patch = {}) => ({ ...t, ...patch, lines_json: (patch.lines_json ?? t.lines_json).map((l) => ({ ...l })) });
  const paths = (r) => r.errors.map((e) => e.path);

  test('標準 4 テンプレートは ok・警告なし', () => {
    for (const t of [J_STD, J_INC, J_LINE, J_PAY]) {
      const r = validateTemplate(t, masters);
      assert.equal(r.ok, true, `${t.code}: ${JSON.stringify(r.errors)}`);
      assert.deepEqual(r.warnings, [], `${t.code}: ${JSON.stringify(r.warnings)}`);
    }
  });

  test('DR / CR 各 1 行以上、seq 連番、列挙値', () => {
    let r = validateTemplate(clone(J_STD, { lines_json: [J_STD.lines_json[0], J_STD.lines_json[1]] }), masters);
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => e.path === 'lines_json' && /貸方/.test(e.message)));
    r = validateTemplate(clone(J_STD, { lines_json: [J_STD.lines_json[0], { ...J_STD.lines_json[2], seq: 3 }] }), masters);
    assert.ok(paths(r).includes('lines_json[1].seq'));
    r = validateTemplate(clone(J_STD, { lines_json: [{ ...J_STD.lines_json[0], group_by: 'FOO' }, J_STD.lines_json[1], J_STD.lines_json[2]] }), masters);
    assert.ok(paths(r).includes('lines_json[0].group_by'));
    r = validateTemplate({ ...J_STD, event: 'X', tax_mode: 'Y', entry_date_source: 'Z' }, masters);
    assert.deepEqual(paths(r).slice(0, 3), ['event', 'tax_mode', 'entry_date_source']);
    r = validateTemplate({ ...J_STD, lines_json: [] }, masters);
    assert.equal(r.ok, false);
    r = validateTemplate(null, masters);
    assert.equal(r.ok, false);
  });

  test('FIXED は account_code 必須かつ有効。department_source / tax_code_source の FIXED も同様', () => {
    let r = validateTemplate(clone(J_PAY, { lines_json: [J_PAY.lines_json[0], { ...J_PAY.lines_json[1], account_code: null }] }), masters);
    assert.ok(paths(r).includes('lines_json[1].account_code'));
    r = validateTemplate(clone(J_PAY, { lines_json: [J_PAY.lines_json[0], { ...J_PAY.lines_json[1], account_code: '9999' }] }), masters);
    assert.ok(paths(r).includes('lines_json[1].account_code'));
    r = validateTemplate(clone(J_STD, { lines_json: [{ ...J_STD.lines_json[0], department_source: 'FIXED' }, J_STD.lines_json[1], J_STD.lines_json[2]] }), masters);
    assert.ok(paths(r).includes('lines_json[0].department_id'));
    r = validateTemplate(clone(J_STD, { lines_json: [{ ...J_STD.lines_json[0], department_source: 'FIXED', department_id: 99 }, J_STD.lines_json[1], J_STD.lines_json[2]] }), masters);
    assert.ok(paths(r).includes('lines_json[0].department_id'));
    r = validateTemplate(clone(J_STD, { lines_json: [{ ...J_STD.lines_json[0], tax_code_source: 'FIXED', tax_code: 'NOPE' }, J_STD.lines_json[1], J_STD.lines_json[2]] }), masters);
    assert.ok(paths(r).includes('lines_json[0].tax_code'));
    r = validateTemplate(clone(J_STD, { lines_json: [{ ...J_STD.lines_json[0], tax_code_source: 'FIXED', tax_code: 'T08' }, J_STD.lines_json[1], J_STD.lines_json[2]] }), masters);
    assert.equal(r.ok, true);
  });

  test('PAYEE は group_by=LINE のみ、DEPARTMENT 集約は department_source=LINE', () => {
    let r = validateTemplate(clone(J_LINE, { lines_json: [{ ...J_LINE.lines_json[0], group_by: 'CATEGORY' }, J_LINE.lines_json[1], J_LINE.lines_json[2]] }), masters);
    assert.ok(paths(r).includes('lines_json[0].partner_source'));
    r = validateTemplate(clone(J_INC, { lines_json: [{ ...J_INC.lines_json[0], group_by: 'DEPARTMENT' }, J_INC.lines_json[1]] }), masters);
    assert.ok(paths(r).includes('lines_json[0].department_source'));
    r = validateTemplate(clone(J_INC, { lines_json: [{ ...J_INC.lines_json[0], group_by: 'DEPARTMENT', department_source: 'LINE' }, J_INC.lines_json[1]] }), masters);
    assert.equal(r.ok, true);
  });

  test('INCLUSIVE で NET / TAX / account_source=TAX は 422、EXCLUSIVE で NET/TAX 不使用は警告', () => {
    let r = validateTemplate({ ...J_STD, tax_mode: 'INCLUSIVE' }, masters);
    assert.equal(r.ok, false);
    assert.ok(paths(r).includes('lines_json[0].amount_source'));
    assert.ok(paths(r).includes('lines_json[1].account_source'));
    r = validateTemplate({ ...J_INC, tax_mode: 'EXCLUSIVE' }, masters);
    assert.equal(r.ok, true);
    assert.ok(r.warnings.some((w) => w.path === 'tax_mode'));
  });

  test('警告: account_source=TAX と amount_source≠TAX、PAYMENT で NET/TAX、構造的貸借不一致', () => {
    let r = validateTemplate(clone(J_STD, { lines_json: [J_STD.lines_json[0], { ...J_STD.lines_json[1], amount_source: 'NET' }, J_STD.lines_json[2]] }), masters);
    assert.equal(r.ok, true);
    assert.ok(r.warnings.some((w) => w.path === 'lines_json[1].amount_source'));
    assert.ok(r.warnings.some((w) => w.path === 'lines_json' && /構造的に貸借不一致/.test(w.message)));
    r = validateTemplate(clone(J_PAY, { lines_json: [{ ...J_PAY.lines_json[0], amount_source: 'NET' }, J_PAY.lines_json[1]] }), masters);
    assert.ok(r.warnings.some((w) => w.path === 'lines_json[0].amount_source' && /支払仕訳/.test(w.message)));
    // NET のみで TAX 行が無い → 構造的不一致の警告
    r = validateTemplate(clone(J_STD, { lines_json: [J_STD.lines_json[0], { ...J_STD.lines_json[2], seq: 2 }] }), masters);
    assert.equal(r.ok, true);
    assert.ok(r.warnings.some((w) => /構造的に貸借不一致/.test(w.message)));
    // filter が異なる行群は別々に評価される
    r = validateTemplate(clone(J_INC, { lines_json: [{ ...J_INC.lines_json[0], filter: { category_ids: [1] } }, J_INC.lines_json[1]] }), masters);
    assert.equal(r.ok, true);
    assert.equal(r.warnings.filter((w) => /構造的に貸借不一致/.test(w.message)).length, 2);
  });

  test('PAYMENT の entry_date_source は TODAY 固定、プレースホルダ未知名は 422、filter の存在確認', () => {
    let r = validateTemplate({ ...J_PAY, entry_date_source: 'APPROVED_AT' }, masters);
    assert.ok(paths(r).includes('entry_date_source'));
    r = validateTemplate({ ...J_STD, description_template: '{report_no} {payee}' }, masters);
    assert.ok(paths(r).includes('description_template'));
    r = validateTemplate(clone(J_STD, { lines_json: [{ ...J_STD.lines_json[0], description_template: '{category_name} {nope}' }, J_STD.lines_json[1], J_STD.lines_json[2]] }), masters);
    assert.ok(paths(r).includes('lines_json[0].description_template'));
    r = validateTemplate(clone(J_STD, { lines_json: [{ ...J_STD.lines_json[0], filter: { category_ids: [999], tax_codes: ['ZZ'], settlement_types: ['CASH'], foo: 1 } }, J_STD.lines_json[1], J_STD.lines_json[2]] }), masters);
    assert.ok(paths(r).includes('lines_json[0].filter.category_ids[0]'));
    assert.ok(paths(r).includes('lines_json[0].filter.tax_codes[0]'));
    assert.ok(paths(r).includes('lines_json[0].filter.settlement_types[0]'));
    assert.ok(paths(r).includes('lines_json[0].filter.foo'));
  });

  test('JSON 64 KB 超は code=PAYLOAD_TOO_LARGE のエラー', () => {
    const big = clone(J_INC, { lines_json: [{ ...J_INC.lines_json[0], description_template: '{category_name}' + ' '.repeat(70000) }, J_INC.lines_json[1]] });
    const r = validateTemplate(big, masters);
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => e.path === 'lines_json' && e.code === 'PAYLOAD_TOO_LARGE'));
  });

  test('masters が無くても構文検証はできる（存在確認は省略）', () => {
    const r = validateTemplate(J_PAY, undefined);
    assert.equal(r.ok, true);
  });
});
