import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join } from 'node:path';
import { IMAGE_BODY_LIMIT, parseImages, readAttachment } from './attachments.ts';
import { contractGate } from './checks.ts';
import { loadConfig, ROOT } from './config.ts';
import { handleDashboard, handleTrace } from './dashboard.ts';
import { branchDiff, repoProblem } from './git.ts';
import { addSseClient, broadcast } from './notify.ts';
import { getPreview, PreviewError, previewSettings, startPreview, stopPreview } from './preview.ts';
import { PROFILE_DESC, previewConfig, repoConfig } from './policy.ts';
import { distill, isDistilling, lessonAction, runtimeInfo, userAction } from './scheduler.ts';
import { now, orderDir, store } from './store.ts';
import type { Order, Whitelist } from './types.ts';

const WEB = join(ROOT, 'web');
const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

function send(res: ServerResponse, code: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

/** limit 默认 2MB；只有可能带图片的接口才传 IMAGE_BODY_LIMIT */
export async function readBody(req: IncomingMessage, limit = 2_000_000): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new Error('请求过大');
    chunks.push(c as Buffer);
  }
  const s = Buffer.concat(chunks).toString('utf8');
  return s ? JSON.parse(s) : {};
}

function readText(p: string | undefined): string | null {
  if (!p || !existsSync(p)) return null;
  if (statSync(p).size > 1_000_000) return readFileSync(p, 'utf8').slice(0, 1_000_000) + '\n…（截断）';
  return readFileSync(p, 'utf8');
}

function summary(o: Order) {
  return {
    id: o.id,
    title: o.title,
    status: o.status,
    kind: o.contract.kind,
    task_type: o.contract.task_type,
    phase: o.contract.phase,
    important: o.important,
    discuss_first: !!o.discuss_first,
    waiting: o.waiting?.type,
    waiting_since: o.waiting?.since,
    waiting_question: o.waiting?.question ? o.waiting.question.slice(0, 140) : undefined,
    task: o.task?.kind,
    manager_running: o.manager.running,
    attempts: o.attempts,
    updated_at: o.updated_at,
    created_at: o.created_at,
    cost_usd: o.cost_usd,
    heartbeat_at: o.status === 'WORKING' ? o.runs.at(-1)?.heartbeat_at : undefined,
  };
}

const shq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** 从请求 Host 头取主机名（只接受域名/IPv4/带方括号的 IPv6），其余一律回落到 127.0.0.1，防注入 */
export function hostnameOf(hostHeader: string | undefined): string {
  const h = (hostHeader ?? '').trim();
  const m = h.match(/^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9][A-Za-z0-9.-]*)(?::\d{1,5})?$/);
  return m ? m[1] : '127.0.0.1';
}

/** 本机验证命令：C 是独立目录、独立分支，不用切换签字人当前的分支 */
function verifyCmd(o: Order): string | null {
  if (!o.git) return null;
  let checks: string[] = [];
  try {
    checks = repoConfig(o.repo).checks ?? [];
  } catch {}
  const verify = checks.length ? checks.join(' && ') : 'npm test';
  return `cd ${shq(o.git.worktree)} && test "$(git branch --show-current)" = ${shq(o.git.branch)} && ${verify}`;
}

function previewState(o: Order, hostname: string) {
  const { preview, error } = o.git ? previewConfig(o.repo) : { preview: undefined, error: undefined };
  const running = getPreview(o.id);
  const finalAccept = o.status === 'WAITING_USER' && o.waiting?.type === 'final_accept';
  return {
    declared: !!preview,
    /** preview 声明非法时的原因（只影响预览） */
    config_error: error ?? null,
    can_start: finalAccept && !!preview && !!o.git,
    running: !!running,
    url: running ? `http://${hostname}:${running.port}${running.readyPath === '/' ? '/' : running.readyPath}` : null,
    port: running?.port ?? null,
    idle_minutes: Math.round(previewSettings.idleMs / 60_000),
  };
}

export function detail(o: Order, hostname = '127.0.0.1') {
  const draftText = readText(o.contract.draft_file);
  return {
    preview: previewState(o, hostname),
    verify_cmd: verifyCmd(o),
    order: o,
    files: {
      contract_draft: draftText,
      contract_gate: draftText && o.contract.kind ? contractGate(draftText, o.contract.kind) : null,
      contracts: o.contract.versions.map((v) => ({ ...v, text: readText(v.file) })),
      instructions: o.instructions.map((i) => ({ ...i, text: readText(i.file) })),
      reports: o.runs.map((r) => ({ n: r.n, outcome: r.outcome, file: r.report_file, text: readText(r.report_file) })),
      evidence: o.verify?.evidence_file ? readText(o.verify.evidence_file) : null,
      cold_evidence: o.verify?.cold ? readText(o.verify.cold.file) : null,
      reconcile: readText(o.reconcile_file),
    },
    lessons: store.lessons().filter((l) => o.lesson_ids.includes(l.id)),
    handover_cmd: o.manager.started ? `cd ${orderDir(o.id)} && claude --resume ${o.manager.session_id}` : null,
  };
}

