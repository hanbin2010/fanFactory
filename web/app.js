// 软件工厂面板：下单 / 待批 / 订单状态（看板），全部读写都经调度器 API
'use strict';

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// 文案全部来自 i18n.js 的字典（zh / ja）；STATUS 等按「当前语言」在读取时取词，未知键仍返回 undefined
const { t } = I18N;
const lookup = (group) => new Proxy({}, { get: (_, k) => (typeof k === 'string' && I18N.has(`${group}.${k}`) ? t(`${group}.${k}`) : undefined) });
const STATUS = lookup('status');
const KIND = lookup('kind');
const TTYPE = lookup('ttype');
const WAIT = lookup('wait');
const BY = lookup('by');
const BUSY = new Set(['NEW', 'TRIAGING', 'DISPATCHING', 'WORKING', 'VERIFYING', 'RECONCILING']);

const state = { orders: [], status: null, detail: null, tab: 'contract', route: '', trace: null, diff: null, dashRange: '7d', dash: null, tr: null };

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function toast(msg, err = false) {
  const t = document.createElement('div');
  t.className = 'toast' + (err ? ' err' : '');
  t.textContent = msg;
  t.onclick = () => t.remove();
  $('#toasts').append(t);
  setTimeout(() => t.remove(), err ? 9000 : 5000);
}

// ---------- 附图：选择 / 粘贴 / 预览 / 移除；dataURL 经 JSON 提交，服务端按魔数再校验 ----------
const IMG_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const IMG_MAX = 5, IMG_BYTES = 5 * 1024 * 1024;
const pick = { new: [], ap: [], apFor: '' };

const thumbsHtml = (key) => pick[key].map((im, i) => `<span class="thumb"><img src="${esc(im.dataUrl)}" alt="${esc(im.name)}"><button type="button" class="thumb-x" data-pick-rm="${key}:${i}" title="${esc(t('img.remove'))}" aria-label="${esc(t('img.remove'))}">×</button></span>`).join('');
const pickerHtml = (key) => `<div class="imgpick" data-pick="${key}"><label class="imgpick-btn"><svg class="imgpick-ico" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg><span>${t('img.add')}</span><input type="file" accept="${IMG_TYPES.join(',')}" multiple hidden></label><span class="imgpick-hint">${t('img.hint')}</span><div class="thumbs">${thumbsHtml(key)}</div></div>`;
const renderThumbs = (key) => { const el = document.querySelector(`.imgpick[data-pick="${key}"] .thumbs`); if (el) el.innerHTML = thumbsHtml(key); };
const readDataUrl = (f) => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => no(r.error); r.readAsDataURL(f); });

async function addImages(key, files) {
  for (const f of files) {
    if (!IMG_TYPES.includes(f.type)) { toast(t('img.err.type', { n: f.name || 'image' }), true); continue; }
    if (f.size > IMG_BYTES) { toast(t('img.err.size', { n: f.name || 'image' }), true); continue; }
    if (pick[key].length >= IMG_MAX) { toast(t('img.err.count'), true); break; }
    try { pick[key].push({ name: f.name || 'image', dataUrl: await readDataUrl(f) }); } catch (err) { toast(err.message, true); }
  }
  renderThumbs(key);
}

/** 提交用：只带 dataUrl（不发文件名，文件名由服务端生成） */
const imagesBody = (key) => pick[key].map((im) => ({ dataUrl: im.dataUrl }));

/** 已存附图的缩略图画廊，点击在新标签页看大图 */
const gallery = (id, names) => (Array.isArray(names) && names.length
  ? `<div class="att-row">${names.map((n) => { const u = `/api/orders/${encodeURIComponent(id)}/attachments/${encodeURIComponent(n)}`; return `<a href="${u}" target="_blank" rel="noopener noreferrer" title="${esc(t('img.open'))}"><img class="att" loading="lazy" src="${u}" alt="${esc(n)}"></a>`; }).join('')}</div>`
  : '');

document.addEventListener('change', (e) => {
  const inp = e.target.closest?.('.imgpick input[type=file]');
  if (!inp) return;
  addImages(inp.closest('.imgpick').dataset.pick, [...inp.files]);
  inp.value = '';
});
document.addEventListener('paste', (e) => {
  const key = e.target.closest?.('#new-form') ? 'new' : e.target.id === 'a-text' && $('.imgpick[data-pick="ap"]') ? 'ap' : null;
  const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
  if (!key || !files.length) return;
  e.preventDefault();
  addImages(key, files);
});
document.addEventListener('click', (e) => {
  const rm = e.target.closest?.('[data-pick-rm]');
  if (!rm) return;
  const [key, i] = rm.dataset.pickRm.split(':');
  pick[key].splice(+i, 1);
  renderThumbs(key);
});

// ---------- 极简 Markdown（先转义，再加格式） ----------
function md(src) {
  if (src == null) return `<p class="muted">${t('md.none')}</p>`;
  const lines = String(src).replace(/<!--[\s\S]*?-->/g, '').split('\n');
  let html = '', i = 0;
  const inline = (s) => esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(https?:\/\/[^\s<)]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
  while (i < lines.length) {
    const l = lines[i];
    if (/^```/.test(l)) {
      const buf = []; i++;
      while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++]);
      i++; html += `<pre><code>${esc(buf.join('\n'))}</code></pre>`; continue;
    }
    const h = l.match(/^(#{1,4})\s+(.*)/);
    if (h) { html += `<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`; i++; continue; }
    if (/^\s*\|.*\|\s*$/.test(l)) {
      const rows = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(lines[i++]);
      const cells = (r) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const body = rows.filter((r) => !/^\s*\|[\s:|-]+\|\s*$/.test(r));
      html += '<table>' + body.map((r, k) => `<tr>${cells(r).map((c) => k === 0 ? `<th>${inline(c)}</th>` : `<td>${inline(c)}</td>`).join('')}</tr>`).join('') + '</table>';
      continue;
    }
    if (/^\s*([-*]|\d+\.)\s+/.test(l)) {
      const ordered = /^\s*\d+\./.test(l); const items = [];
      while (i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*([-*]|\d+\.)\s+/, ''));
      html += `<${ordered ? 'ol' : 'ul'}>${items.map((x) => `<li>${inline(x)}</li>`).join('')}</${ordered ? 'ol' : 'ul'}>`;
      continue;
    }
    if (!l.trim()) { i++; continue; }
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s|```|\s*([-*]|\d+\.)\s|\s*\|)/.test(lines[i])) para.push(lines[i++]);
    if (!para.length) { para.push(lines[i++]); }
    html += `<p>${para.map(inline).join('<br>')}</p>`;
  }
  return `<div class="md">${html}</div>`;
}

const fmt = (iso) => iso ? new Date(iso).toLocaleString(t('meta.locale'), { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
function ago(iso) {
  if (!iso) return '';
  const s = Math.round((Date.now() - new Date(iso)) / 1000);
  if (s < 60) return t('ago.s', { n: s });
  if (s < 3600) return t('ago.m', { n: Math.round(s / 60) });
  if (s < 86400) return t('ago.h', { n: Math.round(s / 3600) });
  return t('ago.d', { n: Math.round(s / 86400) });
}

// ---------- 顶栏计数 / 侧边栏（可整体收起，分组可折叠，状态存 localStorage） ----------
const prefs = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* 忽略 */ } },
};
const ui = {
  sideOff: prefs.get('factory.sideOff', false),
  // 默认收起：已完成 / 已取消
  closed: prefs.get('factory.groupsClosed', ['done', 'cancelled']),
};
const NEEDS_YOU = (o) => o.status === 'WAITING_USER' || o.status === 'HANDOVER' || o.status === 'DRAFT';

function renderCounts() {
  const c = (f) => state.orders.filter(f).length;
  const waiting = c((o) => o.status === 'WAITING_USER' || o.status === 'DRAFT');
  const busy = c((o) => BUSY.has(o.status));
  const hand = c((o) => o.status === 'HANDOVER');
  const cost = state.orders.reduce((a, o) => a + (o.cost_usd || 0), 0);
  $('#counts').innerHTML = [
    `<a class="count ${waiting ? 'hot' : ''}" href="#/">${waiting ? '<span class="dot WAITING_USER live"></span>' : ''}${t('count.waiting')}<b>${waiting}</b></a>`,
    `<a class="count" href="#/">${busy ? '<span class="dot WORKING live"></span>' : ''}${t('count.busy')}<b>${busy}</b></a>`,
    hand ? `<a class="count" href="#/">${t('count.handover')}<b>${hand}</b></a>` : '',
    `<span class="count sep opt"></span>`,
    `<span class="count opt">${t('count.done')}<b>${c((o) => o.status === 'DONE')}</b></span>`,
    `<span class="count opt">${t('count.cost')}<b>$${cost.toFixed(2)}</b></span>`,
  ].join('');
  document.title = waiting ? `(${waiting}) ${t('app.name')}` : t('app.name');
}

const CHEV = '<svg class="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';

function renderList() {
  const groups = [
    ['waiting', t('group.waiting'), (o) => o.status === 'WAITING_USER'],
    ['handover', t('group.handover'), (o) => o.status === 'HANDOVER'],
    ['draft', t('group.draft'), (o) => o.status === 'DRAFT'],
    ['busy', t('group.busy'), (o) => BUSY.has(o.status)],
    ['done', t('group.done'), (o) => o.status === 'DONE'],
    ['cancelled', t('group.cancelled'), (o) => o.status === 'CANCELLED'],
  ];
  const sorted = [...state.orders].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  const cur = state.detail?.order?.id;
  let html = `<div class="list-h"><span>${t('side.title')}</span><button type="button" class="icon-btn" data-side-off title="${esc(t('side.toggle'))}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m15 6-6 6 6 6"/></svg></button></div>`;
  for (const [key, name, f] of groups) {
    const items = sorted.filter(f);
    if (!items.length) continue;
    const closed = ui.closed.includes(key) && !items.some((o) => o.id === cur); // 当前打开的订单所在分组总是展开
    html += `<div class="group ${closed ? 'closed' : ''} ${key === 'waiting' || key === 'handover' ? 'hot' : ''}"><button type="button" class="group-h" data-group="${key}">${CHEV}<span>${name}</span><span class="n">${items.length}</span></button><div class="group-b">`;
    for (const o of items) {
      const live = o.manager_running || o.status === 'WORKING';
      const label = o.status === 'WAITING_USER' && o.waiting ? WAIT[o.waiting] : STATUS[o.status];
      html += `<a class="oi ${o.id === cur ? 'active' : ''}" href="#/order/${o.id}" title="${esc(o.title)}">
        <div class="row"><span class="dot ${o.status} ${live ? 'live' : ''}"></span><span class="t">${esc(o.title)}</span></div>
        <div class="meta"><span>${o.id}</span>${o.status === 'WAITING_USER' || o.status === 'HANDOVER' ? `<span class="w">${esc(label)}</span>` : BUSY.has(o.status) ? `<span>${esc(label)}</span>` : `<span>$${(o.cost_usd || 0).toFixed(2)}</span>`}<span>${o.heartbeat_at ? t('meta.heartbeat', { ago: ago(o.heartbeat_at) }) : ago(o.updated_at)}</span></div>
      </a>`;
    }
    html += '</div></div>';
  }
  $('#list').innerHTML = html + (state.orders.length ? '' : `<div class="empty">${t('list.empty')}</div>`);
}

