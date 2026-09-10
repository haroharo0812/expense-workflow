/**
 * 設定・バックアップ画面（F3 所有） #/admin/settings（#/admin/backup も同じ画面）
 *
 *   GET /api/admin/settings → { company_name, tax_rounding, fiscal_year_start_month, small_amount_special, show_demo_hint }
 *   PUT /api/admin/settings（部分更新）→ 同形 + changed: string[]（変更キー。空なら監査されない）
 *     - tax_rounding の変更は以後保存される明細にのみ適用（既存明細は再計算しない。SPEC 4.3）
 *     - 保存は監査 SETTINGS_UPDATE に before/after が残る
 *   POST /api/admin/backup → { file_name, path, size_bytes, created_at }（VACUUM INTO。稼働中でも整合したコピー）
 *
 * 応答形は docs/dev/API_SHAPES.md の B3 節（実測値）に従う。モジュールのトップレベルで document / window に触らない。
 */
import { el, button, field, createForm, card, pageHeader, kv, toast, loading, replace, fmtNumber, fmtDateTime, dictOptions, TAX_ROUNDING, handleApiError } from '../core/ui.js';

export const routes = [
  { path: '#/admin/settings', title: '設定', auth: 'ADMIN', render },
  { path: '#/admin/backup', title: 'バックアップ', auth: 'ADMIN', render },
];

/** 年度開始月の選択肢 */
const MONTH_OPTIONS = Array.from({ length: 12 }, (_, i) => ({ value: String(i + 1), label: `${i + 1} 月` }));

/**
 * バイト数の表示（KB / MB）。
 * @param {number} n
 */
function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v >= 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`;
  if (v >= 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${fmtNumber(v)} B`;
}

/**
 * 基本設定カード。
 * @param {object} settings GET /admin/settings の応答
 * @param {object} app
 */
function settingsCard(settings, app) {
  const fields = [
    field.text({ name: 'company_name', label: '会社名', required: true, maxlength: 100, value: settings.company_name, help: 'ヘッダに表示されます' }),
    field.select({
      name: 'tax_rounding', label: '消費税額の丸め方式', required: true, placeholder: false,
      options: dictOptions(TAX_ROUNDING, { withCode: true }), value: settings.tax_rounding ?? 'FLOOR',
      help: '明細の税額を自動計算するときの丸め。変更は以後保存される明細にのみ適用され、既存明細は再計算されません（帳簿積上げのため切り上げは設けていません）',
    }),
    field.select({
      name: 'fiscal_year_start_month', label: '年度開始月', required: true, placeholder: false, number: true,
      options: MONTH_OPTIONS, value: String(settings.fiscal_year_start_month ?? 4),
      help: '申請番号 EXP-{年度}-… / 仕訳番号 JE-{年度}-… の年度判定に使います（開始月より前の日付は前年度）',
    }),
    field.checkbox({
      name: 'small_amount_special', label: '少額特例を適用する（1 万円未満の明細は適格請求書なしでも控除 100% の税区分を既定のままにする）',
      checked: Number(settings.small_amount_special) === 1,
    }),
    field.checkbox({
      name: 'show_demo_hint', label: 'ログイン画面にデモアカウントのヒントを表示する',
      checked: Number(settings.show_demo_hint) === 1,
      help: '実運用では OFF にしてください（デモモード起動時のみ表示されます）',
    }),
  ];
  const form = createForm({
    fields,
    actions: [el('button', { type: 'submit', class: 'btn btn-primary' }, '保存')],
    onSubmit: async (v) => {
      const body = {
        company_name: v.company_name, tax_rounding: v.tax_rounding, fiscal_year_start_month: Number(v.fiscal_year_start_month),
        small_amount_special: v.small_amount_special ? 1 : 0, show_demo_hint: v.show_demo_hint ? 1 : 0,
      };
      const res = await app.api.put('/admin/settings', body);
      const changed = Array.isArray(res.changed) ? res.changed : [];
      if (!changed.length) { toast('変更はありません', 'info'); return; }
      toast(`保存しました（変更: ${changed.join(', ')}）。監査ログに記録されました`, 'success');
      try { await app.refreshMasters(); } catch { /* 表示更新のみ */ }
      if (changed.includes('company_name')) { try { await app.refreshUser(); } catch { /* ヘッダ更新のみ */ } }
    },
  });
  return card({ title: '基本設定', body: form.el }).el;
}

/**
 * バックアップカード。
 * @param {object} app
 */
function backupCard(app) {
  const results = el('div', { class: 'stack-sm' });
  const btn = button('バックアップ', {
    kind: 'primary',
    onClick: async () => {
      try {
        const r = await app.api.post('/admin/backup', {});
        toast(`バックアップを作成しました: ${r.file_name}`, 'success');
        results.insertBefore(
          card({
            body: kv([
              ['ファイル名', el('span', { class: 'mono' }, r.file_name ?? '')],
              ['保存先', el('span', { class: 'mono text-sm' }, r.path ?? '')],
              ['サイズ', `${fmtBytes(r.size_bytes)}（${fmtNumber(r.size_bytes)} バイト）`],
              ['作成日時', fmtDateTime(r.created_at, { seconds: true })],
            ]),
          }).el,
          results.firstChild);
      } catch (e) {
        handleApiError(e);
      }
    },
  });
  return card({
    title: 'バックアップ',
    body: el('div', { class: 'stack' },
      el('div', 'データベースの整合したコピーを data フォルダに作成します（VACUUM INTO。稼働中でも安全です）。ファイル名は backup-YYYYMMDD-HHmmss.db です。'),
      el('ul', { class: 'help-list' },
        el('li', 'WAL 使用中は expense.db 単体のコピーでは不整合になることがあります。持ち運びはこの機能か、サーバ停止後に行ってください。'),
        el('li', '復元は、サーバ停止後に data/expense.db（-wal / -shm 含む）をバックアップファイルで置き換えます。'),
        el('li', '実行は監査ログ（BACKUP）に記録されます。')),
      el('div', { class: 'row' }, btn),
      results),
  }).el;
}

/**
 * @param {HTMLElement} container
 * @param {{ app: object, path: string }} ctx
 */
async function render(container, { app, path }) {
  container.appendChild(pageHeader('設定', { subtitle: '会社名・消費税・年度・デモ表示・バックアップ' }));
  const body = el('div', { class: 'stack' }, loading());
  container.appendChild(body);
  const settings = await app.api.get('/admin/settings');
  const settingsEl = settingsCard(settings, app);
  const backupEl = backupCard(app);
  replace(body, settingsEl, backupEl);
  if (path === '/admin/backup' && typeof backupEl.scrollIntoView === 'function') {
    setTimeout(() => { try { backupEl.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch { /* noop */ } }, 0);
  }
}
