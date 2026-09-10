/**
 * tests/frontend-dom.js — 画面モジュール（public/js）を Node で実行するための最小 DOM シム（テスト専用）
 *
 *   ui.js / app.js / pages が使う API だけを実装する:
 *   createElement / createTextNode / classList / dataset / style / addEventListener / dispatchEvent / querySelector(All) / closest /
 *   textContent / value / checked / hidden / disabled / remove / appendChild / removeChild / firstChild / isConnected / focus / click
 *   セレクタは単純セレクタ（tag / .class / #id / [attr] / [attr=v] / :not(...) / カンマ区切り）のみ。子孫結合子（空白）は未対応。
 *
 *   installFakeDom() は document / window / location / Node / Element などのグローバルを設定する。
 *   location.hash の変更で hashchange は発火しない（テスト側で app.router.refresh() を呼ぶ）。
 */

export class Node {
  constructor() { this.parentNode = null; this.childNodes = []; this._listeners = {}; }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
  get children() { return this.childNodes.filter((c) => c instanceof Element); }
  get nextSibling() { if (!this.parentNode) return null; const i = this.parentNode.childNodes.indexOf(this); return this.parentNode.childNodes[i + 1] ?? null; }
  get nextElementSibling() { let n = this.nextSibling; while (n && !(n instanceof Element)) n = n.nextSibling; return n; }
  get isConnected() { let n = this; while (n) { if (n === globalThis.document) return true; n = n.parentNode; } return false; }
  appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.childNodes.push(c); return c; }
  insertBefore(c, ref) { if (!ref) return this.appendChild(c); if (c.parentNode) c.parentNode.removeChild(c); const i = this.childNodes.indexOf(ref); c.parentNode = this; this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, c); return c; }
  removeChild(c) { const i = this.childNodes.indexOf(c); if (i >= 0) { this.childNodes.splice(i, 1); c.parentNode = null; } return c; }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  contains(n) { while (n) { if (n === this) return true; n = n.parentNode; } return false; }
  addEventListener(type, fn) { (this._listeners[type] ||= []).push(fn); }
  removeEventListener(type, fn) { const l = this._listeners[type]; if (l) this._listeners[type] = l.filter((x) => x !== fn); }
  dispatchEvent(ev) {
    if (!ev.target) ev.target = this;
    ev.preventDefault ||= () => { ev.defaultPrevented = true; };
    ev.stopPropagation ||= () => { ev._stop = true; };
    let n = this;
    while (n) {
      ev.currentTarget = n;
      for (const fn of [...(n._listeners[ev.type] || [])]) { fn.call(n, ev); if (ev._stop) return true; }
      n = n.parentNode;
    }
    return !ev.defaultPrevented;
  }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
  set textContent(v) { this.childNodes.forEach((c) => { c.parentNode = null; }); this.childNodes = []; if (v !== '' && v !== null && v !== undefined) this.appendChild(new Text(String(v))); }
}

export class Text extends Node {
  constructor(data) { super(); this.data = String(data); this.nodeType = 3; }
  get textContent() { return this.data; }
  set textContent(v) { this.data = String(v); }
}

class ClassList {
  constructor(owner) { this.owner = owner; }
  get _set() { return this.owner._classes; }
  add(...c) { for (const x of c) if (x) this._set.add(String(x)); }
  remove(...c) { for (const x of c) this._set.delete(String(x)); }
  contains(c) { return this._set.has(String(c)); }
  toggle(c, force) { if (force === undefined) force = !this._set.has(c); if (force) this._set.add(c); else this._set.delete(c); return force; }
  toString() { return [...this._set].join(' '); }
}

