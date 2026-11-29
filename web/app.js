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

const state = { orders: [], status: null, detail: null, tab: 'contract', route: '', trace: null, dashRange: '7d' };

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

// ---------- 列表与计数 ----------
function renderCounts() {
  const c = (f) => state.orders.filter(f).length;
  const waiting = c((o) => o.status === 'WAITING_USER');
  $('#counts').innerHTML = [
    `<span class="count ${waiting ? 'hot' : ''}">${t('count.waiting')} <b>${waiting}</b></span>`,
    `<span class="count">${t('count.busy')} <b>${c((o) => BUSY.has(o.status))}</b></span>`,
    `<span class="count">${t('count.handover')} <b>${c((o) => o.status === 'HANDOVER')}</b></span>`,
    `<span class="count">${t('count.done')} <b>${c((o) => o.status === 'DONE')}</b></span>`,
    `<span class="count">${t('count.cost')} <b>$${state.orders.reduce((a, o) => a + (o.cost_usd || 0), 0).toFixed(2)}</b></span>`,
  ].join('');
  document.title = waiting ? `(${waiting}) ${t('app.name')}` : t('app.name');
}

function renderList() {
  const groups = [
    [t('group.draft'), (o) => o.status === 'DRAFT'],
    [t('group.waiting'), (o) => o.status === 'WAITING_USER'],
    [t('group.handover'), (o) => o.status === 'HANDOVER'],
    [t('group.busy'), (o) => BUSY.has(o.status)],
    [t('group.done'), (o) => o.status === 'DONE'],
    [t('group.cancelled'), (o) => o.status === 'CANCELLED'],
  ];
  const sorted = [...state.orders].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  const cur = state.detail?.order?.id;
  let html = '';
  for (const [name, f] of groups) {
    const items = sorted.filter(f);
    if (!items.length) continue;
    html += `<div class="group"><h3>${name}（${items.length}）</h3>`;
    for (const o of items) {
      const live = o.manager_running || o.status === 'WORKING';
      html += `<a class="card ${o.id === cur ? 'active' : ''}" href="#/order/${o.id}">
        <div class="row"><span class="t">${esc(o.title)}</span><span class="badge ${o.status} ${live ? 'pulse' : ''}">${o.status === 'WAITING_USER' && o.waiting ? WAIT[o.waiting] : STATUS[o.status]}</span></div>
        <div class="meta"><span>${o.id}</span>${o.kind ? `<span>${KIND[o.kind]}${o.phase === 'probe' ? t('meta.probe') : ''}</span>` : ''}${o.task_type ? `<span>${TTYPE[o.task_type]}</span>` : ''}${o.important ? `<span>${t('meta.important')}</span>` : ''}${o.heartbeat_at ? `<span>${t('meta.heartbeat', { ago: ago(o.heartbeat_at) })}</span>` : `<span>${ago(o.updated_at)}</span>`}</div>
      </a>`;
    }
    html += '</div>';
  }
  $('#list').innerHTML = html || `<div class="empty">${t('list.empty')}</div>`;
}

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
  let html = `<div class="doc"><div class="doch"><span>${t('rc.title')}</span></div>${md(f.reconcile)}</div>`;
  if (d.lessons.length) html += `<h3>${t('rc.lessons')}</h3>` + d.lessons.map(lessonCard).join('');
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

function traceStep(s) {
  const role = t(`tr.role.${s.role}`);
  const phase = s.role === 'manager' ? (s.phase === 'unknown' ? t('tr.phase.unknown') : (I18N.has(`db.phase.${s.phase}`) ? t(`db.phase.${s.phase}`) : s.phase)) : '';
  const tk = s.tokens;
  const stat = (k, v) => `<span class="tr-stat"><span class="muted">${k}</span> <b>${v}</b></span>`;
  const calls = s.tool_calls.length
    ? `<ul class="tr-calls">${s.tool_calls.map((c) => `<li class="${c.ok === false ? 'bad' : c.ok === true ? 'ok' : 'unk'}"><span class="tr-verdict">${c.ok === false ? t('tr.call.denied') : c.ok === true ? t('tr.call.ok') : t('tr.call.unknown')}</span><code class="tr-tool">${esc(c.tool)}</code><span class="tr-arg">${esc(c.summary)}</span>${c.ok === false && c.reason ? `<div class="tr-reason">${esc(c.reason)}</div>` : ''}</li>`).join('')}</ul>`
    : `<p class="muted">${t('tr.nocalls')}</p>`;
  return `<details class="tr-step ${s.role}">
    <summary><span class="tr-role">${role}${phase ? ` · ${esc(phase)}` : ''}${s.role !== 'manager' ? ` ${esc(s.label.split(':')[1] || '')}` : ''}</span>
      ${stat(t('tr.start'), s.started_at ? fmt(s.started_at) : '—')}${stat(t('tr.dur'), durFmt(s.duration_ms))}${stat(t('tr.turns'), nfmt(s.num_turns))}
      ${stat(t('tr.tok.in'), nfmt(tk?.input))}${stat(t('tr.tok.cache_read'), nfmt(tk?.cache_read))}${stat(t('tr.tok.cache_creation'), nfmt(tk?.cache_creation))}${stat(t('tr.tok.out'), nfmt(tk?.output))}
      ${stat(t('tr.cost'), usd(s.cost_usd, 4))}${stat(t('tr.tools'), s.tool_count)}${stat(t('tr.denied'), `<span class="${s.denied_count ? 'tr-bad' : ''}">${s.denied_count}</span>`)}</summary>
    ${s.has_result ? '' : `<p class="muted">${t('tr.noresult')}</p>`}${calls}</details>`;
}

