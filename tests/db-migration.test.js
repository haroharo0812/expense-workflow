/**
 * tests/db-migration.test.js — マイグレーション v1 → v2（approval_task_candidates.delegate_user_id の追加と補完。SPEC 4.1 / 6.3 v1.3）
 *
 *   v1（SQL_V1 のみ）の DB に承認タスクを投入してから migrate() を呼び、
 *   - 列が追加され user_version が 2 になる
 *   - 同じタスクに委任先行（is_delegate=1）があり、それが現在の users.delegate_user_id と一致する未行動の委任元行だけ補完される
 *   - 委任先が候補に無い委任元・委任先行自身は NULL のまま
 *   - 再実行は何もしない
 * ことを確認する。DB は :memory:（ファイルを作らない）。
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { migrate, migrations, openDb } from '../src/db.js';

describe('db: マイグレーション v2（委任先スナップショット列）', () => {
  test('v1 の DB を移行すると delegate_user_id 列が追加され、委任先行のある未行動の委任元行だけ補完される', () => {
    const db = openDb(':memory:');
    try {
      db.tx(() => { db.exec(migrations[0]); db.exec('PRAGMA user_version = 1'); });
      assert.equal(db.all('PRAGMA table_info(approval_task_candidates)').some((c) => c.name === 'delegate_user_id'), false);
      const now = '2026-09-01T09:00:00+09:00';
      // users.delegate_user_id は即時の FK なので、先に全員を作ってから委任を設定する
      for (const [id, login] of [[1, 'sato'], [2, 'tanaka'], [3, 'shacho'], [4, 'senmu'], [9, 'ghost']]) {
        db.run(`INSERT INTO users(id, login_id, password_hash, password_salt, name, is_active, created_at, updated_at) VALUES (?, ?, 'h', 's', ?, 1, ?, ?)`, id, login, login, now, now);
      }
      db.run('UPDATE users SET delegate_user_id = 2 WHERE id = 1');   // 佐藤 → 田中（委任先行あり → 補完する）
      db.run('UPDATE users SET delegate_user_id = 9 WHERE id = 3');   // 社長 → ghost（ghost は候補に無い → 補完しない）
      db.run('UPDATE users SET delegate_user_id = 2 WHERE id = 4');   // 専務 → 田中（行動済み → 補完しない）
      db.run(`INSERT INTO expense_reports(id, applicant_id, title, status, round, created_at, updated_at) VALUES (1, 9, 't', 'PENDING', 1, ?, ?)`, now, now);
      db.run(`INSERT INTO approval_tasks(id, report_id, round, seq, step_name, approver_type, mode, status) VALUES (1, 1, 1, 1, 's', 'ROLE', 'ALL', 'PENDING')`);
      db.run(`INSERT INTO approval_task_candidates(task_id, user_id, is_delegate, acted_at) VALUES (1, 1, 0, NULL), (1, 2, 1, NULL), (1, 3, 0, NULL), (1, 4, 0, ?)`, now);

      assert.deepEqual(migrate(db), { from: 1, to: 2 });
      assert.equal(db.get('PRAGMA user_version').user_version, 2);
      const rows = db.all('SELECT user_id, is_delegate, delegate_user_id FROM approval_task_candidates WHERE task_id = 1 ORDER BY user_id');
      assert.deepEqual(rows.map((x) => [x.user_id, x.is_delegate, x.delegate_user_id]), [[1, 0, 2], [2, 1, null], [3, 0, null], [4, 0, null]]);
      // 再実行は何もしない
      assert.deepEqual(migrate(db), { from: 2, to: 2 });
      // 追加列の外部キーが効く（存在しないユーザーは拒否）
      assert.throws(() => db.run('UPDATE approval_task_candidates SET delegate_user_id = 999 WHERE task_id = 1 AND user_id = 3'), /FOREIGN KEY/);
    } finally {
      db.close();
    }
  });
});