function applySide() { document.body.classList.toggle('side-off', ui.sideOff); }
document.addEventListener('click', (e) => {
  const g = e.target.closest('[data-group]');
  if (g) {
    const k = g.dataset.group;
    ui.closed = ui.closed.includes(k) ? ui.closed.filter((x) => x !== k) : [...ui.closed, k];
    prefs.set('factory.groupsClosed', ui.closed);
    g.parentElement.classList.toggle('closed');
    return;
  }
  if (e.target.closest('[data-side-off]') || e.target.closest('#side-toggle')) {
    ui.sideOff = !ui.sideOff;
    prefs.set('factory.sideOff', ui.sideOff);
    applySide();
    setTimeout(drawCharts, 230); // 宽度变化后按新尺寸重画图表
    return;
  }
  if (e.target.closest('#theme-toggle')) {
    const curDark = getComputedStyle(document.documentElement).colorScheme.includes('dark');
    const next = curDark ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('factory.theme', next); } catch { /* 忽略 */ }
  }
});

async function refreshList() {
  state.orders = await api('/api/orders');
  renderCounts(); renderList();
}

// ---------- 下单 ----------
async function renderNew(select) {
  // 仓库清单来自服务端（defaultRepo + 持久化清单）；select：重绘后要选中的路径
  let info = { defaultRepo: state.status?.defaultRepo || '', repos: [] };
  try { info = await api('/api/repos'); } catch (err) { toast(err.message, true); }
  const all = [info.defaultRepo, ...info.repos.filter((p) => p !== info.defaultRepo)].filter(Boolean);
  const repoOpts = all.map((p) => `<option value="${esc(p)}" ${p === select ? 'selected' : ''}>${esc(p === info.defaultRepo ? t('new.repo.default', { p }) : p)}</option>`).join('');
  $('#main').innerHTML = `<form id="new-form" class="panel">
    <h1>${t('new.title')}</h1>
    <p class="muted">${t('new.intro')}</p>
    <label>${t('new.req.label')} <span class="muted">${t('new.req.hint')}</span></label>
    <textarea name="requirement" required rows="7" placeholder="${esc(t('new.req.ph'))}"></textarea>
    <div class="row2">
      <div><label>${t('new.source.label')} <span class="muted">${t('new.opt')}</span></label><input name="source"></div>
      <div><label>${t('new.repo.label')} <span class="muted">${t('new.repo.hint')}</span></label><select name="repo">${repoOpts}</select>
        <div class="row2" style="margin-top:6px"><input name="newrepo" placeholder="${esc(t('new.repo.ph'))}"><span style="display:flex;gap:6px"><button class="btn small" type="button" id="repo-add">${t('new.repo.add')}</button><button class="btn small danger" type="button" id="repo-del">${t('new.repo.del')}</button></span></div></div>
    </div>
    <label>${t('new.pointers.label')} <span class="muted">${t('new.pointers.hint')}</span></label>
    <input name="pointers">
    ${pickerHtml('new')}
    <label class="check"><input type="checkbox" name="important"> ${t('new.important')}</label>
    <label class="check"><input type="checkbox" name="discuss_first"> ${t('new.discuss')}</label>
    <p style="display:flex;gap:8px"><button class="btn primary" type="submit">${t('new.submit')}</button><button class="btn draft" type="submit" data-draft="1">${t('new.draft')}</button></p>
  </form>`;
  const f0 = $('#new-form');
  // 重绘会重建表单：保留已填的其它字段，只换仓库下拉
  const keep = () => Object.fromEntries([...f0.elements].filter((x) => x.name && x.name !== 'repo' && x.name !== 'newrepo').map((x) => [x.name, x.type === 'checkbox' ? x.checked : x.value]));
  const reload = async (sel) => {
    const d = keep();
    await renderNew(sel);
    for (const x of $('#new-form').elements) if (x.name && x.name in d) { if (x.type === 'checkbox') x.checked = d[x.name]; else x.value = d[x.name]; }
  };
  const addRepo = async () => {
    const p = f0.elements.newrepo.value.trim();
    if (!p) { toast(t('toast.repo.needpath'), true); return; }
    try { await api('/api/repos', { method: 'POST', body: { path: p } }); toast(t('toast.repo.added', { p })); await reload(p); } catch (err) { toast(err.message, true); }
  };
  $('#repo-add').onclick = addRepo;
  f0.elements.newrepo.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addRepo(); } });
  $('#repo-del').onclick = async () => {
    const p = f0.elements.repo.value;
    if (p === info.defaultRepo) { toast(t('new.repo.nodel'), true); return; }
    try { await api('/api/repos', { method: 'DELETE', body: { path: p } }); toast(t('toast.repo.deleted', { p })); await reload(); } catch (err) { toast(err.message, true); }
  };
  $('#new-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const draft = e.submitter?.dataset.draft === '1';
    try {
      const o = await api('/api/orders', { method: 'POST', body: { requirement: f.get('requirement'), source: f.get('source'), repo: f.get('repo'), pointers: f.get('pointers'), important: f.get('important') === 'on', discuss_first: f.get('discuss_first') === 'on', images: imagesBody('new'), ...(draft ? { draft: true } : {}) } });
      pick.new = [];
      toast(t(draft ? 'toast.drafted' : 'toast.ordered', { id: o.id }));
      location.hash = `#/order/${o.id}`;
    } catch (err) { toast(err.message, true); }
  });
}

// ---------- 订单详情 ----------
async function loadDetail(id) {
  state.detail = await api(`/api/orders/${id}`);
  renderDetail(); renderList();
}

