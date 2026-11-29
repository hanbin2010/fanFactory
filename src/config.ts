import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const ROOT = resolve(import.meta.dirname, '..');
export const DATA = process.env.FACTORY_DATA ?? join(ROOT, 'data');
export const LAW = join(ROOT, 'factory');
export const ORDERS = join(DATA, 'orders');
export const CONTRACTS = join(DATA, 'contracts');
export const WORKTREES = join(DATA, 'worktrees');
export const LESSONS = join(DATA, 'lessons');

export interface Config {
  host: string;
  port: number;
  /** 签字人显示名 */
  signerName: string;
  defaultRepo: string;
  claudeBin: string;
  managerModel?: string;
  workerModel?: string;
  managerEffort?: string;
  /** 并发上限 */
  maxWorkers: number;
  maxManagers: number;
  /** 一个派工周期内的总尝试次数（1 次 + 2 次重试） */
  maxAttempts: number;
  /** 厂长单轮最长时间 */
  managerTimeoutMin: number;
  /** 工人事件流沉默多久判静默失败 */
  stallMinutes: number;
  /** 工人默认超时（厂长可按任务大小给） */
  defaultWorkerTimeoutMin: number;
  /** 单次 claude 调用的预算上限（美元，可选） */
  maxBudgetUsd?: number;
  /** 每张订单的预算（美元，按 API 价格折算）；用完停下升级给签字人，可追加 */
  maxOrderUsd: number;
  /** 可选：通知 webhook（POST JSON） */
  webhookUrl?: string;
  /** 面板对外显示的地址（通知里用） */
  publicUrl?: string;
  /** 订单预览进程绑定的地址（默认仅本机 127.0.0.1） */
  previewHost: string;
}

function defaults(): Config {
  return {
    host: '0.0.0.0',
    port: 8787,
    signerName: '签字人',
    defaultRepo: join(ROOT, 'demo-repo'),
    claudeBin: join(homedir(), '.local/bin/claude'),
    maxWorkers: 2,
    maxManagers: 2,
    maxAttempts: 3,
    managerTimeoutMin: 20,
    stallMinutes: 10,
    defaultWorkerTimeoutMin: 30,
    managerModel: 'sonnet',
    workerModel: 'sonnet',
    maxOrderUsd: 5,
    previewHost: '127.0.0.1',
  };
}

/** FACTORY_PORT / FACTORY_HOST 覆盖面板端口与地址；非法值直接报错，不静默回落到 :8787 */
export function applyEnvOverrides(cfg: Config, env: NodeJS.ProcessEnv = process.env): Config {
  const out = { ...cfg };
  if (env.FACTORY_PORT !== undefined && env.FACTORY_PORT !== '') {
    const n = Number(env.FACTORY_PORT);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`FACTORY_PORT 无效：${env.FACTORY_PORT}`);
    out.port = n;
  }
  if (env.FACTORY_HOST) out.host = env.FACTORY_HOST;
  return out;
}

let cached: Config | undefined;

export function configPath(): string {
  return join(DATA, 'config.json');
}

export function loadConfig(): Config {
  if (cached) return cached;
  for (const d of [DATA, ORDERS, CONTRACTS, WORKTREES, LESSONS]) mkdirSync(d, { recursive: true });
  const p = configPath();
  let cfg = defaults();
  if (existsSync(p)) {
    cfg = { ...cfg, ...JSON.parse(readFileSync(p, 'utf8')) };
  }
  // 首次运行把默认值写盘，之后本人可手改
  writeFileSync(p, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  // 环境变量覆盖（「工厂预览自己」用）：在落盘之后应用，不写进 config.json
  cfg = applyEnvOverrides(cfg);
  cached = cfg;
  return cfg;
}
