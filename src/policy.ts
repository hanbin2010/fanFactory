/**
 * 授权边界 → harness 强制执行。
 * 契约里的文字只是声明；真正的防线是这里生成的 policy + PreToolUse hook（hook.ts）。
 * 每个 claude 进程启动时写一份 policy 文件，hook 对每次工具调用做 allow/deny 裁决。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONTRACTS, LAW, LESSONS, ROOT } from './config.ts';

export interface Policy {
  role: string;
  readRoots: string[];
  writeRoots: string[];
  writeFiles: string[];
  /** 即使在 writeRoots 内也禁止写的路径前缀 */
  denyWrite: string[];
  bashPrefixes: string[];
  /** 允许的额外工具名（WebSearch、WebFetch 等） */
  tools: string[];
}

export const PROFILES = ['readonly', 'dev', 'doc', 'research'] as const;
export type Profile = (typeof PROFILES)[number];

export const PROFILE_DESC: Record<Profile, string> = {
  readonly: '只读侦察：可读代码/文档，只能写报告，不能改仓库（探针默认）',
  dev: '开发：可改分支工作区内文件、跑仓库声明的构建/测试命令',
  doc: '文书：可改分支工作区内文件，不能跑命令',
  research: '调研：只读 + 可联网搜索/抓取网页，只能写报告',
};

const READONLY_BASH = ['git log', 'git diff', 'git show', 'git status', 'git ls-files', 'git blame', 'ls', 'wc', 'pwd'];

/** 目标仓库可在 .factory.json 里声明检查命令和工人可跑的命令前缀 */
export interface RepoFactoryConfig {
  checks?: string[];
  docChecks?: string[];
  bash?: string[];
  /** 经过校验的预览声明；非法声明不会出现在这里（见 previewError） */
  preview?: PreviewConfig;
  /** preview 声明非法时的原因：只影响预览功能，不影响订单流程 */
  previewError?: string;
}

/** 仓库自声明如何预览：cmd 在本单 worktree 里执行，工厂注入 PORT / HOST / PREVIEW_DATA */
export interface PreviewConfig {
  cmd: string;
  readyPath: string;
}

/** 校验 .factory.json 的 preview 字段；非法时抛出带原因的 Error */
export function parsePreview(raw: unknown): PreviewConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('preview 必须是对象 { "cmd": "...", "readyPath": "/" }');
  const { cmd, readyPath } = raw as Record<string, unknown>;
  if (typeof cmd !== 'string' || !cmd.trim()) throw new Error('preview.cmd 必填，且必须是非空字符串');
  if (readyPath !== undefined) {
    if (typeof readyPath !== 'string' || !/^\/[^\s\u0000-\u001f]*$/.test(readyPath)) throw new Error('preview.readyPath 必须是以 / 开头、不含空白的字符串');
  }
  return { cmd: cmd.trim(), readyPath: (readyPath as string | undefined) ?? '/' };
}

export function repoConfig(dir: string): RepoFactoryConfig {
  const p = join(dir, '.factory.json');
  if (!existsSync(p)) return {};
  const cfg = JSON.parse(readFileSync(p, 'utf8')) as RepoFactoryConfig;
  // preview 单独校验：非法只记 previewError，绝不让订单流程因它报错
  delete cfg.previewError;
  try {
    const pv = parsePreview(cfg.preview);
    if (pv) cfg.preview = pv;
    else delete cfg.preview;
  } catch (e) {
    delete cfg.preview;
    cfg.previewError = (e as Error).message;
  }
  return cfg;
}

/** 预览专用读取：.factory.json 整个读不了（坏 JSON）也只算「预览不可用」，不抛 */
export function previewConfig(dir: string): { preview?: PreviewConfig; error?: string } {
  try {
    const rc = repoConfig(dir);
    return { preview: rc.preview, error: rc.previewError };
  } catch (e) {
    return { error: `.factory.json 解析失败：${(e as Error).message}` };
  }
}

export function managerPolicy(orderDir: string, repo: string, worktree?: string): Policy {
  return {
    role: 'manager',
    readRoots: [orderDir, repo, ...(worktree ? [worktree] : []), LAW, CONTRACTS, LESSONS, join(ROOT, 'contract-templates.md')],
    writeRoots: [orderDir],
    writeFiles: [],
    // attachments/ 对厂长只读（可 Read 看图，不可改写）
    denyWrite: [join(orderDir, 'order.json'), join(orderDir, 'policy-'), join(orderDir, 'logs'), join(orderDir, 'attachments')],
    bashPrefixes: READONLY_BASH,
    tools: [],
  };
}

export function workerPolicy(opts: {
  profile: Profile;
  orderDir: string;
  worktree: string;
  reportFile: string;
  forbidden: string[];
  extraBash: string[];
}): Policy {
  const { profile, orderDir, worktree, reportFile } = opts;
  const rc = repoConfig(worktree);
  const allowedExtra = opts.extraBash.filter((b) => (rc.bash ?? []).some((p) => b === p || b.startsWith(p + ' ')));
  const base: Policy = {
    role: `worker:${profile}`,
    readRoots: [worktree, orderDir, LAW],
    writeRoots: [],
    writeFiles: [reportFile],
    denyWrite: [join(worktree, '.git'), join(worktree, '.factory.json'), ...opts.forbidden.map((f) => join(worktree, f))],
    bashPrefixes: READONLY_BASH,
    tools: [],
  };
  switch (profile) {
    case 'readonly':
      return base;
    case 'research':
      return { ...base, tools: ['WebSearch', 'WebFetch'] };
    case 'doc':
      return { ...base, writeRoots: [worktree] };
    case 'dev':
      return { ...base, writeRoots: [worktree], bashPrefixes: [...READONLY_BASH, ...(rc.bash ?? []), ...allowedExtra] };
  }
}

export function coldVerifierPolicy(orderDir: string, worktree: string, outFile: string): Policy {
  return {
    role: 'cold-verifier',
    readRoots: [orderDir, worktree, CONTRACTS],
    writeRoots: [],
    writeFiles: [outFile],
    denyWrite: [],
    bashPrefixes: READONLY_BASH,
    tools: [],
  };
}

/** 一个 claude 进程的沙箱：hook 设置 + 只开放本工位用得上的内置工具 */
export interface Sandbox {
  settings: string;
  tools: string[];
}

/** 工具清单由 policy 推出：能写才给 Write/Edit；WebSearch 等按档位追加。
 *  不在清单里的工具（含 MCP 连接器）根本不加载——既省每轮上下文，也少一层被拒重试。 */
export function toolsFor(policy: Policy): string[] {
  const canWrite = policy.writeRoots.length > 0 || policy.writeFiles.length > 0;
  return ['Read', 'Glob', 'Grep', 'Bash', ...(canWrite ? ['Write', 'Edit'] : []), ...policy.tools];
}

/** 写 policy 文件，返回沙箱：传给 claude --settings 的 JSON（挂 PreToolUse hook）+ --tools 清单 */
export function settingsFor(policy: Policy, policyFile: string): Sandbox {
  writeFileSync(policyFile, JSON.stringify(policy, null, 2));
  const hook = join(ROOT, 'src', 'hook.ts');
  const node = process.execPath;
  const settings = JSON.stringify({
    hooks: {
      PreToolUse: [
        {
          matcher: '*',
          hooks: [{ type: 'command', command: `FACTORY_POLICY='${policyFile}' '${node}' --no-warnings '${hook}'`, timeout: 15 }],
        },
      ],
    },
  });
  return { settings, tools: toolsFor(policy) };
}