// 契约 = 标题 + 签字页（给签字人）+ 附件（给厂长/工人/验证员）。旧契约没有签字页时整篇显示。
function splitContract(text) {
  if (text == null) return null;
  const lines = String(text).split('\n');
  const i = lines.findIndex((l) => /^#{1,4}\s+(?:[0-9一二三四五六七八九十]+[.、．)）]\s*)?签字页/.test(l));
  if (i < 0) return null;
  let j = i + 1;
  while (j < lines.length && !/^#{1,4}\s/.test(lines[j])) j++;
  const appendix = [...lines.slice(0, i), ...lines.slice(j)];
  return { page: lines.slice(i + 1, j).join('\n'), appendix: appendix.join('\n'), appendixLines: appendix.filter((l) => l.trim()).length };
}

function contractView(text, open = false) {
  const s = splitContract(text);
  if (!s) return md(text);
  return `<div class="sign-page"><div class="sign-page-h">${t('ct.page')}</div>${md(s.page)}</div>
    <details class="appendix" ${open ? 'open' : ''}><summary>${t('ct.appendix', { n: s.appendixLines })}</summary>${md(s.appendix)}</details>`;
}

/** 从签字页里取某一项的值（终验时对照「怎么算完成」） */
function signingItem(text, item) {
  const s = splitContract(text);
  const line = s?.page.split('\n').find((l) => new RegExp(`^\\s*[-*]\\s*${item}\\s*[:：]`).test(l));
  return line ? line.replace(/^\s*[-*]\s*[^:：]+[:：]\s*/, '').trim() : '';
}

function approvalCard(d) {
  const o = d.order, w = o.waiting;
  if (!w || o.status !== 'WAITING_USER') return '';
  const f = d.files;
  let body = '', actions = '';
  if (w.type === 'sign_contract') {
    const g = f.contract_gate;
    body = `<div class="q">${t('ap.sign.q', { kind: KIND[o.contract.kind] || '', ttype: TTYPE[o.contract.task_type] || '', cat: o.contract.small_category ? t('ap.sign.cat', { c: esc(o.contract.small_category) }) : '' })}</div>
      ${contractView(f.contract_draft)}
      ${g ? `<div class="gate ${g.ok ? 'ok' : 'bad'}">${g.ok ? t('ap.gate.ok') : '✗ ' + esc(g.problems.join('；'))}</div>` : ''}
      <textarea id="a-text" placeholder="${esc(t('ap.sign.ph'))}"></textarea>${pickerHtml('ap')}`;
    actions = `<button class="btn primary" data-act="approve" ${g && !g.ok ? 'disabled' : ''}>${t('ap.btn.approve')}</button>
      <button class="btn" data-act="edit-open">${t('ap.btn.edit')}</button>
      <button class="btn" data-act="reject">${t('ap.btn.reject')}</button>`;
  } else if (w.type === 'question' || w.type === 'escalation') {
    const p = w.package || {};
    body = `<div class="q">${esc(w.question)}</div>
      ${p.category || p.tried || p.evidence ? `<div class="pkg">${p.category ? `<div><b>${t('ap.q.category')}</b>${esc(p.category)}</div>` : ''}${p.tried ? `<div><b>${t('ap.q.tried')}</b>${esc(p.tried)}</div>` : ''}${p.evidence ? `<div><b>${t('ap.q.evidence')}</b>${esc(p.evidence)}</div>` : ''}</div>` : ''}
      ${(w.options || []).length ? `<div class="opts">${w.options.map((x, k) => `<label><input type="radio" name="a-opt" value="${esc(x)}" ${k === 0 ? '' : ''}> ${esc(x)}</label>`).join('')}</div>` : ''}
      <textarea id="a-text" placeholder="${esc(t('ap.q.ph'))}"></textarea>${pickerHtml('ap')}`;
    actions = `<button class="btn primary" data-act="respond">${t('ap.btn.respond')}</button>`;
  } else if (w.type === 'final_accept') {
    const v = o.verify || {};
    const done = signingItem(f.contracts.at(-1)?.text, '怎么算完成');
    body = `${done ? `<div class="pkg"><b>${t('ap.fa.done')}</b>${esc(done)}</div>` : ''}<div class="q">${t('ap.fa.q', { cold: v.cold ? t('ap.fa.cold', { r: v.cold.pass ? t('ap.fa.cold.pass') : t('ap.fa.cold.fail') }) : '', branch: esc(o.git?.branch) })}</div>
      <ul class="checks">${(v.checks || []).map((c) => `<li class="${c.ok ? 'ok' : 'bad'}">${c.ok ? '✓' : '✗'} ${esc(c.name)}</li>`).join('')}</ul>
      ${previewBox(d)}
      ${o.git ? `<div class="muted"><button type="button" class="btn small" data-tab="diff">${t('df.hint')}</button></div>` : ''}
      <textarea id="a-text" placeholder="${esc(t('ap.fa.ph'))}"></textarea>${pickerHtml('ap')}`;
    actions = `<button class="btn primary" data-act="approve">${t('ap.btn.final.approve')}</button>
      <button class="btn" data-act="reject">${t('ap.btn.final.reject')}</button>`;
  }
  return `<section class="approval"><h2>${t('ap.title', { wait: WAIT[w.type], ago: ago(w.since) })}</h2>${body}
    <div class="actions">${actions}<span style="flex:1"></span>
    ${d.handover_cmd ? `<button class="btn" data-act="handover">${t('ap.handover')}</button>` : ''}
    <button class="btn danger" data-act="cancel">${t('ap.cancel')}</button></div></section>`;
}

// 终验预览：声明了 preview 的仓库可一键起隔离预览；否则给出可复制的本机验证命令
function previewBox(d) {
  const p = d.preview;
  if (!p) return '';
  const cmd = d.verify_cmd ? `<div class="muted">${t('pv.cmd')}</div><pre>${esc(d.verify_cmd)}</pre>` : '';
  if (p.running) {
    return `<div class="pkg preview"><div><b>${t('pv.running')}</b>：<a href="${esc(p.url)}" target="_blank" rel="noopener noreferrer">${t('pv.open')} ${esc(p.url)}</a>
      <button class="btn small" data-act="preview-stop">${t('pv.stop')}</button></div>
      <div class="muted">${t('pv.idle', { n: esc(p.idle_minutes) })}</div>${cmd}</div>`;
  }
  if (p.declared) {
    return `<div class="pkg preview"><div>${t('pv.declared')}
      <button class="btn small" data-act="preview-start" ${p.can_start ? '' : 'disabled'}>${t('pv.start')}</button></div>
      <div class="muted">${t('pv.warn')}</div>${cmd}</div>`;
  }
  return `<div class="pkg preview"><div><b>${t('pv.none.a')}</b>${p.config_error ? t('pv.invalid', { e: esc(p.config_error) }) : ''}${t('pv.none.b')}</div>${cmd}</div>`;
}

function handoverBox(d) {
  if (d.order.status !== 'HANDOVER') return '';
  return `<section class="handover"><b>${t('ho.title')}</b>${t('ho.intro')}
    <pre>${esc(d.handover_cmd)}</pre>
    ${t('ho.after')}
    <div class="actions" style="margin-top:8px"><button class="btn primary" data-act="reclaim">${t('ho.reclaim')}</button></div></section>`;
}

function tabContract(d) {
  const f = d.files, o = d.order;
  let html = '';
  if (f.contract_draft && o.status === 'WAITING_USER' && o.waiting?.type === 'sign_contract') {
    html += `<div class="doc"><div class="doch"><span>${t('tc.draft')}</span><span>${esc(o.contract.draft_file)}</span></div>${contractView(f.contract_draft, true)}</div>`;
  }
  for (const c of [...f.contracts].reverse()) {
    html += `<div class="doc"><div class="doch"><span>${t('tc.signed', { v: c.version, kind: KIND[c.kind], by: esc(c.signed_by), at: fmt(c.signed_at) })}</span><span>sha256 ${c.sha256.slice(0, 12)}</span></div>${contractView(c.text)}</div>`;
  }
  return html || `<p class="muted">${t('tc.none')}</p>`;
}

function tabTimeline(d) {
  const ev = [...d.order.events].reverse();
  return `<ul class="timeline">${ev.map((e) => `<li><span class="at">${fmt(e.at)}</span><span class="by ${e.by === 'cold-verifier' ? 'manager' : e.by}">${BY[e.by] || e.by}</span><span class="msg">${esc(e.msg)}${gallery(d.order.id, e.data?.images)}</span></li>`).join('')}</ul>`;
}

function tabReports(d) {
  const o = d.order, f = d.files;
  let html = '';
  if (o.verify) {
    html += `<div class="doc"><div class="doch"><span>${t('rp.last', { at: fmt(o.verify.at) })}</span><span>${o.verify.pass === true ? t('rp.pass') : o.verify.pass === false ? t('rp.fail') : t('rp.running')}</span></div>
      <h3>${t('rp.checks')}</h3><ul class="checks">${o.verify.checks.map((c) => `<li class="${c.ok ? 'ok' : 'bad'}">${c.ok ? '✓' : '✗'} ${esc(c.name)}${c.output ? `<pre>${esc(c.output)}</pre>` : ''}</li>`).join('')}</ul>
      ${o.verify.failed_items?.length ? `<h3>${t('rp.failed')}</h3><ul>${o.verify.failed_items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
      ${f.evidence ? `<h3>${t('rp.evidence')}</h3>${md(f.evidence)}` : ''}
      ${f.cold_evidence ? `<h3>${t('rp.cold')}</h3>${md(f.cold_evidence)}` : ''}</div>`;
  }
  for (const r of [...o.runs].reverse()) {
    const ins = f.instructions.find((i) => i.file === r.instruction_file);
    const rep = f.reports.find((x) => x.n === r.n);
    html += `<div class="doc"><div class="doch"><span>${t('rp.attempt', { n: r.n, p: esc(r.profile), o: esc(r.outcome || t('rp.running')) })}${r.cost_usd ? ` · $${r.cost_usd.toFixed(2)}` : ''}</span><span>${fmt(r.started_at)} → ${r.ended_at ? fmt(r.ended_at) : t('rp.deadline', { at: fmt(r.deadline) })}</span></div>
      ${r.outcome_detail ? `<p class="muted">${esc(r.outcome_detail)}</p>` : ''}
      <details><summary>${t('rp.ins', { f: esc(ins?.file?.split('/').pop() || ''), h: esc(ins?.sha256?.slice(0, 12) || '') })}</summary>${md(ins?.text)}</details>
      <h3>${t('rp.worker')}</h3>${md(rep?.text)}</div>`;
  }
  return html || `<p class="muted">${t('rp.nodispatch')}</p>`;
}

function tabReconcile(d) {
  const f = d.files;
  // 教训在上（要签字人处理），对账记录在下（厂长自查，供提炼用）
  let html = d.lessons.length ? `<h3>${t('rc.lessons')}</h3>` + d.lessons.map(lessonCard).join('') : '';
  html += `<div class="doc"><div class="doch"><span>${t('rc.title')}</span></div>${md(f.reconcile)}</div>`;
  return html;
}

// ---------- Trace 页签：按需取 /api/orders/:id/trace，订单有更新（updated_at 变）时重取 ----------
const durFmt = (ms) => {
  if (ms == null) return '—';
  const s = ms / 1000;
  if (s < 60) return t('fmt.s', { n: s < 10 ? s.toFixed(1) : Math.round(s) });
  if (s < 3600) return t('fmt.m', { n: (s / 60).toFixed(1) });
  if (s < 86400) return t('fmt.h', { n: (s / 3600).toFixed(1) });
  return t('fmt.d', { n: (s / 86400).toFixed(1) });
};
const usd = (v, digits = 2) => (v == null ? '—' : `$${Number(v).toFixed(digits)}`);
const nfmt = (v) => (v == null ? '—' : Number(v).toLocaleString(t('meta.locale')));

/** 紧凑时长：1.4s / 35s / 3.5m / 1.2h（图表、Trace 用） */
const dshort = (ms) => {
  if (ms == null || !Number.isFinite(ms)) return '—';
  const s = ms / 1000;
  if (s < 60) return (s < 10 ? s.toFixed(1) : Math.round(s)) + 's';
  if (s < 3600) return (s / 60).toFixed(1) + 'm';
  return (s / 3600).toFixed(1) + 'h';
};

const ICON = {
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/></svg>',
  coin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><ellipse cx="12" cy="7" rx="7" ry="3"/><path d="M5 7v5c0 1.7 3.1 3 7 3s7-1.3 7-3V7M5 12v5c0 1.7 3.1 3 7 3s7-1.3 7-3v-5"/></svg>',
  avg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19 10 9l4 5 6-9"/></svg>',
  clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  target: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4.5"/><circle cx="12" cy="12" r="1" fill="currentColor"/></svg>',
  hour: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M7 3h10M7 21h10M8 3c0 5 8 5 8 9s-8 4-8 9M16 3c0 5-8 5-8 9s8 4 8 9"/></svg>',
  manager: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="8" r="3.5"/><path d="M5 20c.8-3.6 3.6-5.5 7-5.5s6.2 1.9 7 5.5"/></svg>',
  worker: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L4 17l3 3 5.3-5.3a4 4 0 0 0 5.4-5.4l-2.4 2.4-2.6-.4-.4-2.6z"/></svg>',
  cold: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 3v18M4.2 7.5l15.6 9M4.2 16.5l15.6-9"/></svg>',
  root: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="4" y="4" width="16" height="16" rx="3"/></svg>',
  ok: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 5 5 9-10"/></svg>',
  no: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>',
  pen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/></svg>',
  ask: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.3-1 .9-1 1.7M12 17h.01"/></svg>',
  alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 2 20h20z"/><path d="M12 10v4M12 17h.01"/></svg>',
  accept: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l2.5 2 3.2-.2.7 3.1 2.6 1.9-1.3 2.9 1.3 2.9-2.6 1.9-.7 3.1-3.2-.2L12 21l-2.5-2-3.2.2-.7-3.1L3 14.2l1.3-2.9L3 8.4l2.6-1.9.7-3.1 3.2.2z"/><path d="m8.5 12 2.5 2.5 4.5-5"/></svg>',
  chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M4 5h16v11H9l-5 4z"/></svg>',
  file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/></svg>',
  calm: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 5 5 9-10"/></svg>',
};

// Trace 视图状态：按订单重置
const trUi = (id) => {
  if (state.tr?.id !== id) state.tr = { id, sel: 0, filter: 'all', mode: 'waterfall', open: [], hl: null };
  return state.tr;
};

function stepName(s) {
  if (s.role === 'worker') return t('tr.worker.n', { n: esc(s.label.split(':')[1] || '?') });
  if (s.role === 'cold') return t('tr.cold.n', { n: esc(s.label.split(':')[1] || '') });
  const ph = s.phase === 'unknown' ? t('tr.phase.unknown') : I18N.has(`tr.phase.${s.phase}`) ? t(`tr.phase.${s.phase}`) : I18N.has(`db.phase.${s.phase}`) ? t(`db.phase.${s.phase}`) : esc(s.phase);
  return `${t('tr.role.manager')} · ${ph}`;
}
const relPath = (p, id) => String(p).replaceAll(`/data/worktrees/${id}/`, '/⟨wt⟩/').replace(/^.*\/⟨wt⟩\//, './');

function traceHtml(d, steps) {
  const o = d.order, u = trUi(o.id);
  if (!steps.length) return `<p class="empty">${t('tr.empty')}</p>`;
  if (u.sel >= steps.length) u.sel = 0;
  const T = (s) => (s.started_at ? Date.parse(s.started_at) : NaN);
  const timed = steps.filter((s) => Number.isFinite(T(s)));
  const t0 = Math.min(...timed.map(T));
  const t1 = Math.max(...timed.map((s) => T(s) + (s.duration_ms || 0)));
  const span = timed.length ? Math.max(t1 - t0, 1) : 0;
  const mode = span ? u.mode : 'tree';
  const tot = steps.reduce((a, s) => a + (s.cost_usd || 0), 0);
  const denied = steps.reduce((a, s) => a + s.denied_count, 0);

  let rows = '';
  if (mode === 'waterfall') {
    const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => `<span>${f ? '+' + dshort(span * f) : '0'}</span>`).join('');
    rows += `<div class="tr-head"><span></span><div class="ticks">${ticks}</div></div>
      <div class="node static"><div class="nl"><span class="ico root">${ICON.root}</span><span class="nm root">${esc(o.id)}</span><span class="du">${dshort(span)}</span></div><div class="wf"><span class="b root" style="left:0;width:100%"></span></div></div>`;
    let prevEnd = null;
    steps.forEach((s, i) => {
      const st = T(s), has = Number.isFinite(st);
      const l = has ? ((st - t0) / span) * 100 : 0, w = has ? ((s.duration_ms || 0) / span) * 100 : 0;
      const gap = has && prevEnd != null ? st - prevEnd : 0;
      rows += `<div class="node ${u.sel === i ? 'on' : ''}" data-step="${i}">
        <div class="nl" style="padding-left:28px"><span class="guide" style="left:11px;top:-20px;width:12px;height:40px"></span>
          <span class="ico ${s.role}">${ICON[s.role]}</span><span class="nm">${stepName(s)}</span><span class="du">${dshort(s.duration_ms)}</span>${s.denied_count ? `<span class="bad">${t('tr.denied.n', { n: s.denied_count })}</span>` : ''}</div>
        <div class="wf"><span class="lane"></span>${gap > 60_000 ? `<span class="gap" style="left:${(((prevEnd - t0) / span) * 100).toFixed(2)}%">${t('tr.wait', { d: dshort(gap) })}</span>` : ''}${has ? `<span class="b ${s.role}" style="left:${l.toFixed(2)}%;width:${w.toFixed(2)}%" title="${esc(fmt(s.started_at))} · ${dshort(s.duration_ms)}"></span>` : ''}</div></div>`;
      if (has) prevEnd = st + (s.duration_ms || 0);
    });
  } else {
    rows += `<div class="tr-head tree"><span></span><span>${t('tr.cost')}</span><span>${t('tr.turns')}</span><span>${t('tr.tools')}</span></div>
      <div class="node tree static"><div class="nl"><span class="ico root">${ICON.root}</span><span class="nm root">${esc(o.id)}</span>${span ? `<span class="du">${dshort(span)}</span>` : ''}</div><span class="c">${usd(tot)}</span><span class="c"></span><span class="c">${steps.reduce((a, s) => a + s.tool_count, 0)}</span></div>`;
    steps.forEach((s, i) => {
      const open = u.open.includes(i);
      rows += `<div class="node tree ${u.sel === i ? 'on' : ''}" data-step="${i}">
        <div class="nl" style="padding-left:24px"><span class="guide" style="left:11px;top:-20px;width:10px;height:40px"></span>
          ${s.tool_calls.length ? `<button type="button" class="caret ${open ? '' : 'closed'}" data-caret="${i}" aria-label="toggle">${CHEV}</button>` : '<span class="caret"></span>'}
          <span class="ico ${s.role}">${ICON[s.role]}</span><span class="nm">${stepName(s)}</span><span class="du">${dshort(s.duration_ms)}</span>${s.denied_count ? `<span class="bad">${t('tr.denied.n', { n: s.denied_count })}</span>` : ''}</div>
        <span class="c">${usd(s.cost_usd, 3)}</span><span class="c">${nfmt(s.num_turns)}</span><span class="c">${s.tool_count}</span></div>`;
      if (open) {
        s.tool_calls.forEach((c, k) => {
          const hl = u.hl && u.hl[0] === i && u.hl[1] === k;
          rows += `<div class="node tree call ${hl ? 'hl' : ''}" data-call="${i}:${k}">
            <div class="nl" style="padding-left:66px"><span class="guide" style="left:43px;top:-16px;width:16px;height:32px"></span>
              <span class="ico tool ${c.ok === false ? 'bad' : ''}">${c.ok === false ? ICON.no : ICON.ok}</span><span class="tl">${esc(c.tool)}</span><span class="arg" title="${esc(c.summary)}">${esc(relPath(c.summary, o.id))}</span></div>
            <span class="c"></span><span class="c"></span><span class="c"></span></div>`;
        });
      }
    });
  }

  // 右侧详情
  const s = steps[u.sel], tk = s.tokens;
  const ttot = tk ? tk.input + tk.cache_read + tk.cache_creation + tk.output : 0;
  const nb = s.denied_count;
  const list = s.tool_calls.map((c, k) => [c, k]).filter(([c]) => u.filter === 'all' || c.ok === false);
  const calls = list.length
    ? list.map(([c, k]) => `<div class="call ${c.ok === false ? 'denied' : ''} ${u.hl && u.hl[0] === u.sel && u.hl[1] === k ? 'flash' : ''}" data-ck="${k}"><span class="${c.ok === false ? 'nom' : c.ok === true ? 'okm' : 'unk'}" title="${esc(c.ok === false ? t('tr.call.denied') : c.ok === true ? t('tr.call.ok') : t('tr.call.unknown'))}">${c.ok === false ? '✕' : c.ok === true ? '✓' : '·'}</span><span class="tool">${esc(c.tool)}</span><span class="arg" title="${esc(c.summary)}">${esc(relPath(c.summary, o.id))}</span>${c.ok === false && c.reason ? `<div class="why">${esc(c.reason.replace(/^工厂授权边界：/, ''))}</div>` : ''}</div>`).join('')
    : `<div class="call"><span></span><span></span><span class="arg">${u.filter === 'all' ? t('tr.nocalls') : t('tr.nodenied')}</span></div>`;
  const seg = (v, c) => (v ? `<i style="flex:${Math.max(v, ttot * 0.006)};background:var(--c-${c})"></i>` : '');
  const detail = `<div class="dt-h"><span class="ico ${s.role}">${ICON[s.role]}</span><div><h2>${stepName(s)}</h2><div class="when">${s.started_at ? esc(fmt(s.started_at)) : '—'} · ${esc(s.label)}</div></div></div>
    ${s.has_result ? '' : `<p class="note">${t('tr.noresult')}</p>`}
    <div class="stats"><div><div class="k">${t('tr.dur')}</div><div class="v">${dshort(s.duration_ms)}</div></div><div><div class="k">${t('tr.turns')}</div><div class="v">${nfmt(s.num_turns)}</div></div><div><div class="k">${t('tr.cost')}</div><div class="v">${usd(s.cost_usd, 3)}</div></div><div><div class="k">${t('tr.tools')}</div><div class="v">${s.tool_count}</div></div></div>
    ${tk ? `<div class="sec">Tokens <span class="pill n">${(ttot / 1000).toFixed(1)}k</span></div>
      <div class="tok">${seg(tk.cache_read, 'cyan')}${seg(tk.cache_creation, 'violet')}${seg(tk.output, 'lime')}${seg(tk.input, 'orange')}</div>
      <div class="toklg"><div><span>${t('tr.tok.cache_read')}</span><b style="color:var(--c-cyan)">${nfmt(tk.cache_read)}</b></div><div><span>${t('tr.tok.cache_creation')}</span><b style="color:var(--c-violet)">${nfmt(tk.cache_creation)}</b></div><div><span>${t('tr.tok.out')}</span><b style="color:var(--c-lime)">${nfmt(tk.output)}</b></div><div><span>${t('tr.tok.in')}</span><b style="color:var(--c-orange)">${nfmt(tk.input)}</b></div></div>` : ''}
    <div class="sec">${t('tr.tools')}<div class="filters"><button type="button" class="tb-btn ${u.filter === 'all' ? 'on' : ''}" data-tfilter="all">${t('tr.f.all', { n: s.tool_calls.length })}</button><button type="button" class="tb-btn bad ${u.filter === 'bad' ? 'on' : ''}" data-tfilter="bad">${t('tr.f.bad', { n: nb })}</button></div></div>
    <div class="calls">${calls}</div>`;

  return `<div class="tr-wrap">
    <div class="tr-left">
      <div class="tr-bar"><span class="eyebrow">Trace</span><button type="button" class="tb-btn ${mode === 'tree' ? 'on' : ''}" data-tmode="tree">${t('tr.mode.tree')}</button><button type="button" class="tb-btn ${mode === 'waterfall' ? 'on' : ''}" data-tmode="waterfall" ${span ? '' : 'disabled'}>${t('tr.mode.waterfall')}</button>
        <div class="tr-sum num"><span>${t('tr.sum.steps')} <b>${steps.length}</b></span>${span ? `<span>${t('tr.sum.span')} <b>${dshort(span)}</b></span>` : ''}<span>${t('tr.cost')} <b>${usd(tot)}</b></span><span>${t('tr.denied')} <b class="${denied ? 'bad' : ''}">${denied}</b></span></div></div>
      ${rows}
    </div>
    <div class="tr-right">${detail}</div>
  </div>`;
}

/** 只重画 Trace 面板（不动审批卡里正在输入的内容） */
function rerenderTrace() {
  const pane = $('.pane');
  if (pane && state.tab === 'trace' && state.detail) pane.innerHTML = tabTrace(state.detail);
}

$('#main').addEventListener('click', (e) => {
  if (state.tab !== 'trace' || !state.tr) return;
  const u = state.tr;
  const caret = e.target.closest('[data-caret]');
  if (caret) { const i = +caret.dataset.caret; u.open = u.open.includes(i) ? u.open.filter((x) => x !== i) : [...u.open, i]; rerenderTrace(); return; }
  const call = e.target.closest('[data-call]');
  if (call) {
    const [i, k] = call.dataset.call.split(':').map(Number);
    u.sel = i; u.hl = [i, k]; u.filter = 'all';
    rerenderTrace();
    $(`.call[data-ck="${k}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    return;
  }
  const st = e.target.closest('[data-step]');
  if (st) { u.sel = +st.dataset.step; u.hl = null; u.filter = 'all'; rerenderTrace(); return; }
  const m = e.target.closest('[data-tmode]');
  if (m) { u.mode = m.dataset.tmode; rerenderTrace(); return; }
  const f = e.target.closest('[data-tfilter]');
  if (f) { u.filter = f.dataset.tfilter; u.hl = null; rerenderTrace(); }
});

function tabTrace(d) {
  const id = d.order.id, key = `${id}@${d.order.updated_at}`;
  if (state.trace?.key === key) return traceHtml(d, state.trace.data.steps);
  if (state.trace?.loading !== key) {
    state.trace = { loading: key };
    api(`/api/orders/${encodeURIComponent(id)}/trace`).then((data) => {
      state.trace = { key, data };
      if (state.tab === 'trace' && state.detail?.order?.id === id) rerenderTrace();
    }).catch((err) => { state.trace = null; toast(err.message, true); });
  }
  return `<p class="muted">${t('db.loading')}</p>`;
}

// ---------- 代码改动页签：按需取 /api/orders/:id/diff，订单有更新（updated_at 变）时重取 ----------
/** patch 逐行分类 + 先转义再拼 HTML（纯函数，可单测） */
function diffHtml(data) {
  if (!data || (!data.patch && !data.stat)) return `<p class="muted">${t('df.empty')}</p>`;
  const cls = (l) => l.startsWith('diff --git') ? 'df-file' : l.startsWith('@@') ? 'df-hunk' : l.startsWith('+++') || l.startsWith('---') || l.startsWith('index ') ? 'df-meta' : l.startsWith('+') ? 'df-add' : l.startsWith('-') ? 'df-del' : 'df-ctx';
  const lines = String(data.patch || '').split('\n').map((l) => `<div class="df-line ${cls(l)}">${esc(l) || ' '}</div>`).join('');
  return `<div class="diff">${data.truncated ? `<div class="df-trunc">${t('df.truncated')}</div>` : ''}
    <div class="eyebrow">${esc(data.branch)}</div><pre class="df-stat">${esc(data.stat)}</pre>
    <div class="df-patch">${lines}</div></div>`;
}

function tabDiff(d) {
  const id = d.order.id, key = `${id}@${d.order.updated_at}`;
  if (state.diff?.key === key) return diffHtml(state.diff.data);
  if (state.diff?.loading !== key) {
    state.diff = { loading: key };
    api(`/api/orders/${encodeURIComponent(id)}/diff`).then((data) => {
      state.diff = { key, data };
      if (state.tab === 'diff' && state.detail?.order?.id === id) { const pane = $('.pane'); if (pane) pane.innerHTML = diffHtml(data); }
    }).catch((err) => { state.diff = null; toast(err.message, true); });
  }
  return `<p class="muted">${t('df.loading')}</p>`;
}

function renderDetail() {
  const d = state.detail; if (!d) return;
  const o = d.order;
  if (pick.apFor !== o.id) { pick.ap = []; pick.apFor = o.id; } // 换订单：丢掉上一单没发出去的图
  const live = o.manager.running ? t('dt.thinking') : o.status === 'WORKING' ? t('dt.working', { ago: ago(o.runs.at(-1)?.heartbeat_at) }) : '';
  const tabs = { contract: t('tab.contract'), timeline: t('tab.timeline'), reports: t('tab.reports'), reconcile: t('tab.reconcile'), trace: t('tab.trace'), diff: t('tab.diff') };
  const pane = { contract: tabContract, timeline: tabTimeline, reports: tabReports, reconcile: tabReconcile, trace: tabTrace, diff: tabDiff }[state.tab](d);
  $('#main').innerHTML = `
    <div class="dh"><div><div class="eyebrow">${t('dt.eyebrow', { id: o.id })}</div><h1>${esc(o.title)}</h1>
      <div class="meta"><span class="badge ${o.status} ${live ? 'pulse' : ''}">${STATUS[o.status]}</span>${o.contract.kind ? `<span>${KIND[o.contract.kind]}${o.contract.phase === 'probe' ? t('dt.phase') : ''}</span>` : ''}${o.contract.task_type ? `<span>${TTYPE[o.contract.task_type]}</span>` : ''}${o.important ? `<span>${t('meta.important')}</span>` : ''}${o.discuss_first ? `<span>${t('meta.discuss')}</span>` : ''}<span>${t('dt.attempts', { a: o.attempts, m: state.status?.maxAttempts ?? 3 })}</span><span>${t('dt.cost', { c: o.cost_usd.toFixed(2), b: (o.budget_usd ?? state.status?.maxOrderUsd ?? 5).toFixed(2) })}</span>${live ? `<span>${live}</span>` : ''}</div></div>
      <div class="actions-top">${o.status === 'DRAFT' ? `<button class="btn small primary" data-act="submit">${t('dt.submit')}</button> ` : ''}${o.status !== 'DRAFT' && o.status !== 'HANDOVER' && o.status !== 'DONE' && o.status !== 'CANCELLED' && o.status !== 'WAITING_USER' && d.handover_cmd && !o.manager.running && o.status !== 'WORKING' ? `<button class="btn small" data-act="handover">${t('ap.handover')}</button>` : ''}
      ${o.status !== 'DONE' && o.status !== 'CANCELLED' && o.status !== 'WAITING_USER' ? ` <button class="btn small danger" data-act="cancel">${t('dt.cancel')}</button>` : ''}</div></div>
    <div class="req">${esc(o.requirement)}${o.source ? `\n\n${t('dt.source', { s: esc(o.source) })}` : ''}${o.pointers ? `\n${t('dt.pointers', { p: esc(o.pointers) })}` : ''}\n${t('dt.repo', { r: esc(o.repo) })}${gallery(o.id, o.requirement_images)}</div>
    ${approvalCard(d)}${handoverBox(d)}
    <div class="tabs">${Object.entries(tabs).map(([k, v]) => `<button class="tab ${state.tab === k ? 'on' : ''}" data-tab="${k}">${v}</button>`).join('')}</div>
    <div class="pane">${pane}</div>`;
}

$('#main').addEventListener('click', async (e) => {
  const tab = e.target.closest('[data-tab]');
  if (tab) { state.tab = tab.dataset.tab; renderDetail(); return; }
  const btn = e.target.closest('[data-act]');
  if (!btn || !state.detail) return;
  const act = btn.dataset.act;
  const id = state.detail.order.id;
  const text = $('#a-text')?.value || '';
  if (act === 'edit-open') {
    const ta = $('#a-text');
    ta.value = state.detail.files.contract_draft || '';
    ta.classList.add('code');
    btn.outerHTML = editBtn();
    ta.focus();
    return;
  }
  if (act === 'preview-start' || act === 'preview-stop') {
    btn.disabled = true;
    if (act === 'preview-start') btn.textContent = t('pv.starting');
    try {
      state.detail = await api(`/api/orders/${id}/preview`, { method: act === 'preview-start' ? 'POST' : 'DELETE' });
      toast(act === 'preview-start' ? t('toast.pv.started') : t('toast.pv.stopped'));
      renderDetail();
    } catch (err) { toast(err.message, true); await loadDetail(id); }
    return;
  }
  if (act === 'cancel' && !confirm(t('cf.cancel'))) return;
  if ((act === 'reject') && !text.trim()) { toast(t('toast.needcomment'), true); $('#a-text')?.focus(); return; }
  const option = document.querySelector('input[name="a-opt"]:checked')?.value;
  btn.disabled = true;
  try {
    const withImgs = (act === 'reject' || act === 'respond') && pick.ap.length;
    state.detail = await api(`/api/orders/${id}/action`, { method: 'POST', body: { action: act, text, option, ...(withImgs ? { images: imagesBody('ap') } : {}) } });
    if (withImgs) pick.ap = [];
    toast(I18N.has(`toast.act.${act}`) && act !== 'default' ? t(`toast.act.${act}`) : t('toast.act.default'));
    renderDetail(); refreshList();
  } catch (err) { toast(err.message, true); btn.disabled = false; }
});

// ---------- 教训 ----------
function lessonCard(l) {
  const st = I18N.has(`ls.status.${l.status}`) ? t(`ls.status.${l.status}`) : undefined;
  return `<div class="lesson" data-lid="${esc(l.id)}">
    <div class="lh"><span class="badge ${l.status === 'approved' ? 'DONE' : l.status === 'candidate' ? 'WAITING_USER' : 'CANCELLED'}">${st}</span><span>${l.kind === 'default_acceptance' ? t('ls.kind.default') : t('ls.kind.rule')}</span><span>${l.task_type}</span><span>${l.audience === 'worker' ? t('ls.aud.worker') : t('ls.aud.manager')}</span><span class="scope ${l.scope === 'repo' ? 'repo' : 'all'}" title="${esc(l.repo || '')}">${l.scope === 'repo' ? t('ls.scope.repo', { r: esc((l.repo || '').split('/').filter(Boolean).pop() || '?') }) : t('ls.scope.all')}</span><span>${t('ls.evidence')} ${l.evidence_orders.map((x) => `<a href="#/order/${esc(x)}">${esc(x)}</a>`).join(' ')}</span>${l.review_by ? `<span>${t('ls.review', { d: esc(l.review_by) })}</span>` : ''}</div>
    <div class="rule"><b>${t('ls.when')}</b> ${esc(l.trigger)}<br><b>${t('ls.then')}</b> ${esc(l.rule)}</div>
    ${l.note ? `<div class="muted" style="font-size:12.5px">${esc(l.note)}</div>` : ''}
    <div class="actions">${l.status === 'candidate' ? `<button class="btn small primary" data-lact="approve">${t('ls.approve')}</button><button class="btn small" data-lact="edit">${t('ls.edit')}</button><button class="btn small" data-lact="reject">${t('ls.reject')}</button>` : ''}${l.status === 'approved' ? `<button class="btn small" data-lact="retire">${t('ls.retire')}</button>` : ''}${l.status !== 'rejected' ? `<button class="btn small" data-lact="scope" data-scope="${l.scope === 'repo' ? 'all' : 'repo'}">${l.scope === 'repo' ? t('ls.toAll') : t('ls.toRepo')}</button>` : ''}</div>
  </div>`;
}

async function renderLessons() {
  const { lessons, distilling } = await api('/api/lessons');
  const cand = lessons.filter((l) => l.status === 'candidate');
  const appr = lessons.filter((l) => l.status === 'approved');
  const rej = lessons.filter((l) => l.status === 'rejected');
  // 按条件注入后，同一工位、同一仓库一次最多会注入多少条：通用的 + 该仓库专属的。超过上限就提醒清理（不截断，避免悄悄丢规则）
  const LESSON_CAP = 10;
  const repos = [...new Set(appr.filter((l) => l.scope === 'repo' && l.repo).map((l) => l.repo))];
  const over = [];
  for (const aud of ['manager', 'worker']) {
    const common = appr.filter((l) => l.audience === aud && l.scope !== 'repo').length;
    for (const r of repos.length ? repos : [null]) {
      const n = common + appr.filter((l) => l.audience === aud && l.scope === 'repo' && l.repo === r).length;
      if (n > LESSON_CAP) over.push(t('ls.over.item', { aud: aud === 'worker' ? t('ls.aud.worker') : t('ls.aud.manager'), r: esc(r ? r.split('/').filter(Boolean).pop() : t('ls.scope.all')), n }));
    }
  }
  $('#main').innerHTML = `<div class="panel" style="max-width:980px">
    <div class="dh"><div><h1>${t('ls.title')}</h1><p class="muted">${t('ls.intro')}</p></div>
    <button class="btn" id="distill" ${distilling ? 'disabled' : ''}>${distilling ? t('ls.distilling') : t('ls.distill')}</button></div>
    ${over.length ? `<div class="pkg" style="border:1px solid var(--amber-line);background:var(--amber-bg);border-radius:10px;padding:10px 14px;margin:12px 0;font-size:13px"><b style="color:var(--amber)">${t('ls.over.title', { cap: LESSON_CAP })}</b><br>${over.join('<br>')}</div>` : ''}
    <h3>${t('ls.cand')}（${cand.length}）</h3>${cand.map(lessonCard).join('') || `<p class="muted">${t('ls.empty')}</p>`}
    <h3>${t('ls.rules')}（${appr.length}）</h3>${appr.map(lessonCard).join('') || `<p class="muted">${t('ls.empty')}</p>`}
    ${rej.length ? `<details><summary>${t('ls.status.rejected')}（${rej.length}）</summary>${rej.map(lessonCard).join('')}</details>` : ''}</div>`;
  $('#distill').onclick = async () => { await api('/api/lessons/distill', { method: 'POST' }); toast(t('toast.distill')); renderLessons(); };
}

document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-lact]'); if (!b) return;
  const lid = b.closest('[data-lid]').dataset.lid;
  const act = b.dataset.lact;
  const body = { action: act };
  if (act === 'edit') {
    const card = b.closest('.lesson');
    const rule = prompt(t('pr.edit'), card.querySelector('.rule').innerText.split('\n').pop().replace(new RegExp(`^${t('ls.then')}\\s*`), ''));
    if (rule == null) return; body.rule = rule;
  }
  if (act === 'scope') body.scope = b.dataset.scope;
  if (act === 'retire' || act === 'reject') { const n = prompt(t('pr.reason')); if (n == null) return; body.note = n || undefined; }
  try { await api(`/api/lessons/${lid}/action`, { method: 'POST', body }); toast(t('toast.updated')); route(); } catch (err) { toast(err.message, true); }
});