/** 単純セレクタのパーサ */
function parseSelector(sel) {
  return sel.split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
    const parts = { tag: null, classes: [], attrs: [], not: [] };
    let rest = s;
    const tagM = /^[a-zA-Z][\w-]*/.exec(rest);
    if (tagM) { parts.tag = tagM[0].toUpperCase(); rest = rest.slice(tagM[0].length); }
    let m;
    while (rest.length) {
      if ((m = /^\.([\w-]+)/.exec(rest))) { parts.classes.push(m[1]); rest = rest.slice(m[0].length); continue; }
      if ((m = /^\[([\w-]+)(?:=["']?([^\]"']*)["']?)?\]/.exec(rest))) { parts.attrs.push([m[1], m[2] === undefined ? null : m[2]]); rest = rest.slice(m[0].length); continue; }
      if ((m = /^:not\(([^)]*)\)/.exec(rest))) { parts.not.push(parseSelector(m[1])[0]); rest = rest.slice(m[0].length); continue; }
      if ((m = /^#([\w-]+)/.exec(rest))) { parts.attrs.push(['id', m[1]]); rest = rest.slice(m[0].length); continue; }
      throw new Error('unsupported selector: ' + sel);
    }
    return parts;
  });
}

function matchOne(el, p) {
  if (p.tag && el.tagName !== p.tag) return false;
  for (const c of p.classes) if (!el.classList.contains(c)) return false;
  for (const [k, v] of p.attrs) {
    const has = el.hasAttribute(k) || (k === 'id' && el.id) || (k === 'type' && el.tagName === 'INPUT');
    if (!has) return false;
    if (v !== null) {
      const actual = k === 'id' ? el.id : (k === 'type' && el.tagName === 'INPUT' ? (el.getAttribute('type') ?? 'text') : el.getAttribute(k));
      if (String(actual) !== v) return false;
    }
  }
  for (const n of p.not) if (matchOne(el, n)) return false;
  return true;
}

export class Element extends Node {
  constructor(tag) {
    super();
    this.tagName = String(tag).toUpperCase();
    this.nodeType = 1;
    this._classes = new Set();
    this.classList = new ClassList(this);
    this.dataset = {};
    this.style = {};
    this._attrs = new Map();
    this.hidden = false;
    this.disabled = false;
    this.id = '';
    const t = this.tagName;
    if (t === 'INPUT' || t === 'TEXTAREA' || t === 'OPTION' || t === 'BUTTON') this._value = '';
    if (t === 'INPUT') this.checked = false;
    if (t === 'DETAILS') this.open = false;
  }
  get className() { return [...this._classes].join(' '); }
  set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)); }
  _dataKey(k) { return k.slice(5).replace(/-([a-z])/g, (m, c) => c.toUpperCase()); }
  setAttribute(k, v) {
    if (k.startsWith('data-')) { this.dataset[this._dataKey(k)] = String(v); return; }
    this._attrs.set(k, String(v)); if (k === 'id') this.id = String(v); if (k === 'class') this.className = String(v);
  }
  getAttribute(k) {
    if (k.startsWith('data-')) { const v = this.dataset[this._dataKey(k)]; return v === undefined ? null : String(v); }
    return this._attrs.has(k) ? this._attrs.get(k) : null;
  }
  hasAttribute(k) { return k.startsWith('data-') ? this.dataset[this._dataKey(k)] !== undefined : this._attrs.has(k); }
  removeAttribute(k) { if (k.startsWith('data-')) delete this.dataset[this._dataKey(k)]; else this._attrs.delete(k); }
  get value() { return this._value ?? ''; }
  set value(v) { this._value = v === null || v === undefined ? '' : String(v); }
  matches(sel) { return parseSelector(sel).some((p) => matchOne(this, p)); }
  closest(sel) { let n = this; while (n && n instanceof Element) { if (n.matches(sel)) return n; n = n.parentNode; } return null; }
  *_walk() { for (const c of this.childNodes) { if (c instanceof Element) { yield c; yield* c._walk(); } } }
  querySelectorAll(sel) { const out = []; for (const e of this._walk()) if (e.matches(sel)) out.push(e); return out; }
  querySelector(sel) { for (const e of this._walk()) if (e.matches(sel)) return e; return null; }
  focus() { globalThis.document.activeElement = this; }
  blur() {}
  select() {}
  click() { this.dispatchEvent({ type: 'click', target: this }); }
  scrollIntoView() {}
  get innerText() { return this.textContent; }
}

