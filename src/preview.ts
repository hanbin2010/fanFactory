/**
 * 终验预览：在本单 worktree 里起仓库声明的 preview.cmd，让签字人亲眼验证实际效果。
 * - 命令只来自已合并主线的 .factory.json（调用方传入），这里不接受任何外部命令
 * - 注入 PORT / HOST / PREVIEW_DATA；环境变量白名单透传，不带面板的敏感配置
 * - 同一订单只一个预览；全局并发上限；无操作自动回收；进程组回收（detached + kill(-pid)）
 * 预览执行的是未合并、未经人审的代码。
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PreviewConfig } from './policy.ts';

export class PreviewError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface PreviewInfo {
  orderId: string;
  pid: number;
  host: string;
  port: number;
  readyPath: string;
  dataDir: string;
  startedAt: number;
  lastActive: number;
}

/** 默认值经签字人认可：并发 2、30 分钟无操作回收、仅本机。测试通过 previewSettings 缩短/注入。 */
export const previewSettings = {
  maxConcurrent: 2,
  idleMs: 30 * 60_000,
  readyTimeoutMs: 60_000,
  readyIntervalMs: 200,
  /** 端口只在这个范围内分配 */
  portMin: 49152,
  portMax: 65535,
  /** 停止时 SIGTERM 后等多久升级 SIGKILL */
  killGraceMs: 3000,
  now: () => Date.now(),
};

/** 透传给预览进程的环境变量白名单（面板的 FACTORY_*、webhook、凭据等一律不带） */
const ENV_ALLOW = ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'NODE_ENV', 'TERM', 'TZ'];

interface Entry {
  info: PreviewInfo;
  timer?: NodeJS.Timeout;
  exited: boolean;
}

const active = new Map<string, Entry>();
const starting = new Map<string, Promise<PreviewInfo>>();

export function listPreviews(): PreviewInfo[] {
  return [...active.values()].map((e) => e.info);
}

/** 查询状态也算一次「操作」，刷新无操作计时 */
export function getPreview(orderId: string): PreviewInfo | undefined {
  const e = active.get(orderId);
  if (e) touch(e);
  return e?.info;
}

function touch(e: Entry) {
  e.info.lastActive = previewSettings.now();
  if (e.timer) clearTimeout(e.timer);
  e.timer = setTimeout(() => {
    void stopPreview(e.info.orderId);
  }, previewSettings.idleMs);
  e.timer.unref();
}

function tryBind(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once('error', () => resolve(false));
    s.listen(port, host, () => s.close(() => resolve(true)));
  });
}

/** 在配置的范围内随机探测一个可绑定的空闲端口 */
export async function findFreePort(host: string, exclude: Set<number> = new Set()): Promise<number> {
  const { portMin, portMax } = previewSettings;
  for (let i = 0; i < 50; i++) {
    const port = portMin + Math.floor(Math.random() * (portMax - portMin + 1));
    if (exclude.has(port)) continue;
    if (await tryBind(host, port)) return port;
  }
  throw new PreviewError(503, `在 ${portMin}–${portMax} 内找不到空闲端口`);
}

function probe(host: string, port: number, path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const req = httpGet({ host, port, path, timeout: 1500 }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function alive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function killGroup(pid: number, graceMs: number) {
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {}
  const deadline = Date.now() + graceMs;
  while (alive(pid) && Date.now() < deadline) await sleep(50);
  if (alive(pid)) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {}
    const d2 = Date.now() + 2000;
    while (alive(pid) && Date.now() < d2) await sleep(50);
  }
}

function buildEnv(host: string, port: number, dataDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of ENV_ALLOW) if (process.env[k] !== undefined) env[k] = process.env[k];
  env.PORT = String(port);
  env.HOST = host;
  env.PREVIEW_DATA = dataDir;
  return env;
}

