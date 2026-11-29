/**
 * Dashboard 总览 + 订单 Trace（只读汇总）。
 * 分三层：
 *  1. 纯函数：解析日志文本 / 切分步骤 / 汇总统计（输入解析后的数据，输出统计结果，可单测）
 *  2. 薄文件读取层：读 logs/*.jsonl 与 policy-*.audit.jsonl，按文件 mtime 缓存解析结果
 *  3. API 处理函数：handleDashboard / handleTrace（server.ts 只做路由转发）
 * 不写任何文件，不新增持久化。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Order, OrderEvent } from './types.ts';

// ======================= 类型 =======================

export interface AuditEntry {
  at?: string;
  tool?: string;
  input?: unknown;
  ok?: boolean;
  reason?: string;
}

export type LogItem = { kind: 'event'; ev: any } | { kind: 'marker'; at: string };

export interface ToolCall {
  tool: string;
  summary: string;
  /** true 放行 / false 被拒 / null 无审计记录（未知） */
  ok: boolean | null;
  reason: string;
}

export interface Tokens {
  input: number;
  cache_read: number;
  cache_creation: number;
  output: number;
}

export interface TraceStep {
  role: 'manager' | 'worker' | 'cold';
  label: string;
  /** 厂长阶段：triage / dispatch / verify / reconcile …；对不上审计文件时为 unknown */
  phase: string;
  started_at: string | null;
  duration_ms: number | null;
  num_turns: number | null;
  tokens: Tokens | null;
  cost_usd: number | null;
  has_result: boolean;
  tool_calls: ToolCall[];
  tool_count: number;
  denied_count: number;
}

export interface PolicyFile {
  /** 文件名，形如 policy-manager-dispatch-1795942082976.audit.jsonl */
  name: string;
  phase: string;
  ts: number;
  audit: AuditEntry[];
}

export interface OrderData {
  order: Order;
  steps: TraceStep[];
  /** 本单全部审计记录（所有 policy-*.audit.jsonl 合并） */
  audit: AuditEntry[];
}

export type Range = '24h' | '7d' | '30d';
export const RANGE_MS: Record<Range, number> = { '24h': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000 };
export const DEFAULT_RANGE: Range = '7d';
export const parseRange = (v: unknown): Range => (v === '24h' || v === '7d' || v === '30d' ? v : DEFAULT_RANGE);

// ======================= 纯函数：解析 =======================

/** 解析 jsonl 日志文本。坏行（含 claude.ts 写的 `### ...` 分隔行以外的任何非 JSON 行）一律跳过；分隔行转成 marker */
export function parseLog(text: string): LogItem[] {
  const out: LogItem[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('###')) {
      const m = line.match(/^###\s+(\S+)\s+claude\b/);
      if (m && !Number.isNaN(Date.parse(m[1]))) out.push({ kind: 'marker', at: m[1] });
      continue;
    }
    try {
      const ev = JSON.parse(line);
      if (ev && typeof ev === 'object') out.push({ kind: 'event', ev });
    } catch {}
  }
  return out;
}

export function parseAudit(text: string): AuditEntry[] {
  const out: AuditEntry[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const e = JSON.parse(line);
      if (e && typeof e === 'object') out.push(e);
    } catch {}
  }
  return out;
}

const trunc = (s: string, n = 200) => (s.length > n ? s.slice(0, n) + '…' : s);