/** select: value は option の一致で決まる（不一致は ''。未設定なら先頭の option） */
export class SelectElement extends Element {
  constructor() { super('select'); this._value = undefined; }
  get options() { return this.querySelectorAll('option'); }
  get selectedOptions() { const v = this.value; return this.options.filter((o) => o.value === v); }
  get value() {
    const opts = this.options;
    if (this._value === undefined) return opts.length ? opts[0].value : '';
    return opts.some((o) => o.value === this._value) ? this._value : '';
  }
  set value(v) { const s = v === null || v === undefined ? '' : String(v); this._value = this.options.some((o) => o.value === s) ? s : ''; }
}

export class Document extends Node {
  constructor() {
    super();
    this.nodeType = 9;
    this.documentElement = this.createElement('html');
    this.body = this.createElement('body');
    this.documentElement.appendChild(this.body);
    super.appendChild(this.documentElement);
    this.title = '';
    this.activeElement = null;
  }
  createElement(tag) { return String(tag).toLowerCase() === 'select' ? new SelectElement() : new Element(tag); }
  createTextNode(s) { return new Text(s); }
  querySelectorAll(sel) { return this.documentElement.querySelectorAll(sel); }
  querySelector(sel) { return this.documentElement.querySelector(sel); }
  getElementById(id) { return this.querySelector('#' + id); }
}

/**
 * グローバル（document / window / location / Node / Element …）を設定する。
 * @returns {Document}
 */
export function installFakeDom() {
  const document = new Document();
  globalThis.document = document;
  globalThis.Node = Node;
  globalThis.Element = Element;
  globalThis.HTMLElement = Element;
  globalThis.window = globalThis;
  globalThis.addEventListener = () => {};
  globalThis.removeEventListener = () => {};
  globalThis.location = { hash: '', replace(h) { this.hash = String(h); } };
  globalThis.scrollTo = () => {};
  return document;
}

/* ---- テスト用ヘルパ ---- */

/** root 配下で textContent が一致する button を探す */
export function findButton(root, text) {
  return root.querySelectorAll('button').find((b) => b.textContent.trim() === text) || null;
}
/** button をクリック（非同期ハンドラの完了を待つため少し待つ） */
export async function clickButton(root, text) {
  const b = findButton(root, text);
  if (!b) throw new Error(`button not found: ${text}`);
  b.click();
  await tick(20);
  return b;
}
/** 入力値を設定して input / change を発火 */
export function setInput(input, value, { input: fireInput = true } = {}) {
  input.value = value;
  if (fireInput) input.dispatchEvent({ type: 'input', target: input });
  input.dispatchEvent({ type: 'change', target: input });
}
export function setChecked(input, checked) {
  input.checked = !!checked;
  input.dispatchEvent({ type: 'change', target: input });
}
export function tick(ms = 10) { return new Promise((r) => setTimeout(r, ms)); }
/** 条件が真になるまで待つ */
export async function waitFor(cond, what = 'condition', timeout = 4000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) { if (cond()) return; await tick(15); }
  throw new Error('timeout: ' + what);
}
/** 最前面のモーダル */
export function topModal() { const all = globalThis.document.querySelectorAll('.modal-backdrop'); return all[all.length - 1] || null; }
/** 要素の可視テキスト（連続空白を圧縮） */
export function text(el) { return el ? el.textContent.replace(/\s+/g, ' ').trim() : ''; }
/** 表示中のトースト文言 */
export function toasts() { return globalThis.document.querySelectorAll('.toast').map((t) => t.textContent); }