/**
 * 起预览。同单已有 → 返回已有的；全局并发满 → 429；就绪超时/进程提前退出 → 失败并清理。
 * @param worktree 本单 worktree 绝对路径（进程 cwd）
 */
export async function startPreview(orderId: string, worktree: string, spec: PreviewConfig, host: string): Promise<PreviewInfo> {
  const existing = active.get(orderId);
  if (existing) {
    touch(existing);
    return existing.info;
  }
  const pending = starting.get(orderId);
  if (pending) return pending;
  if (active.size + starting.size >= previewSettings.maxConcurrent) {
    throw new PreviewError(429, `预览并发已达上限 ${previewSettings.maxConcurrent}，请先停掉其他订单的预览`);
  }
  const p = doStart(orderId, worktree, spec, host);
  starting.set(orderId, p);
  try {
    return await p;
  } finally {
    starting.delete(orderId);
  }
}

async function doStart(orderId: string, worktree: string, spec: PreviewConfig, host: string): Promise<PreviewInfo> {
  const used = new Set([...active.values()].map((e) => e.info.port));
  const port = await findFreePort(host, used);
  const dataDir = mkdtempSync(join(tmpdir(), `ff-preview-${orderId}-`));
  mkdirSync(dataDir, { recursive: true });
  const child = spawn(spec.cmd, { shell: true, detached: true, cwd: worktree, env: buildEnv(host, port, dataDir), stdio: 'ignore' });
  const pid = child.pid;
  let spawnError: string | undefined;
  let exitMsg: string | undefined;
  child.on('error', (e) => (spawnError = e.message));
  child.on('exit', (code, sig) => {
    exitMsg = `预览进程已退出（${sig ?? `退出码 ${code}`}）`;
    const e = active.get(orderId);
    if (e && e.info.pid === pid) {
      // 运行中自己挂了：清理登记，别让它占着并发名额
      void stopPreview(orderId);
    }
  });
  child.unref();
  const cleanup = async () => {
    if (pid) await killGroup(pid, previewSettings.killGraceMs);
    rmSync(dataDir, { recursive: true, force: true });
  };
  if (!pid) {
    await cleanup();
    throw new PreviewError(500, `预览命令无法启动：${spawnError ?? '未知原因'}`);
  }
  const probeHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  const deadline = Date.now() + previewSettings.readyTimeoutMs;
  while (Date.now() < deadline) {
    if (spawnError || exitMsg) {
      await cleanup();
      throw new PreviewError(502, `预览启动失败：${spawnError ?? exitMsg}（命令：${spec.cmd}）`);
    }
    if (await probe(probeHost, port, spec.readyPath)) break;
    await sleep(previewSettings.readyIntervalMs);
  }
  if (Date.now() >= deadline) {
    await cleanup();
    throw new PreviewError(504, `预览启动超时：${Math.round(previewSettings.readyTimeoutMs / 1000)} 秒内 ${probeHost}:${port}${spec.readyPath} 没有响应（命令：${spec.cmd}）`);
  }
  const t = previewSettings.now();
  const info: PreviewInfo = { orderId, pid, host, port, readyPath: spec.readyPath, dataDir, startedAt: t, lastActive: t };
  const entry: Entry = { info, exited: false };
  active.set(orderId, entry);
  touch(entry);
  return info;
}

/** 停预览：杀进程组（SIGTERM，超时 SIGKILL）、清理临时目录；没有预览返回 false */
export async function stopPreview(orderId: string, graceMs: number = previewSettings.killGraceMs): Promise<boolean> {
  const e = active.get(orderId);
  if (!e) return false;
  active.delete(orderId);
  if (e.timer) clearTimeout(e.timer);
  await killGroup(e.info.pid, graceMs);
  rmSync(e.info.dataDir, { recursive: true, force: true });
  return true;
}

export async function stopAllPreviews(graceMs: number = previewSettings.killGraceMs): Promise<void> {
  await Promise.all([...active.keys()].map((id) => stopPreview(id, graceMs)));
}