// ---------- 小单白名单 ----------
async function renderWhitelist(draft) {
  const wl = await api('/api/whitelist');
  const entries = draft || wl.entries; // draft：切换语言时保留尚未保存的行
  const profiles = Object.keys(state.status?.profiles || { readonly: 1, dev: 1, doc: 1, research: 1 });
  const row = (e = {}) => `<tr><td><input data-k="category" value="${esc(e.category)}"></td><td><input data-k="description" value="${esc(e.description)}"></td>
    <td><select data-k="task_type">${['dev', 'doc', 'research'].map((t) => `<option ${e.task_type === t ? 'selected' : ''} value="${t}">${TTYPE[t]}</option>`).join('')}</select></td>
    <td><select data-k="profile">${profiles.map((p) => `<option ${e.profile === p ? 'selected' : ''}>${p}</option>`).join('')}</select></td>
    <td><button class="btn small danger" data-del>${t('wl.del')}</button></td></tr>`;
  $('#main').innerHTML = `<div class="panel" style="max-width:1000px"><h1>${t('nav.whitelist')}</h1>
    <p class="muted">${t('wl.intro')}</p>
    <p class="muted">${t('wl.signed')}${esc(wl.signed_by || '—')} ${wl.signed_at ? fmt(wl.signed_at) : ''}</p>
    <table class="wl-table"><thead><tr><th>${t('wl.th.category')}</th><th>${t('wl.th.description')}</th><th>${t('wl.th.task_type')}</th><th>${t('wl.th.profile')}</th><th></th></tr></thead><tbody id="wl-body">${entries.map(row).join('')}</tbody></table>
    <p style="display:flex;gap:8px"><button class="btn" id="wl-add">${t('wl.add')}</button><button class="btn primary" id="wl-save">${t('wl.save')}</button></p></div>`;
  $('#wl-add').onclick = () => $('#wl-body').insertAdjacentHTML('beforeend', row());
  $('#wl-body').onclick = (e) => { if (e.target.matches('[data-del]')) e.target.closest('tr').remove(); };
  $('#wl-save').onclick = async () => {
    try { await api('/api/whitelist', { method: 'PUT', body: { entries: collectWhitelist() } }); toast(t('toast.wl.saved')); renderWhitelist(); } catch (err) { toast(err.message, true); }
  };
}
const collectWhitelist = () => [...$('#wl-body').querySelectorAll('tr')].map((tr) => Object.fromEntries([...tr.querySelectorAll('[data-k]')].map((i) => [i.dataset.k, i.value.trim()])));

