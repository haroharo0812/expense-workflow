/**
 * src/seed-samples.js — サンプル申請（SPEC 10.2 の 12 件）を services 経由で投入する
 *
 * 役割:
 *   - seedSamples(db, { now? }): マスタ投入済みの新規 DB に対し、申請の作成 → 提出 → 承認 / 差戻し / 却下 → 仕訳生成 / 確定 を
 *     src/services/{reports,approvals,journals}.js の関数で実行する（生 INSERT は使わない。SPEC 10.2 / 16.2）。
 *   - 呼出側（src/db.js initDatabase）の tx 内で同期実行される。途中で失敗すれば全体がロールバックされる。
 *   - 日時は投入日基準の相対（例: #4 は 3 日前提出）。各操作の ctx.now を過去日時に差し替えて submitted_at / acted_at /
 *     journalized_at 等を相対設定する。申請 id はサンプル番号と一致させる（作成だけ先に #1〜#12 の順で行う）。
 *     申請番号（report_no）は提出の時系列順に採番される。
 *   - 投入後に SPEC 10.2 の期待状態（状態・現在ステップ）を検査し、食い違えば例外を投げる（起動時に不整合を顕在化させる）。
 *
 * SPEC 10.2 #8 についての決定（INTEGRATION_NOTES B1-1）:
 *   suzuki の申請は R_STD の 1 段目（部門長承認 = takahashi）で止める。takahashi が承認すると 2 段目 経理確認の候補は
 *   本人 SKIP 後 {takahashi} のみとなり skip_if_same_approver=1 で SKIPPED/SAME_APPROVER → 承認済になる（6.3 ⑥ の実演）。
 */

import { loadUser } from './auth.js';
import { nowIso } from './util.js';
import * as reports from './services/reports.js';
import * as approvals from './services/approvals.js';
import * as journals from './services/journals.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

/**
 * 基準日時から n 日前の JST hh:mm を ISO（+09:00）で返す。
 * @param {Date} base 基準日時
 * @param {number} daysAgo 何日前か
 * @param {number} hh 時（JST）
 * @param {number} [mm] 分
 * @returns {string}
 */
function jstAt(base, daysAgo, hh, mm = 0) {
  const wall = new Date(base.getTime() + JST_OFFSET_MS);                       // JST の壁時計に合わせた UTC 表現
  const utc = Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate(), hh - 9, mm, 0);
  return nowIso(new Date(utc - daysAgo * DAY_MS));
}

/**
 * 基準日時から n 日前の日付（YYYY-MM-DD、JST）。
 * @param {Date} base
 * @param {number} daysAgo
 * @returns {string}
 */
function dateAgo(base, daysAgo) {
  return jstAt(base, daysAgo, 12).slice(0, 10);
}

/**
 * サンプル申請の定義を返す（SPEC 10.2 の表と同じ順）。
 * @param {Date} base 基準日時
 * @param {{cat: Object<string, number>, pm: Object<string, number>}} ids マスタ ID
 * @returns {object[]}
 */
