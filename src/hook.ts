/**
 * PreToolUse hook：授权边界的强制执行点。
 * 每次工具调用由 Claude Code 拉起本脚本，stdin 是调用详情，stdout 返回 allow/deny。
 * 不在白名单内的一律拒绝（默认拒绝）。所有裁决追加写入 <policy>.audit.jsonl 留痕。
 */
import { appendFileSync, existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve, sep } from 'node:path';
import type { Policy } from './policy.ts';

const ALWAYS = new Set(['StructuredOutput', 'TodoWrite', 'ToolSearch', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet']);
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS']);
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const SHELL_META = [';', '&&', '||', '|', '`', '$(', '>', '<', '\n', '&'];

function real(p: string): string {
  // 文件可能还不存在（新建），沿父目录找第一个存在的再拼回去，防 symlink 逃逸
  let cur = p;
  const tail: string[] = [];
  while (!existsSync(cur) && dirname(cur) !== cur) {
    tail.unshift(cur.slice(dirname(cur).length + 1));
    cur = dirname(cur);
  }
  return resolve(realpathSync(cur), ...tail);
}

function within(p: string, roots: string[]): boolean {
  return roots.some((r) => {
    const rr = existsSync(r) ? realpathSync(r) : resolve(r);
    return p === rr || p.startsWith(rr.endsWith(sep) ? rr : rr + sep);
  });
}

function startsWithAny(p: string, prefixes: string[]): boolean {
  return prefixes.some((d) => {
    const rd = existsSync(d) ? realpathSync(d) : resolve(d);
    return p === rd || p.startsWith(rd);
  });
}

export function decide(policy: Policy, toolName: string, input: Record<string, unknown>, cwd: string): [boolean, string] {
  if (ALWAYS.has(toolName)) return [true, 'always-allowed'];
  if (policy.tools.includes(toolName)) return [true, 'profile tool'];

  if (READ_TOOLS.has(toolName)) {
    const raw = String(input.file_path ?? input.path ?? cwd);
    const pat = typeof input.pattern === 'string' && isAbsolute(input.pattern) ? input.pattern : undefined;
    const target = real(resolve(cwd, pat ? pat.split('*')[0] || '/' : raw));
    if (within(target, policy.readRoots)) return [true, 'read within scope'];
    return [false, `工厂授权边界：不允许读取 ${target}（只读范围：${policy.readRoots.join(', ')}）`];
  }

  if (WRITE_TOOLS.has(toolName)) {
    const raw = String(input.file_path ?? input.notebook_path ?? '');
    if (!raw) return [false, '工厂授权边界：写入缺少路径'];
    const target = real(resolve(cwd, raw));
    if (startsWithAny(target, policy.denyWrite)) return [false, `工厂授权边界：${target} 属于禁止修改的范围（不许动的模块/工单 JSON/.git）`];
    if (policy.writeFiles.some((f) => real(f) === target)) return [true, 'write allowed file'];
    if (within(target, policy.writeRoots)) return [true, 'write within scope'];
    return [false, `工厂授权边界：不允许写 ${target}。可写：${[...policy.writeRoots, ...policy.writeFiles].join(', ') || '（无）'}`];
  }

  if (toolName === 'Bash') {
    let cmd = String(input.command ?? '').trim();
    cmd = cmd.replace(/\s+2>&1$/, '').trim();
    if (SHELL_META.some((m) => cmd.includes(m))) {
      return [false, '工厂授权边界：Bash 只允许单条简单命令（不许 ; && || | 重定向 子命令替换 后台）。请拆成单条命令分别执行。'];
    }
    if (policy.bashPrefixes.some((p) => cmd === p || cmd.startsWith(p + ' '))) return [true, 'bash prefix allowed'];
    return [false, `工厂授权边界：命令不在白名单内。允许的命令前缀：${policy.bashPrefixes.join(' | ')}`];
  }

  return [false, `工厂授权边界：工具 ${toolName} 不在本工位白名单内`];
}

async function main() {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  const ev = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const policyFile = process.env.FACTORY_POLICY!;
  const policy: Policy = JSON.parse(readFileSync(policyFile, 'utf8'));
  let ok = false;
  let reason = '';
  try {
    [ok, reason] = decide(policy, ev.tool_name, ev.tool_input ?? {}, ev.cwd ?? process.cwd());
  } catch (e) {
    ok = false;
    reason = `工厂授权边界：裁决出错，默认拒绝（${(e as Error).message}）`;
  }
  try {
    appendFileSync(
      policyFile.replace(/\.json$/, '') + '.audit.jsonl',
      JSON.stringify({ at: new Date().toISOString(), tool: ev.tool_name, input: summarize(ev.tool_input), ok, reason }) + '\n',
    );
  } catch {}
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: ok ? 'allow' : 'deny', permissionDecisionReason: reason },
    }),
  );
}

function summarize(input: unknown): unknown {
  if (!input || typeof input !== 'object') return input;
  const o: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) o[k] = typeof v === 'string' && v.length > 300 ? v.slice(0, 300) + '…' : v;
  return o;
}

if (import.meta.main) main();