// ---------- 首页：需要你处理 + Dashboard（KPI 同比上一期、每单花费图、角色/失败/阶段/被拒/结论、订单表） ----------
const cv = (n) => `var(--c-${n})`;
const BAD = 'var(--red)';

const WAIT_ICON = { sign_contract: 'pen', question: 'ask', escalation: 'alert', final_accept: 'accept' };
function inboxHtml() {
  const rank = { WAITING_USER: 0, HANDOVER: 1, DRAFT: 2 };
  const todo = state.orders.filter(NEEDS_YOU).sort((a, b) => rank[a.status] - rank[b.status] || (a.waiting_since || a.updated_at).localeCompare(b.waiting_since || b.updated_at));
  const busy = state.orders.filter((o) => BUSY.has(o.status)).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  const item = (o) => {
    const ic = o.status === 'HANDOVER' ? 'chat' : o.status === 'DRAFT' ? 'file' : WAIT_ICON[o.waiting] || 'alert';
    const label = o.status === 'WAITING_USER' && o.waiting ? WAIT[o.waiting] : STATUS[o.status];
    const since = o.status === 'WAITING_USER' ? o.waiting_since : o.updated_at;
    return `<a class="todo-i ${o.status}" href="#/order/${esc(o.id)}"><span class="ic">${ICON[ic]}</span>
      <div style="min-width:0"><div class="tt">${esc(o.title)}</div>
        <div class="sub"><span>${esc(o.id)}</span><span style="color:inherit">${esc(label || '')}</span>${since ? `<span>${t('home.since', { ago: ago(since) })}</span>` : ''}${o.kind ? `<span>${KIND[o.kind] || ''}</span>` : ''}</div>
        ${o.waiting_question ? `<div class="q">${esc(o.waiting_question)}</div>` : ''}</div>
      <span class="go">${t(o.status === 'DRAFT' ? 'home.go.draft' : 'home.go')}</span></a>`;
  };
  const left = todo.length
    ? `<div class="todo">${todo.map(item).join('')}</div>`
    : `<div class="calm"><span class="ic">${ICON.calm}</span><div><b>${t('home.calm.title')}</b><div class="muted">${busy.length ? t('home.calm.busy', { n: busy.length }) : t('home.calm.idle')}</div></div><span style="flex:1"></span><a class="btn small" href="#/new">${t('nav.new')}</a></div>`;
  const right = busy.length
    ? `<div class="busy-list">${busy.map((o) => `<a class="busy-i" href="#/order/${esc(o.id)}"><span class="dot ${o.status} live"></span><span class="tt">${esc(o.title)}</span><span class="st">${STATUS[o.status]}${o.heartbeat_at ? ` · ${ago(o.heartbeat_at)}` : ''}</span></a>`).join('')}</div>`
    : `<p class="note" style="margin:6px 0 0">${t('home.busy.none')}</p>`;
  return `<div class="inbox">
    <div><div class="sec-h"><h2>${t('home.todo')}</h2><span class="pill ${todo.length ? 'a' : 'n'}">${todo.length}</span></div>${left}</div>
    <div><div class="sec-h"><h2>${t('home.busy')}</h2><span class="pill n">${busy.length}</span></div><div class="card" style="padding:8px">${right}</div></div>
  </div>`;
}