function defineSamples(base, ids) {
  const d = (n) => dateAgo(base, n);
  const at = (n, hh, mm) => jstAt(base, n, hh, mm);
  const line = (date, cat, pm, amount, extra = {}) => ({
    expense_date: date, category_id: ids.cat[cat], payment_method_id: ids.pm[pm], amount,
    tax_code: extra.tax_code ?? null, payee: extra.payee ?? null, description: extra.description ?? null,
    invoice_no: extra.invoice_no ?? null, has_qualified_invoice: extra.has_qualified_invoice ?? 1,
  });
  return [
    {
      no: 1, applicant: 'yamada', title: '客先訪問交通費', purpose: 'A 社訪問（横浜）', createdAt: at(1, 15),
      lines: [line(d(2), 'TRAVEL', 'CASH', 3480, { payee: 'JR東日本', description: '往復 東京〜横浜' })],
      flow: [],
      expect: { status: 'DRAFT' },
    },
    {
      no: 2, applicant: 'yamada', title: '展示会出張', purpose: '産業展示会（名古屋）出張', createdAt: at(2, 9),
      lines: [
        line(d(4), 'TRAVEL', 'CASH', 10000, { payee: 'JR東海', description: '新幹線 往復' }),
        line(d(4), 'MEETING', 'CASH', 5000, { payee: '会議室レンタル', description: '商談用会議室' }),
      ],
      flow: [{ at: at(2, 10), do: 'submit', by: 'yamada' }],
      expect: { status: 'PENDING', step: '部門長承認', round: 1 },
    },
    {
      no: 3, applicant: 'yamada', title: '打合せ会議費', purpose: '代理店との打合せ', createdAt: at(5, 9),
      lines: [
        line(d(7), 'MEETING', 'CASH', 3240, { tax_code: 'T08', payee: '弁当店', description: '打合せ弁当（軽減税率）' }),
        line(d(7), 'MEETING', 'CASH', 5400, { payee: 'カフェ', description: '打合せ飲料' }),
      ],
      flow: [
        { at: at(5, 10), do: 'submit', by: 'yamada' },
        { at: at(4, 15), do: 'RETURN', by: 'sato', comment: '日付が領収書と不一致' },
      ],
      expect: { status: 'RETURNED', round: 1 },
    },
    {
      no: 4, applicant: 'ito', title: '検証機材購入', purpose: '検証用ノート PC の購入', createdAt: at(3, 9),
      lines: [line(d(4), 'SUPPLY', 'CARD', 120000, { payee: 'PC ショップ', description: '検証用ノート PC 1 台', invoice_no: 'T1234567890123' })],
      flow: [
        { at: at(3, 10), do: 'submit', by: 'ito' },
        { at: at(3, 14), do: 'APPROVE', by: 'tanaka' },
        { at: at(2, 10), do: 'APPROVE', by: 'shacho' },
      ],
      expect: { status: 'PENDING', step: '役員承認', round: 1 },
    },
    {
      no: 5, applicant: 'ito', title: '開発合宿交通費', purpose: '開発合宿（箱根）の交通費 3 名分', createdAt: at(10, 9),
      lines: [
        line(d(12), 'TRAVEL', 'CASH', 30000, { payee: '小田急電鉄', description: 'ロマンスカー 往復 3 名' }),
        line(d(12), 'TRAVEL', 'CASH', 12000, { payee: '箱根登山バス', description: '現地バス 3 名' }),
      ],
      flow: [
        { at: at(10, 10), do: 'submit', by: 'ito' },
        { at: at(9, 10), do: 'APPROVE', by: 'tanaka' },
        { at: at(8, 11), do: 'APPROVE', by: 'takahashi' },
        { at: at(8, 14), do: 'APPROVE', by: 'suzuki' },
        { at: at(7, 10), do: 'generate', by: 'takahashi', template: 'J_STD' },
        { at: at(7, 10, 30), do: 'confirm', by: 'takahashi' },
      ],
      expect: { status: 'JOURNALIZED' },
    },
    {
      no: 6, applicant: 'sato', title: '営業部懇親会', purpose: '営業部懇親会（12 名）', createdAt: at(6, 9),
      lines: [line(d(8), 'ENT', 'CASH', 66000, { payee: '居酒屋 花月', description: '懇親会 12 名', invoice_no: 'T9876543210987' })],
      flow: [
        { at: at(6, 11), do: 'submit', by: 'sato' },
        { at: at(5, 9), do: 'APPROVE', by: 'shacho' },
        { at: at(4, 10), do: 'APPROVE', by: 'senmu' },
        { at: at(3, 9), do: 'APPROVE', by: 'takahashi' },
      ],
      expect: { status: 'APPROVED' },
    },
    {
      no: 7, applicant: 'tanaka', title: '技術書購入', purpose: '技術書 3 冊', createdAt: at(8, 9),
      lines: [line(d(9), 'BOOK', 'CASH', 9900, { payee: '書店', description: '技術書 3 冊' })],
      flow: [
        { at: at(8, 10), do: 'submit', by: 'tanaka' },
        { at: at(7, 9), do: 'APPROVE', by: 'shacho' },
        { at: at(6, 10), do: 'REJECT', by: 'takahashi', comment: '私費対象のため却下' },
      ],
      expect: { status: 'REJECTED' },
    },
    {
      no: 8, applicant: 'suzuki', title: '事務用品', purpose: '管理部の事務用品', createdAt: at(1, 9),
      lines: [line(d(2), 'SUPPLY', 'CASH', 4400, { payee: '文具店', description: 'ファイル・付箋' })],
      flow: [{ at: at(1, 10), do: 'submit', by: 'suzuki' }],
      expect: { status: 'PENDING', step: '部門長承認', round: 1 },
    },
    {
      no: 9, applicant: 'takahashi', title: '決算説明会会場費', purpose: '決算説明会の会場費', createdAt: at(7, 9),
      lines: [line(d(9), 'MEETING', 'CASH', 55000, { payee: '貸会議室 丸の内', description: '決算説明会 会場費' })],
      flow: [
        { at: at(7, 10), do: 'submit', by: 'takahashi' },
        { at: at(6, 9, 30), do: 'APPROVE', by: 'shacho' },
        { at: at(5, 10), do: 'APPROVE', by: 'suzuki' },
        { at: at(4, 10), do: 'generate', by: 'takahashi', template: 'J_STD' },
      ],
      expect: { status: 'APPROVED', draftJournal: true },
    },
    {
      no: 10, applicant: 'ito', title: '出張仮払精算', purpose: '大阪出張（仮払金 30,000 円）の精算', createdAt: at(12, 9),
      lines: [
        line(d(14), 'TRAVEL', 'ADV', 20000, { payee: 'ビジネスホテル', description: '宿泊 2 泊' }),
        line(d(14), 'TRAVEL', 'ADV', 10000, { payee: 'JR東海', description: '新幹線 片道' }),
      ],
      flow: [
        { at: at(12, 10), do: 'submit', by: 'ito' },
        { at: at(11, 10), do: 'APPROVE', by: 'tanaka' },
        { at: at(10, 10), do: 'APPROVE', by: 'takahashi' },
        { at: at(9, 10), do: 'APPROVE', by: 'suzuki' },
        { at: at(8, 10), do: 'generate', by: 'takahashi', template: 'J_STD' },
        { at: at(8, 10, 30), do: 'confirm', by: 'takahashi' },
      ],
      expect: { status: 'PAID' },
    },
    {
      no: 11, applicant: 'yamada', title: '個人タクシー利用', purpose: '客先から駅への移動', createdAt: at(1, 10),
      lines: [line('2026-09-02', 'TRAVEL', 'CASH', 6600, { tax_code: 'T10N80', has_qualified_invoice: 0, payee: '個人タクシー', description: '客先 → 駅（適格請求書なし）' })],
      flow: [{ at: at(1, 11), do: 'submit', by: 'yamada' }],
      expect: { status: 'PENDING', step: '部門長承認', round: 1 },
    },
    {
      no: 12, applicant: 'senmu', title: '役員会議費', purpose: '役員会議の昼食', createdAt: at(2, 10),
      lines: [line(d(3), 'MEETING', 'CASH', 12000, { payee: 'ホテル会議室', description: '役員会議 昼食 6 名' })],
      flow: [{ at: at(2, 11), do: 'submit', by: 'senmu' }],
      expect: { status: 'PENDING', step: '部門長承認', round: 1 },
    },
  ];
}