/** 起/停预览。不读请求体：命令只来自已合并主线的 .factory.json */
export async function handlePreview(method: string, o: Order | undefined, hostHeader: string | undefined, bindHost?: string): Promise<{ code: number; body: unknown }> {
  if (!o) return { code: 404, body: { error: '订单不存在' } };
  const hostname = hostnameOf(hostHeader);
  try {
    if (method === 'DELETE') {
      await stopPreview(o.id);
      return { code: 200, body: detail(o, hostname) };
    }
    if (o.status !== 'WAITING_USER' || o.waiting?.type !== 'final_accept') {
      return { code: 409, body: { error: '只有处于「待终验」状态的订单才能启动预览' } };
    }
    if (!o.git || !existsSync(o.git.worktree)) return { code: 409, body: { error: '本单没有可用的 worktree' } };
    const { preview, error } = previewConfig(o.repo);
    if (!preview) {
      return { code: 422, body: { error: error ? `仓库 preview 声明无效：${error}` : '该仓库没有在 .factory.json 声明 preview，无法一键预览；请用页面上的本机验证命令', verify_cmd: verifyCmd(o) } };
    }
    await startPreview(o.id, o.git.worktree, preview, bindHost ?? loadConfig().previewHost);
    return { code: 200, body: detail(o, hostname) };
  } catch (e) {
    if (e instanceof PreviewError) return { code: e.status, body: { error: e.message } };
    return { code: 500, body: { error: (e as Error).message } };
  }
}

/** 只读：本单分支相对主线的改动。repo 与分支只取自订单记录，不读任何请求参数；无分支返回空结果 */
export async function handleDiff(o: Order | undefined): Promise<{ code: number; body: unknown }> {
  if (!o) return { code: 404, body: { error: '订单不存在' } };
  try {
    return { code: 200, body: await branchDiff(o.repo, o.git?.branch, o.merge?.commit) };
  } catch (e) {
    return { code: 500, body: { error: (e as Error).message } };
  }
}

/** 下单页仓库清单：GET 取清单；POST 添加（服务端用 repoProblem 校验，幂等）；DELETE 删除（defaultRepo 不可删，幂等） */
export async function handleRepos(method: string, rawPath: unknown, defaultRepo = loadConfig().defaultRepo): Promise<{ code: number; body: unknown }> {
  const list = () => ({ defaultRepo, repos: store.repos() });
  if (method === 'GET') return { code: 200, body: list() };
  const path = String(rawPath ?? '').trim();
  if (!path) return { code: 400, body: { error: '仓库路径必填' } };
  if (method === 'POST') {
    const problem = await repoProblem(path);
    if (problem) return { code: 400, body: { error: problem } };
    const repos = store.repos();
    if (path !== defaultRepo && !repos.includes(path)) store.saveRepos([...repos, path]);
    return { code: 200, body: list() };
  }
  if (method === 'DELETE') {
    if (path === defaultRepo) return { code: 400, body: { error: '默认仓库不可删除' } };
    const repos = store.repos();
    if (repos.includes(path)) store.saveRepos(repos.filter((p) => p !== path));
    return { code: 200, body: list() };
  }
  return { code: 405, body: { error: 'method not allowed' } };
}