/** 工具入参摘要：优先取常见字段，其余回落到 JSON 截断 */
export function summarizeInput(input: unknown): string {
  if (input == null) return '';
  if (typeof input === 'string') return trunc(input);
  if (typeof input !== 'object') return String(input);
  const o = input as Record<string, unknown>;
  for (const k of ['command', 'file_path', 'path', 'pattern', 'url', 'description']) {
    if (typeof o[k] === 'string') return trunc(o[k] as string);
  }
  try {
    return trunc(JSON.stringify(o));
  } catch {
    return '';
  }
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** 把一段事件（一轮或整个工人日志）折成一步；裁决按工具名顺序对应到审计记录 */
export function buildStep(role: TraceStep['role'], label: string, phase: string, startedAt: string | null, events: any[], audit: AuditEntry[] | null): TraceStep {
  const results = events.filter((e) => e?.type === 'result');
  const pending = (audit ?? []).slice();
  const calls: ToolCall[] = [];
  for (const e of events) {
    if (e?.type !== 'assistant') continue;
    const content = e.message?.content;
    if (!Array.isArray(content)) continue;
    for (const c of content) {
      if (c?.type !== 'tool_use') continue;
      const name = String(c.name ?? '?');
      const idx = audit ? pending.findIndex((a) => a.tool === name) : -1;
      if (idx >= 0) {
        const [a] = pending.splice(idx, 1);
        calls.push({ tool: name, summary: summarizeInput(c.input), ok: !!a.ok, reason: String(a.reason ?? '') });
      } else {
        calls.push({ tool: name, summary: summarizeInput(c.input), ok: null, reason: '' });
      }
    }
  }
  let tokens: Tokens | null = null;
  let duration: number | null = null;
  let turns: number | null = null;
  let cost: number | null = null;
  if (results.length) {
    tokens = { input: 0, cache_read: 0, cache_creation: 0, output: 0 };
    duration = 0;
    turns = 0;
    cost = 0;
    for (const r of results) {
      tokens.input += num(r.usage?.input_tokens);
      tokens.cache_read += num(r.usage?.cache_read_input_tokens);
      tokens.cache_creation += num(r.usage?.cache_creation_input_tokens);
      tokens.output += num(r.usage?.output_tokens);
      duration += num(r.duration_ms);
      turns += num(r.num_turns);
      cost += num(r.total_cost_usd);
    }
  }
  return {
    role,
    label,
    phase,
    started_at: startedAt,
    duration_ms: duration,
    num_turns: turns,
    tokens,
    cost_usd: cost,
    has_result: results.length > 0,
    tool_calls: calls,
    tool_count: calls.length,
    denied_count: calls.filter((c) => c.ok === false).length,
  };
}

/** 文件名 policy-manager-<阶段>-<时间戳>.audit.jsonl → {phase, ts}；不符合格式返回 null */
export function parsePolicyName(name: string): { phase: string; ts: number } | null {
  const m = name.match(/^policy-manager-([a-z]+)-(\d{10,})\.audit\.jsonl$/);
  return m ? { phase: m[1], ts: Number(m[2]) } : null;
}

const MATCH_WINDOW_MS = 5 * 60_000;

/**
 * 厂长日志切轮：一个文件多轮追加。每个 claude 启动分隔行（### 时间 claude …）开新一轮，
 * 每个 type=result 事件结束一轮；对不上审计文件的轮次阶段为 unknown。
 * 对应规则：有分隔行时取「时间戳 ≤ 分隔行时间、且最近、且在 5 分钟内、尚未被占用」的 policy 文件；
 * 没有分隔行时仅当轮数与文件数相等才按顺序对应。
 */
export function splitManagerRounds(items: LogItem[], policies: PolicyFile[]): TraceStep[] {
  type Round = { startedAt: string | null; events: any[] };
  const rounds: Round[] = [];
  let cur: Round | null = null;
  const flush = () => {
    if (cur && cur.events.length) rounds.push(cur);
    cur = null;
  };
  for (const it of items) {
    if (it.kind === 'marker') {
      flush();
      cur = { startedAt: it.at, events: [] };
      continue;
    }
    if (!cur) cur = { startedAt: null, events: [] };
    cur.events.push(it.ev);
    if (it.ev?.type === 'result') flush();
  }
  flush();

  const sorted = [...policies].sort((a, b) => a.ts - b.ts);
  const used = new Set<string>();
  const ordinalOk = rounds.every((r) => !r.startedAt) && rounds.length === sorted.length;
  return rounds.map((r, i) => {
    let pf: PolicyFile | undefined;
    if (r.startedAt) {
      const t = Date.parse(r.startedAt);
      pf = [...sorted].reverse().find((p) => !used.has(p.name) && p.ts <= t + 1000 && t - p.ts <= MATCH_WINDOW_MS);
    } else if (ordinalOk) {
      pf = sorted[i];
    }
    if (pf) used.add(pf.name);
    return buildStep('manager', pf ? `manager:${pf.phase}` : 'manager', pf?.phase ?? 'unknown', r.startedAt, r.events, pf ? pf.audit : null);
  });
}

// ======================= 纯函数：统计 =======================

/** 最近秩（nearest-rank）分位数；空数组返回 null */
export function percentile(values: number[], p: number): number | null {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const k = Math.min(v.length, Math.max(1, Math.ceil((p / 100) * v.length)));
  return v[k - 1];
}

const ms = (iso: string | undefined | null) => (iso ? Date.parse(iso) : NaN);

export const isCompleted = (o: Order) => !!o.merge || o.status === 'DONE';

/** 订单落入时间范围所依据的时刻：完成单 = merge.at（无则 done 事件/更新时间），其余 = 更新时间 */
export function orderTime(o: Order): string {
  if (o.merge?.at) return o.merge.at;
  if (o.status === 'DONE') return [...o.events].reverse().find((e) => e.type === 'merged' || e.type === 'done')?.at ?? o.updated_at;
  return o.updated_at;
}

/** 等签字人总时长：每个 waiting_user 事件到下一事件；若仍在等，到 now */
export function waitingMs(o: Order, nowMs: number): number {
  let total = 0;
  o.events.forEach((e, i) => {
    if (e.type !== 'waiting_user') return;
    const next = o.events[i + 1];
    const end = next ? ms(next.at) : o.status === 'WAITING_USER' ? nowMs : NaN;
    const d = end - ms(e.at);
    if (Number.isFinite(d) && d > 0) total += d;
  });
  return total;
}

export const WORKER_FAIL_OUTCOMES = ['FAILED', 'TIMEOUT', 'STALLED', 'CRASHED', 'NO_REPORT', 'BLOCKED'] as const;

/**
 * 失败分类判据（均来自调度器实际写入）：
 *  - 工人结局：order.runs[].outcome ∈ FAILED/TIMEOUT/STALLED/CRASHED/NO_REPORT/BLOCKED
 *  - 验收不通过：事件 manager_verify_result 且 data.pass === false；事件 check_override_blocked；事件 cold_verify 且 data.pass === false
 *  - 合并冲突：事件 merge_conflict
 *  - 预算用完：事件 waiting_user 且 data.budget === true
 */
export function classifyFailures(o: Order): Record<string, number> {
  const c: Record<string, number> = {};
  const add = (k: string) => (c[k] = (c[k] ?? 0) + 1);
  for (const r of o.runs) if (r.outcome && (WORKER_FAIL_OUTCOMES as readonly string[]).includes(r.outcome)) add(r.outcome);
  for (const e of o.events as OrderEvent[]) {
    const d = e.data as any;
    if (e.type === 'manager_verify_result' && d?.pass === false) add('VERIFY_FAILED');
    else if (e.type === 'check_override_blocked') add('VERIFY_FAILED');
    else if (e.type === 'cold_verify' && d?.pass === false) add('VERIFY_FAILED');
    else if (e.type === 'merge_conflict') add('MERGE_CONFLICT');
    else if (e.type === 'waiting_user' && d?.budget === true) add('BUDGET');
  }
  return c;
}

const PHASE_OF_MANAGER: Record<string, string> = { triage: 'triage', dispatch: 'dispatch', failure: 'dispatch', blocked: 'dispatch', rework: 'dispatch', verify: 'verify', reconcile: 'reconcile' };
export const PHASES = ['triage', 'dispatch', 'worker', 'verify', 'reconcile'] as const;

const day = (iso: string) => new Date(iso).toISOString().slice(0, 10);
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

/** 被拒原因归类（依据 src/hook.ts 的固定文案）：复合命令 / 命令不在白名单 / 越权写 / 越权读 / 工具不允许 / 其它 */
export function deniedCategory(reason: string): string {
  if (/单条简单命令/.test(reason)) return 'compound';
  if (/不在白名单内。允许的命令/.test(reason)) return 'bash_whitelist';
  if (/不允许写|禁止修改|写入缺少路径/.test(reason)) return 'write_scope';
  if (/不允许读取/.test(reason)) return 'read_scope';
  if (/工具 .* 不在本工位白名单/.test(reason)) return 'tool';
  return 'other';
}

const deliveryMs = (o: Order) => {
  const d = ms(o.merge?.at ?? orderTime(o)) - ms(o.created_at);
  return Number.isFinite(d) && d >= 0 ? d : null;
};
const firstPassOf = (o: Order) => o.runs.length === 1 && o.runs[0].outcome === 'DONE';

/** 一段时间内的 KPI（当前期与上一期共用同一口径） */
export function kpisOf(inRange: OrderData[], nowMs: number) {
  const done = inRange.filter((d) => isCompleted(d.order));
  const totalCost = inRange.reduce((a, d) => a + num(d.order.cost_usd), 0);
  const delivery = done.map((d) => deliveryMs(d.order)).filter((x): x is number => x != null);
  const withRun = done.filter((d) => d.order.runs.length > 0);
  const firstPass = withRun.filter((d) => firstPassOf(d.order)).length;
  return {
    completed: done.length,
    total_cost_usd: round6(totalCost),
    avg_cost_usd: inRange.length ? round6(totalCost / inRange.length) : null,
    avg_delivery_ms: delivery.length ? Math.round(delivery.reduce((a, b) => a + b, 0) / delivery.length) : null,
    first_pass_rate: withRun.length ? firstPass / withRun.length : null,
    first_pass: { passed: firstPass, total: withRun.length },
    waiting_ms: inRange.reduce((a, d) => a + waitingMs(d.order, nowMs), 0),
  };
}
export type Kpis = ReturnType<typeof kpisOf>;

export interface Insight {
  /** bad 需要注意 / warn 返工类 / info 提示 / good 好转或一切正常 */
  level: 'bad' | 'warn' | 'info' | 'good';
  /** 前端文案键 db.ins.<key> */
  key: string;
  /** 已格式化好的参数（前端只做转义与填充）；cat 为被拒类别键，前端再翻译 */
  params: Record<string, string>;
}

const pct = (x: number) => `${Math.round(x * 100)}%`;
const money = (x: number) => `$${x.toFixed(2)}`;

/**
 * 规则生成的「一句话结论」，按严重程度排序，最多 4 条。规则：
 *  - over_budget：有完成单花费超过本单预算 → 点名最贵的一单（倍数、占总花费比例）
 *  - rework：验收不通过 ≥ 2 次，或（≥ 3 单时）一次通过率 < 70%
 *  - denied：被拒调用 ≥ 10 次且最大类别占比 ≥ 40% → 提示该类别
 *  - cost_up / cost_down：与上一期相比单均花费变化 ≥ 15%（上一期无数据则不出）
 *  - waiting：已完成单里，等签字人时长占交付总时长 ≥ 40%
 *  - all_good：以上都没有触发 bad / warn 时补一条
 */
export function buildInsights(x: {
  kpi: Kpis;
  prev: Kpis | null;
  orders: { id: string; cost_usd: number; budget_usd: number; completed: boolean; delivery_ms: number | null; waiting_ms: number }[];
  failures: Record<string, number>;
  denied: { cat: string; count: number }[];
}): Insight[] {
  const out: Insight[] = [];
  const over = x.orders.filter((o) => o.completed && o.cost_usd > o.budget_usd).sort((a, b) => b.cost_usd - a.cost_usd);
  if (over.length) {
    const o = over[0];
    out.push({
      level: 'bad',
      key: over.length > 1 ? 'over_budget_n' : 'over_budget',
      params: { id: o.id, cost: money(o.cost_usd), x: (o.cost_usd / o.budget_usd).toFixed(1), share: x.kpi.total_cost_usd > 0 ? pct(o.cost_usd / x.kpi.total_cost_usd) : '—', n: String(over.length) },
    });
  }
  const vf = x.failures.VERIFY_FAILED ?? 0;
  const fp = x.kpi.first_pass;
  if (vf >= 2 || (fp.total >= 3 && (x.kpi.first_pass_rate ?? 1) < 0.7)) {
    out.push({ level: 'warn', key: 'rework', params: { n: String(vf), rate: x.kpi.first_pass_rate == null ? '—' : pct(x.kpi.first_pass_rate) } });
  }
  if (x.prev?.avg_cost_usd && x.kpi.avg_cost_usd != null) {
    const r = x.kpi.avg_cost_usd / x.prev.avg_cost_usd - 1;
    if (Math.abs(r) >= 0.15) out.push({ level: r < 0 ? 'good' : 'warn', key: r < 0 ? 'cost_down' : 'cost_up', params: { pct: pct(Math.abs(r)), cur: money(x.kpi.avg_cost_usd), prev: money(x.prev.avg_cost_usd) } });
  }
  const dTotal = x.denied.reduce((a, d) => a + d.count, 0);
  const top = [...x.denied].sort((a, b) => b.count - a.count)[0];
  if (top && dTotal >= 10 && top.count / dTotal >= 0.4) out.push({ level: 'info', key: 'denied', params: { cat: top.cat, share: pct(top.count / dTotal), n: String(dTotal) } });
  // 只看已完成单：它们的等待时长都落在交付时长之内，比例才有意义
  const fin = x.orders.filter((o) => o.completed && o.delivery_ms != null);
  const delSum = fin.reduce((a, o) => a + (o.delivery_ms as number), 0);
  const waitSum = fin.reduce((a, o) => a + o.waiting_ms, 0);
  if (delSum > 0 && waitSum / delSum >= 0.4) out.push({ level: 'info', key: 'waiting', params: { share: pct(Math.min(1, waitSum / delSum)) } });
  if (!out.some((i) => i.level === 'bad' || i.level === 'warn') && x.kpi.completed > 0) out.push({ level: 'good', key: 'all_good', params: { n: String(x.kpi.completed) } });
  const rank = { bad: 0, warn: 1, info: 2, good: 3 } as const;
  return out.sort((a, b) => rank[a.level] - rank[b.level]).slice(0, 4);
}

/** defaultBudget：订单没有自己的 budget_usd 时的预算（配置 maxOrderUsd） */
export function summarize(all: OrderData[], range: Range, nowMs = Date.now(), defaultBudget = 5) {
  const R = RANGE_MS[range];
  const from = nowMs - R;
  const within = (lo: number, hi: number) => all.filter((d) => {
    const t = ms(orderTime(d.order));
    return Number.isFinite(t) && t >= lo && t < hi;
  });
  const inRange = within(from, nowMs + 60_000);
  const prevRange = within(from - R, from);

  const kpi = kpisOf(inRange, nowMs);
  const prev = prevRange.length ? kpisOf(prevRange, from) : null;

  // 每日花费 + 完成单数（按 orderTime 的 UTC 日期归日；范围内每天都有一格）
  const daily = new Map<string, { cost: number; done: number }>();
  for (let t = Math.floor(from / 86_400_000) * 86_400_000; t <= nowMs; t += 86_400_000) daily.set(new Date(t).toISOString().slice(0, 10), { cost: 0, done: 0 });
  for (const d of inRange) {
    const k = day(orderTime(d.order));
    const cell = daily.get(k) ?? { cost: 0, done: 0 };
    cell.cost += num(d.order.cost_usd);
    if (isCompleted(d.order)) cell.done++;
    daily.set(k, cell);
  }

  // 按角色花费：厂长/工人取 order.json 账目；冷验证只取 cold-N 日志里的 result（无日志 = 无数据，不估算）
  let mgr = 0, wk = 0, cold = 0, coldKnown = false;
  for (const d of inRange) {
    mgr += num(d.order.manager?.cost_usd);
    wk += d.order.runs.reduce((a, r) => a + num(r.cost_usd), 0);
    for (const s of d.steps) if (s.role === 'cold' && s.cost_usd != null) { cold += s.cost_usd; coldKnown = true; }
  }

  // 各阶段耗时样本
  const samples: Record<string, number[]> = { triage: [], dispatch: [], worker: [], verify: [], reconcile: [] };
  for (const d of inRange) {
    for (const s of d.steps) {
      if (s.duration_ms == null) continue;
      if (s.role === 'manager') {
        const p = PHASE_OF_MANAGER[s.phase];
        if (p) samples[p].push(s.duration_ms);
      } else if (s.role === 'cold') samples.verify.push(s.duration_ms);
    }
    for (const r of d.order.runs) {
      const dur = ms(r.ended_at) - ms(r.started_at);
      if (Number.isFinite(dur) && dur >= 0) samples.worker.push(dur);
    }
  }

  const failures: Record<string, number> = {};
  for (const d of inRange) for (const [k, v] of Object.entries(classifyFailures(d.order))) failures[k] = (failures[k] ?? 0) + v;

  // 被拒工具调用（按审计记录自身时间落入范围）：明细 + 归类
  const denied = new Map<string, { tool: string; reason: string; count: number }>();
  const cats = new Map<string, { cat: string; count: number; tools: Set<string>; example: string; exampleCount: number }>();
  for (const d of inRange) {
    for (const a of d.audit) {
      if (a.ok !== false) continue;
      const t = ms(a.at);
      if (Number.isFinite(t) && (t < from || t > nowMs + 60_000)) continue;
      const key = `${a.tool}\u0000${a.reason}`;
      const cur = denied.get(key) ?? { tool: String(a.tool ?? '?'), reason: String(a.reason ?? ''), count: 0 };
      cur.count++;
      denied.set(key, cur);
    }
  }
  for (const v of denied.values()) {
    const cat = deniedCategory(v.reason);
    const c = cats.get(cat) ?? { cat, count: 0, tools: new Set<string>(), example: '', exampleCount: 0 };
    c.count += v.count;
    c.tools.add(v.tool);
    if (v.count > c.exampleCount) { c.example = v.reason; c.exampleCount = v.count; }
    cats.set(cat, c);
  }
  const deniedCats = [...cats.values()].sort((a, b) => b.count - a.count).map((c) => ({ cat: c.cat, count: c.count, tools: [...c.tools].sort(), example: c.example }));

  const orders = [...inRange]
    .sort((a, b) => orderTime(b.order).localeCompare(orderTime(a.order)))
    .slice(0, 100)
    .map((d) => {
      const o = d.order, completed = isCompleted(o);
      return {
        id: o.id, title: o.title, status: o.status, cost_usd: num(o.cost_usd), budget_usd: o.budget_usd ?? defaultBudget,
        created_at: o.created_at, at: orderTime(o), completed, attempts: o.runs.length, first_pass: completed && firstPassOf(o),
        delivery_ms: completed ? deliveryMs(o) : null, waiting_ms: waitingMs(o, nowMs),
      };
    });

  return {
    range,
    generated_at: new Date(nowMs).toISOString(),
    empty: inRange.length === 0,
    budget_usd: defaultBudget,
    kpi,
    kpi_prev: prev,
    daily: [...daily.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, v]) => ({ date, cost_usd: round6(v.cost), completed: v.done })),
    by_role: { manager: round6(mgr), worker: round6(wk), cold: coldKnown ? round6(cold) : null },
    phases: PHASES.map((p) => ({ phase: p, n: samples[p].length, p50_ms: percentile(samples[p], 50), p90_ms: percentile(samples[p], 90) })),
    failures: Object.entries(failures).map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count),
    denied_tools: [...denied.values()].sort((a, b) => b.count - a.count).slice(0, 10),
    denied_categories: deniedCats,
    insights: buildInsights({ kpi, prev, orders, failures, denied: deniedCats }),
    orders,
  };
}