function renderInbox() { const el = $('#inbox'); if (el) el.innerHTML = inboxHtml(); }

async function renderHome() {
  const ranges = ['24h', '7d', '30d'];
  $('#main').innerHTML = `<div class="ph"><div><div class="eyebrow">${t('home.eyebrow')}</div><h1>${t('home.title')}</h1><p>${t('db.intro')}</p></div></div>
    <section class="home-sec" id="inbox">${inboxHtml()}</section>
    <section class="home-sec"><div class="sec-h"><h2>${t('db.title')}</h2><span style="flex:1"></span><div class="seg" id="db-range">${ranges.map((r) => `<button type="button" class="${state.dashRange === r ? 'on' : ''}" data-range="${r}">${t(`db.range.${r}`)}</button>`).join('')}</div></div>
      <div id="db-body"><div class="frame"><p class="note" style="padding:24px">${t('db.loading')}</p></div></div></section>`;
  await loadDash();
}

async function loadDash() {
  const range = state.dashRange;
  const s = await api(`/api/dashboard?range=${range}`);
  const body = $('#db-body');
  if (!body || range !== state.dashRange) return; // 加载期间已切走
  // 兼容旧版后端（服务未重启时没有这些字段）：补默认值，图表照常画，只是少了对比与结论
  s.budget_usd ??= state.status?.maxOrderUsd ?? 5;
  s.denied_categories ??= [];
  s.insights ??= [];
  for (const o of s.orders || []) {
    o.budget_usd ??= s.budget_usd;
    o.waiting_ms ??= 0;
    o.first_pass ??= o.completed && o.attempts === 1;
    if (o.delivery_ms === undefined) o.delivery_ms = o.completed ? Date.parse(o.at) - Date.parse(o.created_at) : null;
  }
  state.dash = s;
  body.innerHTML = s.empty ? `<div class="frame"><p class="empty">${t('db.empty')}</p></div>` : dashHtml(s);
  drawCharts();
}

$('#main').addEventListener('click', (e) => {
  const b = e.target.closest('[data-range]');
  if (b) {
    state.dashRange = b.dataset.range;
    document.querySelectorAll('#db-range [data-range]').forEach((x) => x.classList.toggle('on', x === b));
    loadDash().catch((err) => toast(err.message, true));
    return;
  }
  const row = e.target.closest('tr[data-order]');
  if (row && !e.target.closest('a')) location.hash = `#/order/${row.dataset.order}/trace`;
});

