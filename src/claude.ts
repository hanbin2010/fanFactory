/**
 * 拉起 headless Claude Code 进程（厂长 / 工人 / 冷验证员共用）。
 * 心跳、超时、判死都在这里（harness 侧），不靠 agent 自觉：
 *  - 事件流有新行 = 心跳
 *  - 超过 deadline = TIMEOUT，沉默超过 stall = STALLED，都强杀整个进程组
 */
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { loadConfig } from './config.ts';
import type { Sandbox } from './policy.ts';

export interface RunOptions {
  cwd: string;
  prompt: string;
  sessionId: string;
  resume: boolean;
  /** hook 设置 + 工具清单（policy.settingsFor 生成） */
  sandbox: Sandbox;
  appendSystemPrompt?: string;
  jsonSchema?: object;
  addDirs?: string[];
  model?: string;
  effort?: string;
  timeoutMs: number;
  stallMs: number;
  logFile: string;
  onStart?: (pid: number) => void;
  onHeartbeat?: (info: { at: string; type: string; summary?: string }) => void;
}

export interface RunResult {
  ok: boolean;
  /** success | error | TIMEOUT | STALLED | CRASHED */
  outcome: string;
  structured?: any;
  text?: string;
  sessionId?: string;
  costUsd: number;
  error?: string;
  exitCode: number | null;
}

const running = new Map<number, () => void>();

/** 调度器退出时把所有子进程组一起带走 */
export function killAll() {
  for (const k of running.values()) k();
}

export function runClaude(o: RunOptions): Promise<RunResult> {
  const cfg = loadConfig();
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'dontAsk', '--settings', o.sandbox.settings];
  // 只加载本工位的内置工具；不加载任何 MCP（含 claude.ai 账号连接器）、不加载 skills/斜杠命令。
  // 这些参数只作用于本进程，不影响签字人自己的会话和账号设置。
  args.push('--tools', o.sandbox.tools.join(','), '--strict-mcp-config', '--disable-slash-commands');
  args.push(o.resume ? '--resume' : '--session-id', o.sessionId);
  if (o.appendSystemPrompt) args.push('--append-system-prompt', o.appendSystemPrompt);
  if (o.jsonSchema) args.push('--json-schema', JSON.stringify(o.jsonSchema));
  if (o.model) args.push('--model', o.model);
  if (o.effort) args.push('--effort', o.effort);
  if (cfg.maxBudgetUsd) args.push('--max-budget-usd', String(cfg.maxBudgetUsd));
  for (const d of o.addDirs ?? []) args.push('--add-dir', d);

  const log = createWriteStream(o.logFile, { flags: 'a' });
  log.write(`\n### ${new Date().toISOString()} claude ${o.resume ? 'resume' : 'new'} session=${o.sessionId} cwd=${o.cwd}\n`);

  return new Promise((resolve) => {
    const child = spawn(cfg.claudeBin, args, {
      cwd: o.cwd,
      detached: true, // 自成进程组，判死时连同它拉起的工具进程一起杀
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'fan-factory' },
    });
    const pid = child.pid!;
    let killedReason: string | undefined;
    const kill = (reason: string) => {
      if (killedReason) return;
      killedReason = reason;
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {}
      setTimeout(() => {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {}
      }, 5000).unref();
    };
    running.set(pid, () => kill('SHUTDOWN'));
    o.onStart?.(pid);

    let lastBeat = Date.now();
    const deadline = setTimeout(() => kill('TIMEOUT'), o.timeoutMs);
    const stallTimer = setInterval(() => {
      if (Date.now() - lastBeat > o.stallMs) kill('STALLED');
    }, 15_000);

    let buf = '';
    let result: any;
    let sessionId: string | undefined;
    child.stdout.on('data', (chunk: Buffer) => {
      lastBeat = Date.now();
      log.write(chunk);
      buf += chunk.toString('utf8');
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.session_id) sessionId = ev.session_id;
          if (ev.type === 'result') result = ev;
          o.onHeartbeat?.({ at: new Date().toISOString(), type: ev.type, summary: summarize(ev) });
        } catch {}
      }
    });
    let stderr = '';
    child.stderr.on('data', (c: Buffer) => {
      lastBeat = Date.now();
      stderr += c.toString();
      log.write(c);
    });
    child.stdin.end(o.prompt);

    child.on('close', (code) => {
      clearTimeout(deadline);
      clearInterval(stallTimer);
      running.delete(pid);
      log.end();
      const costUsd = Number(result?.total_cost_usd ?? 0);
      if (killedReason) {
        resolve({ ok: false, outcome: killedReason, costUsd, sessionId, exitCode: code, error: `进程被调度器终止：${killedReason}` });
      } else if (!result) {
        resolve({ ok: false, outcome: 'CRASHED', costUsd, sessionId, exitCode: code, error: stderr.slice(-2000) || `退出码 ${code}，无 result 事件` });
      } else if (result.is_error || result.subtype !== 'success') {
        resolve({ ok: false, outcome: 'error', costUsd, sessionId, exitCode: code, error: `${result.subtype}: ${String(result.result ?? '').slice(0, 1500)}` });
      } else {
        resolve({ ok: true, outcome: 'success', structured: result.structured_output, text: result.result, costUsd, sessionId, exitCode: code });
      }
    });
  });
}

function summarize(ev: any): string | undefined {
  if (ev.type === 'assistant') {
    for (const c of ev.message?.content ?? []) {
      if (c.type === 'tool_use') return `调用 ${c.name}`;
      if (c.type === 'text' && c.text) return c.text.slice(0, 80);
    }
  }
  if (ev.type === 'system' && ev.subtype === 'permission_denied') return `被拒：${ev.tool_name}`;
  return undefined;
}