function tabTrace(d) {
  const id = d.order.id, key = `${id}@${d.order.updated_at}`;
  if (state.trace?.key === key) {
    const steps = state.trace.data.steps;
    return `<p class="muted">${t('tr.intro')}</p>` + (steps.length ? steps.map(traceStep).join('') : `<p class="empty">${t('tr.empty')}</p>`);
  }
  if (state.trace?.loading !== key) {
    state.trace = { loading: key };
    api(`/api/orders/${encodeURIComponent(id)}/trace`).then((data) => {
      state.trace = { key, data };
      if (state.tab === 'trace' && state.detail?.order?.id === id) renderDetail();
    }).catch((err) => { state.trace = null; toast(err.message, true); });
  }
  return `<p class="muted">${t('db.loading')}</p>`;
}

function renderDetail() {
  const d = state.detail; if (!d) return;
  const o = d.order;
  if (pick.apFor !== o.id) { pick.ap = []; pick.apFor = o.id; } // 换订单：丢掉上一单没发出去的图
  const live = o.manager.running ? t('dt.thinking') : o.status === 'WORKING' ? t('dt.working', { ago: ago(o.runs.at(-1)?.heartbeat_at) }) : '';
  const tabs = { contract: t('tab.contract'), timeline: t('tab.timeline'), reports: t('tab.reports'), reconcile: t('tab.reconcile'), trace: t('tab.trace') };
  const pane = { contract: tabContract, timeline: tabTimeline, reports: tabReports, reconcile: tabReconcile, trace: tabTrace }[state.tab](d);
  $('#main').innerHTML = `
    <div class="dh"><div><h1>${esc(o.title)}</h1>
      <div class="meta"><span>${o.id}</span><span class="badge ${o.status} ${live ? 'pulse' : ''}">${STATUS[o.status]}</span>${o.contract.kind ? `<span>${KIND[o.contract.kind]}${o.contract.phase === 'probe' ? t('dt.phase') : ''}</span>` : ''}${o.contract.task_type ? `<span>${TTYPE[o.contract.task_type]}</span>` : ''}${o.important ? `<span>${t('meta.important')}</span>` : ''}${o.discuss_first ? `<span>${t('meta.discuss')}</span>` : ''}<span>${t('dt.attempts', { a: o.attempts, m: state.status?.maxAttempts ?? 3 })}</span><span>${t('dt.cost', { c: o.cost_usd.toFixed(2), b: (o.budget_usd ?? state.status?.maxOrderUsd ?? 5).toFixed(2) })}</span>${live ? `<span>${live}</span>` : ''}</div></div>
      <div>${o.status === 'DRAFT' ? `<button class="btn small primary" data-act="submit">${t('dt.submit')}</button> ` : ''}${o.status !== 'DRAFT' && o.status !== 'HANDOVER' && o.status !== 'DONE' && o.status !== 'CANCELLED' && o.status !== 'WAITING_USER' && d.handover_cmd && !o.manager.running && o.status !== 'WORKING' ? `<button class="btn small" data-act="handover">${t('ap.handover')}</button>` : ''}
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
  $('#main').innerHTML = `<div class="panel" style="max-width:980px">
    <div class="dh"><div><h1>${t('ls.title')}</h1><p class="muted">${t('ls.intro')}</p></div>
    <button class="btn" id="distill" ${distilling ? 'disabled' : ''}>${distilling ? t('ls.distilling') : t('ls.distill')}</button></div>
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

// ---------- Dashboard：KPI + 五张手写 SVG 图 + 订单列表 ----------
const SVG_W = 640;
const cut = (s, n) => (String(s).length > n ? String(s).slice(0, n - 1) + '…' : String(s));

/** 横向条形图：rows = [{ label, value, text, cls }]；无数据时给空状态 */
function hbars(rows, labelW = 150) {
  if (!rows.length) return `<p class="muted">${t('db.c.empty')}</p>`;
  const rowH = 24, max = Math.max(...rows.map((r) => r.value), 1e-9), barW = SVG_W - labelW - 90;
  const bars = rows.map((r, i) => {
    const y = i * rowH + 4, w = Math.max(r.value > 0 ? 2 : 0, (r.value / max) * barW);
    return `<g><title>${esc(r.label)}: ${esc(r.text)}</title><text class="ch-label" x="0" y="${y + 12}">${esc(cut(r.label, Math.floor(labelW / 7)))}</text><rect class="ch-bar ${r.cls || ''}" x="${labelW}" y="${y}" width="${w.toFixed(1)}" height="14" rx="3"/><text class="ch-val" x="${(labelW + w + 6).toFixed(1)}" y="${y + 12}">${esc(r.text)}</text></g>`;
  }).join('');
  return `<svg class="ch" viewBox="0 0 ${SVG_W} ${rows.length * rowH + 4}" role="img">${bars}</svg>`;
}

/** 每日花费（柱，左轴）+ 完成单数（折线，右轴） */
function dailyChart(daily) {
  if (!daily.some((d) => d.cost_usd > 0 || d.completed > 0)) return `<p class="muted">${t('db.c.empty')}</p>`;
  const H = 200, L = 44, R = 36, T = 12, B = 26, pw = SVG_W - L - R, ph = H - T - B;
  const maxC = Math.max(...daily.map((d) => d.cost_usd), 1e-9), maxN = Math.max(...daily.map((d) => d.completed), 1);
  const step = pw / daily.length, bw = Math.max(3, step * 0.6);
  const x = (i) => L + step * i + step / 2;
  const bars = daily.map((d, i) => { const h = (d.cost_usd / maxC) * ph; return `<rect class="ch-bar" x="${(x(i) - bw / 2).toFixed(1)}" y="${(T + ph - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="2"><title>${esc(d.date)} ${usd(d.cost_usd)}</title></rect>`; }).join('');
  const pts = daily.map((d, i) => `${x(i).toFixed(1)},${(T + ph - (d.completed / maxN) * ph).toFixed(1)}`);
  const dots = daily.map((d, i) => `<circle class="ch-dot" cx="${x(i).toFixed(1)}" cy="${(T + ph - (d.completed / maxN) * ph).toFixed(1)}" r="3"><title>${esc(d.date)} ${d.completed}</title></circle>`).join('');
  const every = Math.ceil(daily.length / 8);
  const xl = daily.map((d, i) => (i % every === 0 ? `<text class="ch-label" x="${x(i).toFixed(1)}" y="${H - 8}" text-anchor="middle">${esc(d.date.slice(5))}</text>` : '')).join('');
  return `<svg class="ch" viewBox="0 0 ${SVG_W} ${H}" role="img"><line class="ch-axis" x1="${L}" y1="${T + ph}" x2="${SVG_W - R}" y2="${T + ph}"/>
    <text class="ch-label" x="${L - 6}" y="${T + 8}" text-anchor="end">${esc(usd(maxC))}</text><text class="ch-label" x="${SVG_W - R + 6}" y="${T + 8}">${maxN}</text>
    ${bars}<polyline class="ch-line" points="${pts.join(' ')}"/>${dots}${xl}</svg>
    <div class="ch-legend"><span><i class="sw bar"></i>${t('db.c.daily.cost')}</span><span><i class="sw line"></i>${t('db.c.daily.done')}</span></div>`;
}

function phaseChart(phases) {
  if (!phases.some((p) => p.n)) return `<p class="muted">${t('db.c.empty')}</p>`;
  const rows = [];
  for (const p of phases) {
    const name = t(`db.phase.${p.phase}`);
    rows.push({ label: `${name} ${t('db.p50')}`, value: p.p50_ms ?? 0, text: p.p50_ms == null ? t('db.nodata') : durFmt(p.p50_ms), cls: 'p50' });
    rows.push({ label: `${name} ${t('db.p90')}`, value: p.p90_ms ?? 0, text: p.p90_ms == null ? t('db.nodata') : durFmt(p.p90_ms), cls: 'p90' });
  }
  return hbars(rows, 140);
}

function dashHtml(s) {
  const k = s.kpi;
  const card = (label, value, sub = '') => `<div class="kpi"><div class="kpi-v">${value}</div><div class="kpi-l">${label}</div>${sub ? `<div class="kpi-s muted">${sub}</div>` : ''}</div>`;
  const na = t('db.nodata');
  const roles = [
    { label: t('db.role.manager'), value: s.by_role.manager, text: usd(s.by_role.manager), cls: '' },
    { label: t('db.role.worker'), value: s.by_role.worker, text: usd(s.by_role.worker), cls: 'p50' },
    ...(s.by_role.cold == null ? [] : [{ label: t('db.role.cold'), value: s.by_role.cold, text: usd(s.by_role.cold), cls: 'p90' }]),
  ];
  const fails = s.failures.map((f) => ({ label: I18N.has(`db.fail.${f.type}`) ? t(`db.fail.${f.type}`) : f.type, value: f.count, text: String(f.count), cls: 'bad' }));
  const denied = s.denied_tools.map((d) => ({ label: `${d.tool} · ${d.reason.replace(/^工厂授权边界：/, '')}`, value: d.count, text: String(d.count), cls: 'bad' }));
  const box = (title, body) => `<section class="db-box"><h3>${title}</h3>${body}</section>`;
  const rows = s.orders.map((o) => `<tr class="db-row" data-order="${esc(o.id)}"><td><a href="#/order/${esc(o.id)}/trace">${esc(o.id)}</a></td><td>${esc(o.title)}</td><td><span class="badge ${esc(o.status)}">${STATUS[o.status] || esc(o.status)}</span></td><td>${usd(o.cost_usd)}</td><td>${fmt(o.at)}</td><td>${o.attempts}</td></tr>`).join('');
  return `<div class="db-kpis">
      ${card(t('db.kpi.completed'), k.completed)}${card(t('db.kpi.total_cost'), usd(k.total_cost_usd))}${card(t('db.kpi.avg_cost'), k.avg_cost_usd == null ? na : usd(k.avg_cost_usd))}
      ${card(t('db.kpi.avg_delivery'), k.avg_delivery_ms == null ? na : durFmt(k.avg_delivery_ms))}
      ${card(t('db.kpi.first_pass'), k.first_pass_rate == null ? na : `${Math.round(k.first_pass_rate * 100)}%`, k.first_pass.total ? t('db.kpi.first_pass.sub', { p: k.first_pass.passed, n: k.first_pass.total }) : '')}
      ${card(t('db.kpi.waiting'), durFmt(k.waiting_ms))}</div>
    <div class="db-grid">
      ${box(t('db.c.daily'), dailyChart(s.daily))}
      ${box(t('db.c.roles'), hbars(roles, 90) + (s.by_role.cold == null ? `<p class="muted">${t('db.role.cold.na')}</p>` : ''))}
      ${box(t('db.c.phases'), phaseChart(s.phases))}
      ${box(t('db.c.failures'), hbars(fails, 130))}
      ${box(t('db.c.denied'), hbars(denied, 300))}</div>
    <section class="db-box"><h3>${t('db.orders')}</h3>
      <table class="db-table"><thead><tr><th>${t('db.th.id')}</th><th>${t('db.th.title')}</th><th>${t('db.th.status')}</th><th>${t('db.th.cost')}</th><th>${t('db.th.at')}</th><th>${t('db.th.attempts')}</th></tr></thead><tbody>${rows}</tbody></table></section>`;
}

async function renderDashboard() {
  const ranges = ['24h', '7d', '30d'];
  $('#main').innerHTML = `<div class="panel db"><div class="dh"><div><h1>${t('db.title')}</h1><p class="muted">${t('db.intro')}</p></div>
    <div class="db-range">${ranges.map((r) => `<button class="btn small ${state.dashRange === r ? 'primary' : ''}" data-range="${r}">${t(`db.range.${r}`)}</button>`).join('')}</div></div>
    <div id="db-body"><p class="muted">${t('db.loading')}</p></div></div>`;
  const s = await api(`/api/dashboard?range=${state.dashRange}`);
  const body = $('#db-body');
  if (!body) return; // 加载期间已切走
  body.innerHTML = s.empty ? `<p class="empty">${t('db.empty')}</p>` : dashHtml(s);
}

$('#main').addEventListener('click', (e) => {
  const b = e.target.closest('[data-range]');
  if (b) { state.dashRange = b.dataset.range; renderDashboard().catch((err) => toast(err.message, true)); return; }
  const row = e.target.closest('.db-row');
  if (row && !e.target.closest('a')) location.hash = `#/order/${row.dataset.order}/trace`;
});

// ---------- 路由 ----------
async function route() {
  const h = location.hash || '#/';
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
      else if (h === '#/dashboard') await renderDashboard();
      else if (h === '#/lessons') await renderLessons();
      else if (h === '#/whitelist') await renderWhitelist();
      else {
        const w = state.orders.find((o) => o.status === 'WAITING_USER');
        if (w) { location.hash = `#/order/${w.id}`; return; }
        $('#main').innerHTML = `<div class="panel"><h1>${t('rt.idle.title')}</h1><p class="muted">${t('rt.idle.body')}</p><p><a class="btn primary" href="#/new">${t('nav.new')}</a></p></div>`;
      }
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
  document.querySelectorAll('[data-lang]').forEach((b) => b.classList.toggle('primary', b.dataset.lang === I18N.lang()));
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
  setInterval(() => { renderList(); }, 30_000);
}
applyStatic();
boot();