function niceMax(v) {
  if (!(v > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}
let sparkSeq = 0;
function spark(vals, color) {
  if (vals.length < 2) return '<svg class="spark"></svg>';
  const w = 200, h = 28, max = Math.max(...vals), min = Math.min(...vals, 0);
  const pts = vals.map((v, i) => [(i / (vals.length - 1)) * w, h - 2 - ((v - min) / (max - min || 1)) * (h - 6)]);
  const d = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ',' + p[1].toFixed(1)).join('');
  const id = `sg${++sparkSeq}`;
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true"><defs><linearGradient id="${id}" x1="0" x2="0" y1="0" y2="1"><stop offset="0" style="stop-color:${color};stop-opacity:.32"/><stop offset="1" style="stop-color:${color};stop-opacity:0"/></linearGradient></defs><path d="${d}L${w},${h}L0,${h}Z" fill="url(#${id})"/><path d="${d}" fill="none" style="stroke:${color}" stroke-width="1.5" vector-effect="non-scaling-stroke"/></svg>`;
}

/** 与上一期对比的药丸。kind: pct（相对变化）/ abs（单数差）/ pp（百分点）；lowerBetter：越低越好（花费、时长） */
function deltaPill(cur, prev, kind, lowerBetter, prevText) {
  const tip = prevText != null ? ` title="${esc(t('db.prev.tip', { v: prevText }))}"` : '';
  if (cur == null || prev == null || (kind === 'pct' && !prev)) return `<span class="pill n"${tip}>${t('db.prev.none')}</span>`;
  const d = kind === 'pct' ? cur / prev - 1 : cur - prev;
  const shown = kind === 'pct' ? `${Math.round(Math.abs(d) * 100)}%` : kind === 'pp' ? `${Math.round(Math.abs(d) * 100)}pp` : String(Math.abs(d));
  const flat = kind === 'pct' ? Math.abs(d) < 0.005 : kind === 'pp' ? Math.abs(d) < 0.005 : d === 0;
  const cls = flat ? 'n' : (d < 0) === lowerBetter ? 'g' : 'r';
  return `<span class="pill ${cls}"${tip}>${flat ? '±0' : (d > 0 ? '+' : '−') + shown} ${t('db.prev.vs')}</span>`;
}

function insightText(i) {
  const p = Object.fromEntries(Object.entries(i.params || {}).map(([k, v]) => [k, esc(v)]));
  if (i.params?.cat) p.cat = t(`db.dc.${i.params.cat}`);
  return I18N.has(`db.ins.${i.key}`) ? t(`db.ins.${i.key}`, p) : esc(i.key);
}

const FAIL_COLOR = { VERIFY_FAILED: 'pink', BLOCKED: 'orange', MERGE_CONFLICT: 'violet', BUDGET: 'cyan' };

function dashHtml(s) {
  const k = s.kpi, p = s.kpi_prev;
  const done = s.orders.filter((o) => o.completed).slice().reverse(); // 时间正序
  const all = s.orders.slice().reverse();
  const cum = all.reduce((a, o) => (a.push((a.at(-1) || 0) + o.cost_usd), a), []);
  const passSeq = done.map((_, i) => done.slice(0, i + 1).filter((x) => x.first_pass).length / (i + 1));
  const over = done.filter((o) => o.cost_usd > o.budget_usd).length;
  const na = t('db.nodata');
  const kpi = (icon, color, pill, v, l, sp) => `<div class="card kpi"><div class="row"><span class="ic" style="color:${color}">${ICON[icon]}</span>${pill}</div><div class="v num">${v}</div><div class="l">${l}</div>${sp}</div>`;
  const min = (ms) => (ms == null ? na : `${(ms / 60000).toFixed(1)}<small>${t('db.u.min')}</small>`);
  const hrs = (ms) => (ms < 3_600_000 ? `${(ms / 60000).toFixed(0)}<small>${t('db.u.min')}</small>` : `${(ms / 3_600_000).toFixed(1)}<small>${t('db.u.hour')}</small>`);
  const waitAvg = s.orders.length ? k.waiting_ms / s.orders.length : 0;

  const roles = [['manager', s.by_role.manager, 'sky'], ['worker', s.by_role.worker, 'orange'], ...(s.by_role.cold == null ? [] : [['cold', s.by_role.cold, 'lime']])];
  const rtot = roles.reduce((a, r) => a + r[1], 0) || 1;
  const fmax = Math.max(1, ...s.failures.map((f) => f.count));
  const ftot = s.failures.reduce((a, f) => a + f.count, 0);
  const cats = s.denied_categories || [];
  const cmax = Math.max(1, ...cats.map((c) => c.count));
  const ctot = cats.reduce((a, c) => a + c.count, 0);
  const pRaw = Math.max(1000, ...s.phases.map((x) => x.p90_ms || 0));
  const pMaxMs = pRaw > 120_000 ? niceMax(pRaw / 60_000) * 60_000 : niceMax(pRaw / 1000) * 1000; // 刻度落在整分 / 整秒上
  const costs = done.map((o) => o.cost_usd).sort((a, b) => a - b);
  const median = costs.length ? costs[Math.floor((costs.length - 1) / 2)] : null;
  const LV = { bad: 'r', warn: 'a', info: 'n', good: 'g' };

  return `<div class="frame">
  <div class="kpis">
    ${kpi('check', cv('teal'), deltaPill(k.completed, p?.completed, 'abs', false, p ? String(p.completed) : null), k.completed, t('db.kpi.completed'), spark(done.map((_, i) => i + 1), cv('teal')))}
    ${kpi('coin', cv('cyan'), deltaPill(k.total_cost_usd, p?.total_cost_usd, 'pct', true, p ? usd(p.total_cost_usd) : null), usd(k.total_cost_usd), t('db.kpi.total_cost'), spark(cum, cv('cyan')))}
    ${kpi('avg', cv('lime'), over ? `<span class="pill r">${t('db.kpi.over', { n: over })}</span>` : deltaPill(k.avg_cost_usd, p?.avg_cost_usd, 'pct', true, p?.avg_cost_usd != null ? usd(p.avg_cost_usd) : null), k.avg_cost_usd == null ? na : usd(k.avg_cost_usd), t('db.kpi.avg_cost'), spark(done.map((o) => o.cost_usd), cv('lime')))}
    ${kpi('clock', cv('violet'), deltaPill(k.avg_delivery_ms, p?.avg_delivery_ms, 'pct', true, p?.avg_delivery_ms != null ? dshort(p.avg_delivery_ms) : null), min(k.avg_delivery_ms), t('db.kpi.avg_delivery'), spark(done.map((o) => (o.delivery_ms || 0) / 60000), cv('violet')))}
    ${kpi('target', 'var(--amber)', deltaPill(k.first_pass_rate, p?.first_pass_rate, 'pp', false, p?.first_pass_rate != null ? `${Math.round(p.first_pass_rate * 100)}%` : null), k.first_pass_rate == null ? na : `${Math.round(k.first_pass_rate * 100)}<small>%</small>`, `${t('db.kpi.first_pass')} · ${k.first_pass.passed}/${k.first_pass.total}`, spark(passSeq, 'var(--amber)'))}
    ${kpi('hour', cv('pink'), `<span class="pill n" title="${esc(t('db.kpi.wait.tip'))}">${t('db.kpi.wait.avg', { d: dshort(waitAvg) })}</span>`, hrs(k.waiting_ms), t('db.kpi.waiting'), spark(all.map((o) => (o.waiting_ms || 0) / 60000), cv('pink')))}
  </div>

  <div class="dgrid g-main">
    <div class="card"><div class="card-h"><div><h3>${t('db.c.cost')}</h3><div class="sub">${t('db.c.cost.sub')}</div></div><span class="pill n">${t('db.n.orders', { n: done.length })}</span></div>
      <div class="big"><b class="num" style="color:${cv('lime')}">${k.avg_cost_usd == null ? na : usd(k.avg_cost_usd)}</b>${median != null ? `<span class="pill n">${t('db.median', { v: usd(median) })}</span>` : ''}</div>
      <div id="cost-chart" class="chart-host"></div>
      <div class="legend"><span><i class="sw-dot" style="background:${cv('lime')}"></i>${t('db.lg.cost')}</span><span><i class="sw-dash" style="border-color:${BAD}"></i>${t('db.lg.budget', { b: usd(s.budget_usd) })}</span><span><i class="sw-dash" style="border-color:${cv('violet')}"></i>${t('db.lg.rework')}</span></div></div>
    <div class="card"><div class="card-h"><div><h3>${t('db.c.roles')}</h3><div class="sub">${t('db.c.roles.sub')}</div></div></div>
      <div class="big"><b class="num">${usd(rtot)}</b><span class="pill n">${t('db.roles.top', { p: Math.round((s.by_role.manager / rtot) * 100) })}</span></div>
      <div class="split">${roles.map((r) => `<i style="width:${(r[1] / rtot) * 100}%;background:${cv(r[2])}"></i>`).join('')}</div>
      <div class="roles">${roles.map((r) => `<div class="role"><span class="sw" style="background:${cv(r[2])}"></span><span>${t(`db.role.${r[0]}`)}</span><span class="num mono">${usd(r[1])}</span><span class="pct">${((r[1] / rtot) * 100).toFixed(1)}%</span></div>`).join('')}</div>
      ${s.by_role.cold == null ? `<p class="note">${t('db.role.cold.na')}</p>` : ''}
      <div class="hr"></div>
      <div class="card-h" style="margin-bottom:10px"><div><h3>${t('db.c.failures')}</h3><div class="sub">${t('db.c.failures.sub')}</div></div><span class="pill ${ftot ? 'r' : 'n'}">${t('db.n.times', { n: ftot })}</span></div>
      ${s.failures.length ? `<div class="lb">${s.failures.map((f) => `<div class="r"><span>${I18N.has(`db.fail.${f.type}`) ? t(`db.fail.${f.type}`) : esc(f.type)}</span><span class="c">${f.count}</span><div class="track"><i style="width:${(f.count / fmax) * 100}%;background:${FAIL_COLOR[f.type] ? cv(FAIL_COLOR[f.type]) : BAD}"></i></div></div>`).join('')}</div>` : `<p class="note">${t('db.c.empty')}</p>`}
    </div>
  </div>

  <div class="dgrid g-3">
    <div class="card"><div class="card-h"><div><h3>${t('db.c.phases')}</h3><div class="sub">${t('db.c.phases.sub')}</div></div></div>
      ${s.phases.some((x) => x.n) ? s.phases.map((x) => `<div class="pr"><span>${t(`db.phase.${x.phase}`)}</span><div class="bar" title="n=${x.n}"><i class="p90" style="width:${((x.p90_ms || 0) / pMaxMs) * 100}%"></i><i class="p50" style="width:${((x.p50_ms || 0) / pMaxMs) * 100}%"></i></div><span class="v">${x.n ? `<b>${dshort(x.p50_ms)}</b> / ${dshort(x.p90_ms)}` : na}</span></div>`).join('')
        + `<div class="axis"><span></span><div>${[0, 0.25, 0.5, 0.75, 1].map((f) => `<span>${f ? dshort(pMaxMs * f) : '0'}</span>`).join('')}</div><span></span></div>` : `<p class="note">${t('db.c.empty')}</p>`}</div>
    <div class="card"><div class="card-h"><div><h3>${t('db.c.denied')}</h3><div class="sub">${t('db.c.denied.sub')}</div></div><span class="pill ${ctot ? 'r' : 'n'}">${t('db.n.times', { n: ctot })}</span></div>
      ${cats.length ? `<div class="lb">${cats.map((c) => `<div class="r" title="${esc(c.example)}"><span>${t(`db.dc.${c.cat}`)}${c.tools.map((x) => `<span class="tag">${esc(x)}</span>`).join('')}</span><span class="c">${c.count}</span><div class="track"><i style="width:${(c.count / cmax) * 100}%;background:${BAD};opacity:${0.45 + (0.55 * c.count) / cmax}"></i></div><div class="ex">${esc(c.example.replace(/^工厂授权边界：/, ''))}</div></div>`).join('')}</div>` : `<p class="note">${t('db.c.empty')}</p>`}</div>
    <div class="card"><div class="card-h"><div><h3>${t('db.c.insights')}</h3><div class="sub">${t('db.c.insights.sub')}</div></div></div>
      ${s.insights?.length ? `<div class="ins">${s.insights.map((i) => `<div><span class="pill ${LV[i.level]}">${t(`db.lv.${i.level}`)}</span><span>${insightText(i)}</span></div>`).join('')}</div>` : `<p class="note">${t('db.c.empty')}</p>`}</div>
  </div>

  <div class="card scroll-x" style="padding:6px 8px 4px"><div class="card-h" style="padding:10px 10px 0"><div><h3>${t('db.orders')}</h3><div class="sub">${t('db.orders.sub')}</div></div></div>
    <table class="tb"><thead><tr><th>${t('db.th.id')}</th><th>${t('db.th.title')}</th><th>${t('db.th.status')}</th><th>${t('db.th.cost')}</th><th>${t('db.th.delivery')}</th><th>${t('db.th.attempts')}</th><th>${t('db.th.at')}</th></tr></thead><tbody>
    ${s.orders.map((o) => `<tr data-order="${esc(o.id)}"><td class="id"><a href="#/order/${esc(o.id)}/trace">${esc(o.id)}</a></td><td class="ttl" title="${esc(o.title)}">${esc(o.title)}</td>
      <td><span class="st"><span class="dot ${esc(o.status)}"></span>${STATUS[o.status] || esc(o.status)}</span></td>
      <td><div class="costbar ${o.cost_usd > o.budget_usd ? 'over' : ''}" title="${esc(t('db.budget.tip', { b: usd(o.budget_usd) }))}"><div class="track"><i style="width:${Math.min(100, (o.cost_usd / o.budget_usd) * 100)}%"></i></div><span>${usd(o.cost_usd)}</span></div></td>
      <td class="mut">${o.delivery_ms == null ? '—' : dshort(o.delivery_ms)}</td>
      <td><span class="atts" title="${o.attempts}">${Array.from({ length: Math.max(o.attempts, 1) }, (_, i) => `<i class="${!o.attempts ? '' : i < o.attempts - 1 ? 'f' : o.completed ? 'ok' : 'f'}"></i>`).join('')}</span></td>
      <td class="mut">${esc(fmt(o.at))}</td></tr>`).join('')}
    </tbody></table></div>
  </div>`;
}

/** 每单花费图：按真实像素宽度绘制（字号不随缩放变化），十字线 + 提示框 */
function costChart(el, s) {
  const os = s.orders.filter((o) => o.completed).slice().reverse();
  if (!os.length) { el.innerHTML = `<p class="note">${t('db.c.empty')}</p>`; return; }
  const W = Math.max(280, el.clientWidth), H = 280, L = 46, R = 16, T = 14, B = 40, pw = W - L - R, ph = H - T - B;
  const budget = s.budget_usd;
  const ymax = niceMax(Math.max(...os.map((o) => o.cost_usd), budget) * 1.08);
  const NT = Math.round(ymax / 10 ** Math.floor(Math.log10(ymax))) === 2 ? 4 : 5;
  const x = (i) => L + (os.length === 1 ? pw / 2 : (i / (os.length - 1)) * pw);
  const y = (v) => T + ph - (v / ymax) * ph;
  const every = Math.max(1, Math.ceil(os.length / Math.max(2, Math.floor(pw / 64))));
  const grid = 'style="stroke:var(--grid)"';
  let g = '';
  for (let k = 0; k <= NT; k++) {
    const v = (ymax / NT) * k, yy = y(v).toFixed(1);
    g += `<line x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}" ${grid} ${k ? 'stroke-dasharray="3 4"' : ''}/><text x="${L - 8}" y="${+yy + 4}" text-anchor="end">$${+v.toFixed(2)}</text>`;
  }
  os.forEach((o, i) => {
    const show = i % every === 0 || i === os.length - 1;
    const nd = !i || os[i - 1].at.slice(0, 10) !== o.at.slice(0, 10);
    if (show) g += `<line x1="${x(i)}" x2="${x(i)}" y1="${T}" y2="${T + ph}" ${grid} stroke-dasharray="3 4"/>`;
    if (show) g += `<text x="${x(i)}" y="${H - 22}" text-anchor="middle">${esc(new Date(o.at).toLocaleTimeString(t('meta.locale'), { hour: '2-digit', minute: '2-digit' }))}</text>`;
    if (show && nd) g += `<text x="${x(i)}" y="${H - 6}" text-anchor="middle" style="fill:var(--sky)">${esc(new Date(o.at).toLocaleDateString(t('meta.locale'), { month: '2-digit', day: '2-digit' }))}</text>`;
  });
  const by = y(budget);
  g += `<rect x="${L}" y="${T}" width="${pw}" height="${Math.max(0, by - T)}" fill="url(#cc-dz)"/>`;
  os.forEach((o, i) => { if (o.attempts > 1) g += `<line x1="${x(i)}" x2="${x(i)}" y1="${T}" y2="${T + ph}" style="stroke:var(--c-violet)" stroke-width="1.2" stroke-dasharray="4 3" opacity=".8"/>`; });
  g += `<line x1="${L}" x2="${W - R}" y1="${by}" y2="${by}" style="stroke:var(--red)" stroke-width="1.4" stroke-dasharray="6 4"/><text x="${W - R - 4}" y="${by - 6}" text-anchor="end" style="fill:var(--red)">${esc(t('db.lg.budget', { b: usd(budget) }))}</text>`;
  const pts = os.map((o, i) => [x(i), y(o.cost_usd)]);
  const d = pts.map((q, i) => (i ? 'L' : 'M') + q[0].toFixed(1) + ',' + q[1].toFixed(1)).join('');
  g += `<path d="${d}L${x(os.length - 1)},${T + ph}L${x(0)},${T + ph}Z" fill="url(#cc-ag)"/><path d="${d}" fill="none" style="stroke:var(--c-lime);filter:drop-shadow(0 0 calc(6px * var(--glow-on)) color-mix(in srgb, var(--c-lime) 45%, transparent))" stroke-width="2"/>`;
  os.forEach((o, i) => {
    const bad = o.cost_usd > o.budget_usd;
    g += `<circle cx="${pts[i][0].toFixed(1)}" cy="${pts[i][1].toFixed(1)}" r="${bad ? 4.5 : 3.2}" style="fill:${bad ? 'var(--red)' : 'var(--panel)'};stroke:${bad ? 'var(--red)' : 'var(--c-lime)'}" stroke-width="1.6"/>`;
  });
  g += `<line class="xh" y1="${T}" y2="${T + ph}" style="stroke:var(--sky)" stroke-width="1" opacity="0"/>`;
  el.innerHTML = `<svg class="chart" width="${W}" height="${H}" role="img" aria-label="${esc(t('db.c.cost'))}"><defs>
    <linearGradient id="cc-ag" x1="0" x2="0" y1="0" y2="1"><stop offset="0" style="stop-color:var(--c-lime);stop-opacity:.28"/><stop offset="1" style="stop-color:var(--c-lime);stop-opacity:0"/></linearGradient>
    <linearGradient id="cc-dz" x1="0" x2="0" y1="0" y2="1"><stop offset="0" style="stop-color:var(--red);stop-opacity:.10"/><stop offset="1" style="stop-color:var(--red);stop-opacity:.02"/></linearGradient></defs>${g}</svg>`;
  const svg = el.querySelector('svg'), tip = $('#tip'), xh = el.querySelector('.xh');
  svg.addEventListener('mousemove', (e) => {
    const r = svg.getBoundingClientRect();
    let i = os.length === 1 ? 0 : Math.round((e.clientX - r.left - L) / (pw / (os.length - 1)));
    i = Math.max(0, Math.min(os.length - 1, i));
    const o = os[i];
    xh.setAttribute('x1', x(i)); xh.setAttribute('x2', x(i)); xh.setAttribute('opacity', 0.6);
    tip.style.display = 'block';
    tip.style.left = Math.min(e.clientX + 14, innerWidth - 310) + 'px';
    tip.style.top = e.clientY + 14 + 'px';
    tip.innerHTML = `<div class="mono" style="color:var(--sky)">${esc(o.id)}</div><div style="margin:2px 0 6px">${esc(o.title)}</div>
      <div><span class="k">${t('db.th.cost')}</span> <b style="color:${o.cost_usd > o.budget_usd ? 'var(--red)' : 'var(--c-lime)'}">${usd(o.cost_usd)}</b> &nbsp; <span class="k">${t('db.th.attempts')}</span> <b>${o.attempts}</b> &nbsp; <span class="k">${t('db.th.delivery')}</span> <b>${dshort(o.delivery_ms)}</b></div>`;
  });
  svg.addEventListener('mouseleave', () => { tip.style.display = 'none'; xh.setAttribute('opacity', 0); });
  svg.addEventListener('click', () => { const i = +xh.getAttribute('x1'); const k = pts.findIndex((q) => Math.abs(q[0] - i) < 0.5); if (k >= 0) location.hash = `#/order/${os[k].id}/trace`; });
}

function drawCharts() {
  const el = $('#cost-chart');
  if (el && state.dash && !state.dash.empty) costChart(el, state.dash);
}
let resizeTimer;
window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(drawCharts, 120); });