// ======================= 文件读取层（mtime 缓存） =======================

interface CacheEntry<T> {
  mtimeMs: number;
  size: number;
  value: T;
}
const cache = new Map<string, CacheEntry<unknown>>();
/** 供单测证明缓存命中：真正读盘解析的次数 */
export const cacheStats = { parses: 0, hits: 0 };
export const clearCache = () => {
  cache.clear();
  cacheStats.parses = 0;
  cacheStats.hits = 0;
};

/** 按 mtime（+size）缓存解析结果；文件不存在 / 读不了返回 null，不抛错 */
export function readCached<T>(path: string, parse: (text: string) => T): T | null {
  let st;
  try {
    st = statSync(path);
  } catch {
    cache.delete(path);
    return null;
  }
  const hit = cache.get(path) as CacheEntry<T> | undefined;
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    cacheStats.hits++;
    return hit.value;
  }
  try {
    const value = parse(readFileSync(path, 'utf8'));
    cacheStats.parses++;
    cache.set(path, { mtimeMs: st.mtimeMs, size: st.size, value });
    return value;
  } catch {
    return null;
  }
}

const SAFE_ID = /^[\w-]+$/;

/** 读一单的全部步骤与审计记录。dir = 该单目录（data/orders/<id>）。缺日志/缺审计 = 空 */
export function loadOrderData(order: Order, dir: string): OrderData {
  const steps: TraceStep[] = [];
  const audit: AuditEntry[] = [];
  if (!SAFE_ID.test(order.id) || !existsSync(dir)) return { order, steps, audit };

  let files: string[] = [];
  try {
    files = readdirSync(dir);
  } catch {}
  const policies: PolicyFile[] = [];
  const auditByName = new Map<string, AuditEntry[]>();
  for (const name of files) {
    if (!/^policy-.*\.audit\.jsonl$/.test(name)) continue;
    const a = readCached(join(dir, name), parseAudit) ?? [];
    auditByName.set(name, a);
    audit.push(...a);
    const pn = parsePolicyName(name);
    if (pn) policies.push({ name, phase: pn.phase, ts: pn.ts, audit: a });
  }

  const logs = join(dir, 'logs');
  const mgr = readCached(join(logs, 'manager.jsonl'), parseLog);
  if (mgr) steps.push(...splitManagerRounds(mgr, policies));

  for (const r of order.runs) {
    const items = readCached(join(logs, `worker-${r.n}.jsonl`), parseLog);
    if (!items) continue;
    const events = items.flatMap((i) => (i.kind === 'event' ? [i.ev] : []));
    steps.push(buildStep('worker', `worker:${r.n}`, 'worker', r.started_at ?? null, events, auditByName.get(`policy-worker-${r.n}.audit.jsonl`) ?? null));
  }
  let logFiles: string[] = [];
  try {
    logFiles = readdirSync(logs);
  } catch {}
  for (const name of logFiles) {
    const m = name.match(/^cold-(\d+)\.jsonl$/);
    if (!m) continue;
    const items = readCached(join(logs, name), parseLog);
    if (!items) continue;
    const events = items.flatMap((i) => (i.kind === 'event' ? [i.ev] : []));
    const first = items.find((i) => i.kind === 'marker') as { at: string } | undefined;
    const ev = order.events.find((e) => e.type === 'cold_verify_start');
    steps.push(buildStep('cold', `cold:${m[1]}`, 'verify', first?.at ?? ev?.at ?? null, events, auditByName.get(`policy-cold-${m[1]}.audit.jsonl`) ?? null));
  }

  steps.sort((a, b) => (a.started_at ?? '￿').localeCompare(b.started_at ?? '￿'));
  return { order, steps, audit };
}

