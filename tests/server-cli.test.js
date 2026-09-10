/**
 * tests/server-cli.test.js — server.js を子プロセスで起動する CLI 系のテスト（SC-01 / SC-02）
 *
 *   - node:sqlite が使えない起動（--no-experimental-sqlite で模擬）では、英語のスタックトレースではなく
 *     SPEC 1 章 / README 9 章の日本語メッセージ「Node.js v22.16 以上が必要です」で exit 1 になる
 *   - サーバ稼働中に --reset-demo を実行すると、DB を削除できないため「初期化に失敗しました」で exit 1 になり、
 *     稼働中の DB は変更されない（Windows のみ。他 OS ではオープン中のファイルも削除できるため skip）
 *
 * 子プロセスの dataDir は一時ディレクトリ（プロジェクトの data/ は使わない）。ポートは 0（EWF_PORT=0）。
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { SCRATCH_DIR, startTestServer } from './helpers.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(ROOT, 'server.js');

/**
 * server.js を子プロセスで同期実行する。
 * @param {string[]} nodeArgs node に渡す引数（server.js より前）
 * @param {string[]} appArgs server.js への引数
 * @param {Object<string,string>} env 追加環境変数
 * @returns {{status:number|null, stdout:string, stderr:string}}
 */
function runServer(nodeArgs, appArgs, env) {
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ...nodeArgs, SERVER, ...appArgs], {
    cwd: ROOT,
    env: { ...process.env, EWF_PORT: '0', EWF_OPEN_BROWSER: '0', ...env },
    encoding: 'utf8',
    timeout: 60000,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

describe('server.js CLI', () => {
  let tmpDir;
  before(() => { tmpDir = path.join(SCRATCH_DIR, 'cli-' + crypto.randomBytes(6).toString('hex')); fs.mkdirSync(tmpDir, { recursive: true }); });
  after(() => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ロック中なら無視 */ } });

  test('node:sqlite が読み込めない起動は日本語メッセージで exit 1（英語のスタックトレースにしない。SC-01）', () => {
    const r = runServer(['--no-experimental-sqlite'], [], { EWF_DATA_DIR: path.join(tmpDir, 'nosqlite') });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /Node\.js v22\.16 以上が必要です/);
    assert.doesNotMatch(r.stderr, /ERR_UNKNOWN_BUILTIN_MODULE/);
    assert.equal(fs.existsSync(path.join(tmpDir, 'nosqlite', 'expense.db')), false, 'DB は作らない');
  });

  test('--reset-demo: 停止中なら DB を作り直して exit 0、2 回目も成功する', () => {
    const dataDir = path.join(tmpDir, 'reset-ok');
    let r = runServer([], ['--reset-demo'], { EWF_DATA_DIR: dataDir });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /デモデータを初期化しました/);
    assert.ok(fs.existsSync(path.join(dataDir, 'expense.db')));
    r = runServer([], ['--reset-demo'], { EWF_DATA_DIR: dataDir });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /デモデータを初期化しました/);
  });

  test('--reset-demo: サーバ稼働中は DB を削除できず「初期化に失敗しました」で exit 1。稼働中の DB は変わらない（SC-02）', { skip: process.platform !== 'win32' ? 'オープン中のファイルを削除できる OS では再現しない' : false }, async () => {
    const app = await startTestServer();
    try {
      app.db.run("UPDATE app_settings SET value = 'MARKER_BEFORE_RESET' WHERE key = 'company_name'");
      const before = Number(app.db.get('SELECT COUNT(*) AS n FROM expense_reports').n);
      const r = runServer([], ['--reset-demo'], { EWF_DATA_DIR: app.dataDir });
      assert.equal(r.status, 1, `stdout=${r.stdout} stderr=${r.stderr}`);
      assert.match(r.stderr, /初期化に失敗しました/);
      assert.match(r.stderr, /サーバが起動中の可能性/);
      assert.doesNotMatch(r.stdout, /デモデータを初期化しました/);
      assert.equal(app.db.get("SELECT value FROM app_settings WHERE key = 'company_name'").value, 'MARKER_BEFORE_RESET');
      assert.equal(Number(app.db.get('SELECT COUNT(*) AS n FROM expense_reports').n), before);
    } finally {
      await app.close();
    }
  });
});
