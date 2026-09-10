/**
 * tests/util.test.js — src/util.js の単体テスト
 *   税計算（FLOOR / ROUND / 控除割合）、csvText、bind、日時、年度、採番、ページング、検証ヘルパ、監査
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { migrate, openDb } from '../src/db.js';
import {
  HttpError, audit, bind, calcTax, csvText, fiscalYear, formatEntryNo, formatReportNo, inRange, isDateStr, isInt,
  nextSequence, nowIso, paginate, parseBool, requireFields, requireId, today, toInt, validationError,
} from '../src/util.js';

describe('util: 日時', () => {
  test('nowIso は YYYY-MM-DDTHH:mm:ss+09:00 形式', () => {
    const s = nowIso();
    assert.match(s, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+09:00$/);
  });
  test('nowIso は UTC から +9 時間で計算する（TZ に依存しない）', () => {
    assert.equal(nowIso(new Date('2026-09-05T00:00:00Z')), '2026-09-05T09:00:00+09:00');
    assert.equal(nowIso(new Date('2026-12-31T15:30:00Z')), '2027-01-01T00:30:00+09:00');
  });
  test('today は YYYY-MM-DD', () => {
    assert.equal(today(new Date('2026-12-31T15:30:00Z')), '2027-01-01');
  });
});

describe('util: bind', () => {
  test('undefined→null / boolean→1,0 / Date→ISO / 整数→BigInt / その他はそのまま', () => {
    assert.equal(bind(undefined), null);
    assert.equal(bind(null), null);
    assert.equal(bind(true), 1n);
    assert.equal(bind(false), 0n);
    assert.equal(bind(new Date('2026-09-05T00:00:00Z')), '2026-09-05T09:00:00+09:00');
    assert.equal(bind(12), 12n);       // 整数は INTEGER としてバインドするため BigInt 化
    assert.equal(bind(1.5), 1.5);      // 非整数は REAL のまま
    assert.equal(bind(7n), 7n);
    assert.equal(bind('a'), 'a');
    assert.deepEqual(bind([{ x: 1 }]), ['{"x":1}']);   // 配列要素のオブジェクトは JSON 文字列（JSON 列向け）
  });
  test('配列・オブジェクトは要素ごとに正規化する', () => {
    assert.deepEqual(bind([1, true, undefined, 'x']), [1n, 1n, null, 'x']);
    assert.deepEqual(bind({ a: false, b: undefined }), { a: 0n, b: null });
  });
});

describe('util: calcTax（SPEC 4.3）', () => {
  test('FLOOR: 10,000×10%→909、5,000→454、3,240×8%→240', () => {
    assert.equal(calcTax(10000, 10), 909);
    assert.equal(calcTax(5000, 10), 454);
    assert.equal(calcTax(3240, 8), 240);
    assert.equal(calcTax(15000, 10), 1363);
  });
  test('ROUND: 5,000×10%→455、10,000→909、3,240×8%→240', () => {
    assert.equal(calcTax(5000, 10, 100, 'ROUND'), 455);
    assert.equal(calcTax(10000, 10, 100, 'ROUND'), 909);
    assert.equal(calcTax(3240, 8, 100, 'ROUND'), 240);
    assert.equal(calcTax(1100, 10, 100, 'ROUND'), 100);
    assert.equal(calcTax(1105, 10, 100, 'ROUND'), 100); // 100.45 → 100
    assert.equal(calcTax(1106, 10, 100, 'ROUND'), 101); // 100.54... → 101
  });
  test('控除割合 80% / 50% は税額算出後に同じ丸めで適用', () => {
    assert.equal(calcTax(10000, 10, 80), 727);          // 909 × 0.8 = 727.2 → 727
    assert.equal(calcTax(10000, 10, 50), 454);          // 909 × 0.5 = 454.5 → 454
    assert.equal(calcTax(10000, 10, 50, 'ROUND'), 455); // 454.5 → 455
    assert.equal(calcTax(6600, 10, 80), 480);           // 600 × 0.8 = 480
  });
  test('rate=0 や不正値は 0', () => {
    assert.equal(calcTax(10000, 0), 0);
    assert.equal(calcTax('10000', 10), 0);
    assert.equal(calcTax(10000.5, 10), 0);
  });
  test('ΣNET + ΣTAX = ΣGROSS（明細別計算の恒等式）', () => {
    const lines = [[10000, 10], [5000, 10], [3240, 8]];
    const gross = lines.reduce((s, [a]) => s + a, 0);
    const tax = lines.reduce((s, [a, r]) => s + calcTax(a, r), 0);
    const net = lines.reduce((s, [a, r]) => s + (a - calcTax(a, r)), 0);
    assert.equal(net + tax, gross);
  });
});

describe('util: 年度・採番', () => {
  test('fiscalYear は開始月より前なら前年', () => {
    assert.equal(fiscalYear('2026-03-31', 4), 2025);
    assert.equal(fiscalYear('2026-04-01', 4), 2026);
    assert.equal(fiscalYear('2026-01-15', 1), 2026);
    assert.equal(fiscalYear('2026-12-31'), 2026);
  });
  test('formatReportNo / formatEntryNo', () => {
    assert.equal(formatReportNo(2026, 12), 'EXP-2026-00012');
    assert.equal(formatEntryNo(2026, 3), 'JE-2026-00003');
    assert.equal(formatReportNo(2026, 123456), 'EXP-2026-123456');
  });

  describe('nextSequence（in-memory DB）', () => {
    let db;
    before(() => { db = openDb(':memory:'); migrate(db); });
    after(() => db.close());
    test('行が無ければ作成して 1、以後 +1。名前ごとに独立', () => {
      db.tx(() => {
        assert.equal(nextSequence(db, 'report_no:2026'), 1);
        assert.equal(nextSequence(db, 'report_no:2026'), 2);
        assert.equal(nextSequence(db, 'entry_no:2026'), 1);
        assert.equal(nextSequence(db, 'report_no:2027'), 1);
      });
      assert.equal(db.get('SELECT value FROM sequences WHERE name = ?', 'report_no:2026').value, 2);
    });
    test('tx ロールバックで採番も戻る', () => {
      assert.throws(() => db.tx(() => { nextSequence(db, 'report_no:2026'); throw new Error('rollback'); }), /rollback/);
      assert.equal(db.get('SELECT value FROM sequences WHERE name = ?', 'report_no:2026').value, 2);
    });
    test('audit は user 無しで user_id NULL を記録する', () => {
      const now = nowIso();
      db.run('INSERT INTO users(login_id, password_hash, password_salt, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        'u1', 'h', 's', 'テスト', now, now);
      audit({ db, user: null, ip: '127.0.0.1', now }, 'LOGIN_FAIL', 'users', null, { login_id: 'x' });
      audit({ db, user: { id: 1 }, ip: '127.0.0.1', now }, 'ACCESS_DENIED', 'route', 'GET /api/x', null);
      const rows = db.all('SELECT user_id, action, target_type, target_id, detail_json FROM audit_logs ORDER BY id');
      assert.equal(rows.length, 2);
      assert.equal(rows[0].user_id, null);
      assert.equal(rows[0].detail_json, '{"login_id":"x"}');
      assert.equal(rows[1].user_id, 1);
      assert.equal(rows[1].target_id, 'GET /api/x');
      assert.equal(rows[1].detail_json, null);
    });
    test('db.run / get / all は boolean / undefined / 整数を自動正規化する', () => {
      db.run('INSERT INTO app_settings(key, value) VALUES (?, ?)', 'flag', true);
      assert.equal(db.get('SELECT value FROM app_settings WHERE key = ?', 'flag').value, '1'); // TEXT 列 → '1'（'1.0' にならない）
      db.run('INSERT INTO app_settings(key, value) VALUES (?, ?)', 'none', undefined);
      assert.equal(db.get('SELECT value FROM app_settings WHERE key = ?', 'none').value, null);
      assert.equal(db.all('SELECT key FROM app_settings WHERE key IN (?, ?)', 'flag', 'none').length, 2);
      // 整数は INTEGER、非整数は REAL としてバインドされる
      const t = db.get('SELECT typeof(?) AS a, typeof(?) AS b, typeof(?) AS c, typeof(?) AS d', 3, 3.5, true, undefined);
      assert.deepEqual([t.a, t.b, t.c, t.d], ['integer', 'real', 'integer', 'null']);
      db.run('INSERT INTO app_settings(key, value) VALUES (?, ?)', 'num', 42);
      assert.equal(db.get('SELECT value FROM app_settings WHERE key = ?', 'num').value, '42');
      // 読み出しは通常の number
      assert.equal(typeof db.get('SELECT 1 + ? AS n', 41).n, 'number');
      assert.equal(db.get('SELECT 1 + ? AS n', 41).n, 42);
    });
    test('tx の入れ子は外側に参加し、非同期コールバックは拒否する', () => {
      const r = db.tx(() => db.tx(() => 42));
      assert.equal(r, 42);
      assert.throws(() => db.tx(() => Promise.resolve(1)), /must be sync/);
      assert.equal(db.isTransaction, false);
    });
  });
});

describe('util: csvText（SPEC 7.4）', () => {
  test('必ず引用符で囲み、" は "" に', () => {
    assert.equal(csvText('abc'), '"abc"');
    assert.equal(csvText('a"b'), '"a""b"');
    assert.equal(csvText(null), '""');
    assert.equal(csvText(undefined), '""');
    assert.equal(csvText(123), '"123"');
  });
  test('先頭が = + - @ タブ CR なら \' を付与', () => {
    assert.equal(csvText('=1+1'), '"\'=1+1"');
    assert.equal(csvText('+81'), '"\'+81"');
    assert.equal(csvText('-5'), '"\'-5"');
    assert.equal(csvText('@x'), '"\'@x"');
    assert.equal(csvText('\tx'), '"\'\tx"');
    assert.equal(csvText('\rx'), '"\'\rx"');
    assert.equal(csvText('x=1'), '"x=1"');
  });
});

describe('util: 検証ヘルパ', () => {
  test('isDateStr は実在日付のみ true', () => {
    assert.equal(isDateStr('2026-09-05'), true);
    assert.equal(isDateStr('2024-02-29'), true);
    assert.equal(isDateStr('2026-02-29'), false);
    assert.equal(isDateStr('2026-13-01'), false);
    assert.equal(isDateStr('2026/09/05'), false);
    assert.equal(isDateStr(20260905), false);
  });
  test('isInt / inRange / toInt', () => {
    assert.equal(isInt(1), true);
    assert.equal(isInt('1'), false);
    assert.equal(isInt(1.5), false);
    assert.equal(inRange(1, 1, 99999999), true);
    assert.equal(inRange(0, 1, 99999999), false);
    assert.equal(inRange(100000000, 1, 99999999), false);
    assert.equal(toInt('42'), 42);
    assert.equal(toInt('4.2'), null);
    assert.equal(toInt(7), 7);
  });
  test('requireFields は欠落を 422 details にまとめる', () => {
    assert.throws(() => requireFields({ a: '', b: null }, ['a', 'b', 'c'], { a: '項目A' }), (e) => {
      assert.ok(e instanceof HttpError);
      assert.equal(e.status, 422);
      assert.equal(e.code, 'VALIDATION');
      assert.deepEqual(e.details.map((d) => d.field), ['a', 'b', 'c']);
      assert.equal(e.details[0].message, '項目A は必須です');
      return true;
    });
    assert.doesNotThrow(() => requireFields({ a: 0, b: 'x' }, ['a', 'b']));
  });
  test('requireId は正の整数のみ。不正は 404', () => {
    assert.equal(requireId('12'), 12);
    assert.equal(requireId(3), 3);
    for (const v of ['abc', '0', '-1', '1.5', '', undefined]) {
      assert.throws(() => requireId(v), (e) => e instanceof HttpError && e.status === 404 && e.code === 'NOT_FOUND');
    }
  });
  test('parseBool', () => {
    assert.equal(parseBool('1'), true);
    assert.equal(parseBool('true'), true);
    assert.equal(parseBool('0'), false);
    assert.equal(parseBool('off'), false);
    assert.equal(parseBool(undefined, true), true);
    assert.equal(parseBool('maybe', false), false);
  });
  test('paginate は limit 既定 50・最大 500・offset 既定 0', () => {
    assert.deepEqual(paginate({}), { limit: 50, offset: 0 });
    assert.deepEqual(paginate({ limit: '1000' }), { limit: 500, offset: 0 });
    assert.deepEqual(paginate({ limit: '0', offset: '-3' }), { limit: 50, offset: 0 });
    assert.deepEqual(paginate({ limit: '20', offset: '40' }), { limit: 20, offset: 40 });
    assert.deepEqual(paginate({ limit: 'abc' }), { limit: 50, offset: 0 });
  });
  test('HttpError / validationError の形', () => {
    const e = new HttpError(409, 'STALE_VERSION', '更新されています', [], { 'X-Test': '1' });
    assert.equal(e.status, 409);
    assert.equal(e.code, 'STALE_VERSION');
    assert.equal(e.message, '更新されています');
    assert.deepEqual(e.headers, { 'X-Test': '1' });
    const v = validationError([{ field: 'title', message: '必須です' }]);
    assert.equal(v.status, 422);
    assert.equal(v.details[0].field, 'title');
  });
});