/**
 * サンプル申請を投入する。
 * @param {import('node:sqlite').DatabaseSync & {tx: Function, run: Function, get: Function, all: Function}} db
 * @param {{now?: Date|string}} [options] 基準日時（既定: 現在）
 * @returns {{reports: Object<number, number>, journals: Object<number, number>}} サンプル番号 → 申請 id / 仕訳 id
 */
export function seedSamples(db, options = {}) {
  const base = options.now ? new Date(options.now) : new Date();
  const ids = {
    cat: Object.fromEntries(db.all('SELECT id, code FROM expense_categories').map((r) => [r.code, Number(r.id)])),
    pm: Object.fromEntries(db.all('SELECT id, code FROM payment_methods').map((r) => [r.code, Number(r.id)])),
    tpl: Object.fromEntries(db.all('SELECT id, code FROM journal_templates').map((r) => [r.code, Number(r.id)])),
    user: Object.fromEntries(db.all('SELECT id, login_id FROM users').map((r) => [r.login_id, Number(r.id)])),
  };
  const userCache = new Map();
  /** 実行者 ctx（services の第 1 引数）。ctx.now を操作日時に差し替える */
  const ctxOf = (login, now) => {
    if (!userCache.has(login)) {
      const u = loadUser(db, ids.user[login]);
      if (!u) throw new Error(`seed-samples: ユーザー ${login} が存在しません（seed.js のマスタ投入後に呼んでください）`);
      userCache.set(login, u);
    }
    return { db, tx: db.tx, user: userCache.get(login), ip: 'seed', now };
  };

  const samples = defineSamples(base, ids);
  const reportIds = {};
  const journalIds = {};

  /* 1) 作成だけ先に行い、申請 id = サンプル番号 にする */
  for (const s of samples) {
    const created = reports.create(ctxOf(s.applicant, s.createdAt), { title: s.title, purpose: s.purpose, lines: s.lines });
    reportIds[s.no] = created.id;
  }

  /* 2) 提出以降の操作を時系列順に実行する（report_no が時系列で採番される） */
  const steps = [];
  samples.forEach((s, si) => s.flow.forEach((f, fi) => steps.push({ ...f, sample: s, order: si * 100 + fi })));
  steps.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.order - b.order));
  for (const st of steps) {
    const s = st.sample;
    const id = reportIds[s.no];
    const ctx = ctxOf(st.by, st.at);
    const label = `seed-samples #${s.no}（${s.title}）`;
    if (st.do === 'submit') {
      const cur = reports.detail(ctx, id, { skipAccessCheck: true });
      reports.submit(ctx, id, { version: cur.version, comment: st.comment ?? null });
    } else if (st.do === 'APPROVE' || st.do === 'REJECT' || st.do === 'RETURN') {
      const cur = reports.detail(ctx, id, { skipAccessCheck: true });
      const task = cur.tasks.find((t) => t.round === cur.round && t.seq === cur.current_step);
      if (!task) throw new Error(`${label}: 現在の承認タスクが見つかりません（状態 ${cur.status}）`);
      approvals.act(ctx, task.id, st.do, { comment: st.comment ?? null });
    } else if (st.do === 'generate') {
      const e = journals.generate(ctx, { report_id: id, template_id: ids.tpl[st.template] });
      journalIds[s.no] = e.id;
    } else if (st.do === 'confirm') {
      const e = journals.get(ctx, journalIds[s.no]);
      journals.confirm(ctx, e.id, { version: e.version });
    } else {
      throw new Error(`${label}: 不明な操作 ${st.do}`);
    }
  }

  /* 3) 期待状態の検査（SPEC 10.2） */
  for (const s of samples) {
    const r = db.get('SELECT status, round, current_step FROM expense_reports WHERE id = ?', reportIds[s.no]);
    const label = `seed-samples #${s.no}（${s.title}）`;
    if (r.status !== s.expect.status) throw new Error(`${label}: 状態が ${s.expect.status} になりません（実際: ${r.status}）`);
    if (s.expect.round !== undefined && Number(r.round) !== s.expect.round) throw new Error(`${label}: round が ${s.expect.round} になりません（実際: ${r.round}）`);
    if (s.expect.step) {
      const t = db.get('SELECT step_name FROM approval_tasks WHERE report_id = ? AND round = ? AND seq = ?', reportIds[s.no], r.round, r.current_step);
      if (!t || t.step_name !== s.expect.step) throw new Error(`${label}: 現在ステップが「${s.expect.step}」になりません（実際: ${t?.step_name ?? 'なし'}）`);
    }
    if (s.expect.draftJournal) {
      const j = db.get(`SELECT id FROM journal_entries WHERE report_id = ? AND status = 'DRAFT'`, reportIds[s.no]);
      if (!j) throw new Error(`${label}: 下書き仕訳がありません`);
    }
  }
  return { reports: reportIds, journals: journalIds };
}