// ======================= API 处理函数 =======================

/** Dashboard 汇总。range 非法值回退默认 7d。单单读取出错不影响整体 */
export function handleDashboard(rangeRaw: unknown, orders: Order[], dirOf: (id: string) => string, nowMs = Date.now(), defaultBudget = 5): { code: number; body: unknown } {
  try {
    const range = parseRange(rangeRaw);
    const data: OrderData[] = orders.map((o) => {
      try {
        return loadOrderData(o, dirOf(o.id));
      } catch {
        return { order: o, steps: [], audit: [] };
      }
    });
    return { code: 200, body: summarize(data, range, nowMs, defaultBudget) };
  } catch (e) {
    // 汇总本身不应抛错；万一抛了也返回空结构而不是 500
    return { code: 200, body: { ...summarize([], parseRange(rangeRaw), nowMs, defaultBudget), error: (e as Error).message } };
  }
}

/** 单订单 Trace。单号不合法 400，不存在 404；缺日志返回 steps: [] */
export function handleTrace(id: string, order: Order | undefined, dirOf: (id: string) => string): { code: number; body: unknown } {
  if (!SAFE_ID.test(id)) return { code: 400, body: { error: '单号不合法' } };
  if (!order) return { code: 404, body: { error: '订单不存在' } };
  let d: OrderData;
  try {
    d = loadOrderData(order, dirOf(order.id));
  } catch {
    d = { order, steps: [], audit: [] };
  }
  return { code: 200, body: { id: order.id, title: order.title, empty: d.steps.length === 0, steps: d.steps } };
}