async function api(req: IncomingMessage, res: ServerResponse, path: string) {
  const method = req.method ?? 'GET';
  const cfg = loadConfig();
  const hostname = hostnameOf(req.headers.host);

  if (path === '/api/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write('retry: 3000\n\n');
    addSseClient(res);
    return;
  }

  if (path === '/api/status' && method === 'GET') {
    return send(res, 200, { signer: cfg.signerName, defaultRepo: cfg.defaultRepo, runtime: runtimeInfo(), profiles: PROFILE_DESC, maxAttempts: cfg.maxAttempts, maxOrderUsd: cfg.maxOrderUsd });
  }

  if (path === '/api/repos' && ['GET', 'POST', 'DELETE'].includes(method)) {
    let p: unknown;
    if (method !== 'GET') {
      const b = await readBody(req);
      p = b.path ?? new URL(req.url ?? '/', 'http://x').searchParams.get('path');
    }
    const r = await handleRepos(method, p, cfg.defaultRepo);
    return send(res, r.code, r.body);
  }

  if (path === '/api/orders' && method === 'GET') return send(res, 200, store.list().map(summary));

  if (path === '/api/orders' && method === 'POST') {
    const b = await readBody(req, IMAGE_BODY_LIMIT);
    const requirement = String(b.requirement ?? '').trim();
    if (!requirement) return send(res, 400, { error: '原始需求必填' });
    const images = parseImages(b.images); // 先校验再建单：不合格不会留下空订单，也不落盘
    const repo = String(b.repo ?? '').trim() || cfg.defaultRepo;
    const problem = await repoProblem(repo);
    if (problem) return send(res, 400, { error: problem });
    const title = requirement.split('\n')[0].slice(0, 40);
    const o = store.create({ requirement, source: b.source?.trim() || undefined, pointers: b.pointers?.trim() || undefined, repo, important: !!b.important, discuss_first: !!b.discuss_first, title }, { draft: b.draft === true, images });
    return send(res, 201, summary(o));
  }

  // 只读：Dashboard 汇总（range=24h|7d|30d，非法值回退 7d）与单订单 Trace
  if (path === '/api/dashboard' && method === 'GET') {
    const r = handleDashboard(new URL(req.url ?? '/', 'http://x').searchParams.get('range'), store.list(), orderDir, Date.now(), cfg.maxOrderUsd);
    return send(res, r.code, r.body);
  }

  let m = path.match(/^\/api\/orders\/([\w-]+)\/trace$/);
  if (m && method === 'GET') {
    const r = handleTrace(m[1], store.get(m[1]), orderDir);
    return send(res, r.code, r.body);
  }

  m = path.match(/^\/api\/orders\/([\w-]+)\/diff$/);
  if (m && method === 'GET') {
    const r = await handleDiff(store.get(m[1]));
    return send(res, r.code, r.body);
  }

  m = path.match(/^\/api\/orders\/([\w-]+)$/);
  if (m && method === 'GET') {
    const o = store.get(m[1]);
    return o ? send(res, 200, detail(o, hostname)) : send(res, 404, { error: '订单不存在' });
  }

  m = path.match(/^\/api\/orders\/([\w-]+)\/preview$/);
  if (m && (method === 'POST' || method === 'DELETE')) {
    const r = await handlePreview(method, store.get(m[1]), req.headers.host);
    return send(res, r.code, r.body);
  }

  m = path.match(/^\/api\/orders\/([\w-]+)\/action$/);
  if (m && method === 'POST') {
    const b = await readBody(req, IMAGE_BODY_LIMIT);
    await userAction(m[1], String(b.action), { text: b.text, option: b.option, images: parseImages(b.images) });
    return send(res, 200, detail(store.get(m[1])!, hostname));
  }

  // 只读取图：仅限本单 attachments，文件名必须是服务端生成的格式
  m = path.match(/^\/api\/orders\/([\w-]+)\/attachments\/([^/]+)$/);
  if (m && method === 'GET') {
    const img = store.get(m[1]) ? readAttachment(m[1], m[2]) : null;
    if (!img) return send(res, 404, { error: '图片不存在' });
    res.writeHead(200, { 'content-type': img.mime, 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff', 'content-disposition': 'inline' });
    return res.end(img.data);
  }

  if (path === '/api/lessons' && method === 'GET') return send(res, 200, { lessons: store.lessons(), distilling: isDistilling() });
  if (path === '/api/lessons/distill' && method === 'POST') {
    distill()
      .then(() => broadcast('notify', { msg: '教训提炼完成，候选池有更新' }))
      .catch((e) => broadcast('notify', { msg: `提炼失败：${e.message}` }));
    return send(res, 202, { ok: true });
  }
  m = path.match(/^\/api\/lessons\/([\w-]+)\/action$/);
  if (m && method === 'POST') {
    const b = await readBody(req);
    lessonAction(m[1], String(b.action), b);
    return send(res, 200, { ok: true });
  }

  if (path === '/api/whitelist' && method === 'GET') return send(res, 200, store.whitelist());
  if (path === '/api/whitelist' && method === 'PUT') {
    const b = (await readBody(req)) as Whitelist;
    const entries = (b.entries ?? []).filter((e) => e.category?.trim());
    for (const e of entries) {
      if (!['dev', 'doc', 'research'].includes(e.task_type)) throw new Error(`类别「${e.category}」任务类型无效`);
      if (!Object.keys(PROFILE_DESC).includes(e.profile)) throw new Error(`类别「${e.category}」工具档位无效`);
    }
    store.saveWhitelist({ entries, signed_by: cfg.signerName, signed_at: now() });
    return send(res, 200, store.whitelist());
  }

  return send(res, 404, { error: 'not found' });
}

export function startServer() {
  const cfg = loadConfig();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    try {
      if (url.pathname.startsWith('/api/')) return await api(req, res, url.pathname);
      const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      if (!/^[\w.-]+$/.test(file)) return send(res, 404, { error: 'not found' });
      const p = join(WEB, file);
      if (!existsSync(p)) return send(res, 404, { error: 'not found' });
      res.writeHead(200, { 'content-type': MIME[extname(p)] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
      res.end(readFileSync(p));
    } catch (e) {
      send(res, 400, { error: (e as Error).message });
    }
  });
  server.listen(cfg.port, cfg.host, () => console.log(`[factory] 面板 http://${cfg.host}:${cfg.port}`));
  store.on('change', (id: string) => broadcast('change', { id }));
  return server;
}