// ---------- 路由 ----------
async function route() {
  const h = location.hash || '#/';
  const navKey = h.startsWith('#/lessons') ? 'lessons' : h.startsWith('#/whitelist') ? 'whitelist' : h.startsWith('#/order') || h.startsWith('#/new') ? '' : 'home';
  document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('on', a.dataset.nav === navKey));
  state.dash = h.startsWith('#/order') || h === '#/new' ? null : state.dash;
  const m = h.match(/^#\/order\/([\w-]+)(?:\/(trace))?/);
  try {
    if (m) {
      if (state.detail?.order?.id !== m[1]) state.tab = 'contract';
      if (m[2]) state.tab = m[2];
      await loadDetail(m[1]);
      if (state.detail.order.status === 'WAITING_USER' && state.detail.order.waiting?.type === 'final_accept' && state.tab === 'contract') { state.tab = 'reports'; renderDetail(); }
    } else {
      state.detail = null; renderList();
      if (h === '#/new') await renderNew();
      else if (h === '#/lessons') await renderLessons();
      else if (h === '#/whitelist') await renderWhitelist();
      else await renderHome(); // #/、#/dashboard 及其它：首页 = 需要你处理 + Dashboard
    }
  } catch (err) { toast(err.message, true); }
}
window.addEventListener('hashchange', route);

// ---------- 语言切换 ----------
const editBtn = () => `<button class="btn primary" data-act="edit">${t('ap.btn.submitedit')}</button>`;

// 静态外壳（顶栏等）：按 data-i18n 取词，并标出当前语言按钮
function applyStatic() {
  document.documentElement.lang = t('meta.htmllang');
  document.title = t('app.name');
  document.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });
  document.querySelectorAll('[data-i18n-title]').forEach((el) => { el.title = t(el.dataset.i18nTitle); el.setAttribute('aria-label', el.title); });
  document.querySelectorAll('[data-lang]').forEach((b) => b.classList.toggle('on', b.dataset.lang === I18N.lang()));
}

async function switchLang(l) {
  if (l === I18N.lang()) return;
  // 重绘会重建表单：先记下未提交的输入，重绘后还原
  const form = $('#new-form');
  const formDraft = form ? Object.fromEntries([...form.elements].filter((x) => x.name).map((x) => [x.name, x.type === 'checkbox' ? x.checked : x.value])) : null;
  const ta = $('#a-text');
  const optEl = document.querySelector('input[name="a-opt"]:checked');
  const apDraft = ta ? { text: ta.value, edit: ta.classList.contains('code'), opt: optEl?.value } : null;
  const wlDraft = $('#wl-body') ? collectWhitelist() : null;

  I18N.setLang(l);
  applyStatic();
  renderCounts(); renderList();
  if (state.detail) {
    renderDetail();
    const ta2 = $('#a-text');
    if (apDraft && ta2) {
      if (apDraft.text) ta2.value = apDraft.text;
      if (apDraft.edit) { ta2.classList.add('code'); const b = $('[data-act="edit-open"]'); if (b) b.outerHTML = editBtn(); }
      if (apDraft.opt != null) { const r = [...document.querySelectorAll('input[name="a-opt"]')].find((x) => x.value === apDraft.opt); if (r) r.checked = true; }
    }
  } else if (formDraft) {
    await renderNew(formDraft.repo);
    for (const x of $('#new-form').elements) if (x.name && x.name in formDraft) { if (x.type === 'checkbox') x.checked = formDraft[x.name]; else x.value = formDraft[x.name]; }
  } else if (wlDraft) {
    await renderWhitelist(wlDraft);
  } else {
    await route();
  }
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-lang]');
  if (b) switchLang(b.dataset.lang);
});

// ---------- 实时更新 ----------
let refreshTimer;
function scheduleRefresh(id) {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(async () => {
    await refreshList();
    const cur = state.detail?.order?.id;
    const editing = document.activeElement && ['TEXTAREA', 'INPUT'].includes(document.activeElement.tagName) && document.activeElement.value;
    if (cur && (id === cur || id === '*') && !editing) await loadDetail(cur);
    if (!cur) renderInbox();
  }, 400);
}

function connectSse() {
  const es = new EventSource('/api/events');
  es.addEventListener('change', (e) => scheduleRefresh(JSON.parse(e.data).id));
  es.addEventListener('notify', (e) => {
    const d = JSON.parse(e.data);
    toast(`${d.id ? d.id + '：' : ''}${d.msg}`);
    if (window.Notification && Notification.permission === 'granted') new Notification(t('app.name'), { body: d.msg });
  });
}

async function boot() {
  try {
    state.status = await api('/api/status');
  } catch (err) { toast(t('toast.connfail', { e: err.message }), true); return; }
  $('#app').hidden = false;
  if (window.Notification && Notification.permission === 'default' && window.isSecureContext) Notification.requestPermission();
  await refreshList();
  connectSse();
  route();
  setInterval(() => { renderList(); if (!state.detail) renderInbox(); }, 30_000);
}
applyStatic();
applySide();
boot();
