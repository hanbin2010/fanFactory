import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  buildInsights,
  buildStep,
  cacheStats,
  classifyFailures,
  clearCache,
  deniedCategory,
  handleDashboard,
  handleTrace,
  loadOrderData,
  parseAudit,
  parseLog,
  percentile,
  readCached,
  splitManagerRounds,
  summarize,
  type OrderData,
} from '../src/dashboard.ts';
import type { Order } from '../src/types.ts';
import { tmp } from './helpers.ts';

const NOW = Date.parse('2026-11-29T12:00:00Z');
const iso = (offsetH: number) => new Date(NOW + offsetH * 3_600_000).toISOString();

function mkOrder(id: string, over: Partial<Order> = {}): Order {
  return {
    id, created_at: iso(-10), updated_at: iso(-1), status: 'DONE', title: `单 ${id}`, requirement: 'r', repo: '/r', important: false,
    task: null, waiting: null, contract: { versions: [], phase: 'none' },
    manager: { session_id: 's', started: true, running: false, cost_usd: 0.5, failures: 0 },
    attempts: 0, instructions: [], runs: [], lesson_ids: [], cost_usd: 1, events: [], merge: { at: iso(-2), commit: 'abc' },
    ...over,
  } as Order;
}
const data = (order: Order, steps: OrderData['steps'] = [], audit: OrderData['audit'] = []): OrderData => ({ order, steps, audit });
const result = (cost: number, ms: number, turns = 3) => JSON.stringify({ type: 'result', subtype: 'success', total_cost_usd: cost, duration_ms: ms, num_turns: turns, usage: { input_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 30, output_tokens: 40 } });
const toolUse = (name: string, input: unknown) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } });

test('percentile：P50/P90（最近秩）、空数组、单元素', () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([5], 90), 5);
  const v = [10, 1, 2, 3, 4, 5, 6, 7, 8, 9];
  assert.equal(percentile(v, 50), 5);
  assert.equal(percentile(v, 90), 9);
  assert.equal(percentile(v, 100), 10);
});

test('parseLog / parseAudit 跳过损坏行，不抛错', () => {
  const items = parseLog(['{"type":"assistant"}', '{坏了', '', 'garbage', '### 2026-11-29T10:00:00.000Z claude new session=x cwd=/', result(1, 1000)].join('\n'));
  assert.deepEqual(items.map((i) => i.kind), ['event', 'marker', 'event']);
  assert.equal(parseAudit('{"tool":"Read","ok":true}\n{broken\n\n{"tool":"Bash","ok":false}').length, 2);
  assert.deepEqual(parseLog(''), []);
});

test('buildStep：token / 花费 / 耗时 / 轮数，工具调用对应审计放行与被拒', () => {
  const events = parseLog([toolUse('Read', { file_path: '/a' }), toolUse('Bash', { command: 'rm -rf /' }), toolUse('Glob', { pattern: '*' }), result(0.25, 5000, 4)].join('\n')).flatMap((i) => (i.kind === 'event' ? [i.ev] : []));
  const s = buildStep('worker', 'worker:1', 'worker', iso(-3), events, [
    { tool: 'Read', ok: true, reason: 'ok' },
    { tool: 'Bash', ok: false, reason: '工厂授权边界：命令不在白名单内' },
  ]);
  assert.deepEqual(s.tokens, { input: 10, cache_read: 20, cache_creation: 30, output: 40 });
  assert.equal(s.cost_usd, 0.25);
  assert.equal(s.duration_ms, 5000);
  assert.equal(s.num_turns, 4);
  assert.equal(s.tool_count, 3);
  assert.equal(s.denied_count, 1);
  assert.deepEqual(s.tool_calls.map((c) => [c.tool, c.ok, c.summary]), [['Read', true, '/a'], ['Bash', false, 'rm -rf /'], ['Glob', null, '*']]);
  assert.match(s.tool_calls[1].reason, /白名单/);
});

test('buildStep：没有 result 事件 → token/花费为 null（无数据，不估算）', () => {
  const s = buildStep('cold', 'cold:1', 'verify', null, [{ type: 'assistant', message: { content: [] } }], null);
  assert.equal(s.has_result, false);
  assert.equal(s.tokens, null);
  assert.equal(s.cost_usd, null);
});

test('splitManagerRounds：按 result 切轮，按时间戳对应 policy 文件；对不上的标 unknown', () => {
  const t1 = Date.parse(iso(-9)), t2 = Date.parse(iso(-8));
  const log = [
    `### ${new Date(t1 + 500).toISOString()} claude new session=a cwd=/`, toolUse('Read', { file_path: '/x' }), result(0.1, 1000),
    `### ${new Date(t2 + 500).toISOString()} claude new session=b cwd=/`, toolUse('Write', { file_path: '/y' }), result(0.2, 2000),
    `### ${iso(-1)} claude new session=c cwd=/`, result(0.3, 3000),
  ].join('\n');
  const steps = splitManagerRounds(parseLog(log), [
    { name: `policy-manager-triage-${t1}.audit.jsonl`, phase: 'triage', ts: t1, audit: [{ tool: 'Read', ok: true, reason: '' }] },
    { name: `policy-manager-dispatch-${t2}.audit.jsonl`, phase: 'dispatch', ts: t2, audit: [{ tool: 'Write', ok: false, reason: 'no' }] },
  ]);
  assert.deepEqual(steps.map((s) => s.phase), ['triage', 'dispatch', 'unknown']);
  assert.equal(steps[1].denied_count, 1);
  assert.equal(steps[2].tool_calls.length, 0);
  assert.equal(steps[0].cost_usd, 0.1);
});

test('一次通过率分母为 0 → null，不是 NaN；空数据返回 empty', () => {
  const s0 = summarize([], '7d', NOW);
  assert.equal(s0.empty, true);
  assert.equal(s0.kpi.first_pass_rate, null);
  assert.equal(s0.kpi.avg_cost_usd, null);
  assert.equal(s0.kpi.avg_delivery_ms, null);
  assert.equal(s0.kpi.completed, 0);
  assert.equal(s0.by_role.cold, null);
  assert.ok(s0.phases.every((p) => p.p50_ms === null));
  // 完成单但没有任何工人尝试：分母仍为 0
  const s1 = summarize([data(mkOrder('a'))], '7d', NOW);
  assert.equal(s1.kpi.completed, 1);
  assert.equal(s1.kpi.first_pass_rate, null);
  assert.ok(!JSON.stringify(s1).includes('NaN'));
});

test('summarize：KPI、每日、角色花费、阶段 P50/P90、失败分类、被拒工具（正常数据）', () => {
  const run = (n: number, outcome: string, h0: number, h1: number, cost: number) => ({ n, instruction_file: '', report_file: '', log_file: '', policy_file: '', profile: 'dev', session_id: '', started_at: iso(h0), heartbeat_at: iso(h1), deadline: iso(h1), ended_at: iso(h1), outcome, cost_usd: cost });
  const a = mkOrder('a', { cost_usd: 2, manager: { session_id: '', started: true, running: false, cost_usd: 1, failures: 0 }, runs: [run(1, 'DONE', -6, -5, 1)], created_at: iso(-10), merge: { at: iso(-4), commit: 'c' } });
  const b = mkOrder('b', {
    cost_usd: 4, manager: { session_id: '', started: true, running: false, cost_usd: 1, failures: 0 }, runs: [run(1, 'TIMEOUT', -8, -6, 1), run(2, 'DONE', -6, -5, 2)], created_at: iso(-12), merge: { at: iso(-2), commit: 'c' },
    events: [
      { at: iso(-11), type: 'waiting_user', by: 'scheduler', msg: '', data: { type: 'sign_contract' } },
      { at: iso(-10), type: 'signed', by: 'user', msg: '' },
      { at: iso(-9), type: 'manager_verify_result', by: 'manager', msg: '', data: { pass: false } },
      { at: iso(-8), type: 'merge_conflict', by: 'scheduler', msg: '' },
      { at: iso(-7), type: 'waiting_user', by: 'scheduler', msg: '', data: { budget: true } },
      { at: iso(-6), type: 'budget_added', by: 'user', msg: '' },
      { at: iso(-5), type: 'cold_verify', by: 'cold-verifier', msg: '', data: { pass: false } },
    ],
  });
  const old = mkOrder('old', { merge: { at: iso(-24 * 20), commit: 'c' }, updated_at: iso(-24 * 20), cost_usd: 9 });
  const aud = [
    { at: iso(-5), tool: 'Bash', ok: false, reason: 'R1' },
    { at: iso(-5), tool: 'Bash', ok: false, reason: 'R1' },
    { at: iso(-5), tool: 'Edit', ok: false, reason: 'R2' },
    { at: iso(-5), tool: 'Read', ok: true, reason: '' },
  ];
  const cold = buildStep('cold', 'cold:1', 'verify', iso(-5), [{ type: 'result', total_cost_usd: 0.5, duration_ms: 7000 }], null);
  const mgrStep = (phase: string, d: number) => buildStep('manager', `manager:${phase}`, phase, iso(-9), [{ type: 'result', duration_ms: d }], null);

  const s = summarize([data(a, [mgrStep('triage', 1000), mgrStep('verify', 4000)]), data(b, [mgrStep('triage', 3000), cold], aud), data(old)], '7d', NOW);
  assert.equal(s.kpi.completed, 2); // old 不在 7 天内
  assert.equal(s.kpi.total_cost_usd, 6);
  assert.equal(s.kpi.avg_cost_usd, 3);
  assert.equal(s.kpi.avg_delivery_ms, ((6 + 10) / 2) * 3_600_000); // a: -10→-4 = 6h；b: -12→-2 = 10h
  assert.deepEqual(s.kpi.first_pass, { passed: 1, total: 2 }); // a 一次过；b 第 2 次才过
  assert.equal(s.kpi.first_pass_rate, 0.5);
  assert.equal(s.kpi.waiting_ms, 3_600_000 * 2); // 两段：-11→-10、-7→-6，各 1h
  assert.equal(s.by_role.manager, 2);
  assert.equal(s.by_role.worker, 4);
  assert.equal(s.by_role.cold, 0.5);
  assert.equal(s.daily.reduce((x, d) => x + d.completed, 0), 2);
  assert.equal(s.daily.reduce((x, d) => x + d.cost_usd, 0), 6);
  const ph = Object.fromEntries(s.phases.map((p) => [p.phase, p]));
  assert.equal(ph.triage.p50_ms, 1000); // [1000,3000] 最近秩 P50 = 1000
  assert.equal(ph.triage.p90_ms, 3000);
  assert.equal(ph.verify.n, 2); // verify 厂长 + 冷验证
  assert.equal(ph.worker.n, 3);
  const f = Object.fromEntries(s.failures.map((x) => [x.type, x.count]));
  assert.deepEqual(f, { TIMEOUT: 1, VERIFY_FAILED: 2, MERGE_CONFLICT: 1, BUDGET: 1 });
  assert.deepEqual(s.denied_tools.map((d) => [d.tool, d.reason, d.count]), [['Bash', 'R1', 2], ['Edit', 'R2', 1]]);
  assert.equal(s.orders.length, 2);
});

test('时间范围过滤：24h / 7d / 30d', () => {
  const mk = (id: string, h: number) => data(mkOrder(id, { merge: { at: iso(h), commit: 'c' }, updated_at: iso(h) }));
  const all = [mk('h1', -1), mk('d3', -72), mk('d20', -24 * 20), mk('d40', -24 * 40)];
  assert.equal(summarize(all, '24h', NOW).kpi.completed, 1);
  assert.equal(summarize(all, '7d', NOW).kpi.completed, 2);
  assert.equal(summarize(all, '30d', NOW).kpi.completed, 3);
  assert.equal(summarize(all, '30d', NOW).daily.length >= 30, true);
});

test('classifyFailures：判据只认调度器实际写的事件', () => {
  const o = mkOrder('x', {
    runs: [{ n: 1, outcome: 'NO_REPORT' } as any, { n: 2, outcome: 'DONE' } as any],
    events: [
      { at: iso(-3), type: 'check_override_blocked', by: 'scheduler', msg: '' },
      { at: iso(-2), type: 'manager_verify_result', by: 'manager', msg: '', data: { pass: true } },
      { at: iso(-1), type: 'waiting_user', by: 'scheduler', msg: '', data: { type: 'final_accept' } },
    ],
  });
  assert.deepEqual(classifyFailures(o), { NO_REPORT: 1, VERIFY_FAILED: 1 });
});

// ---------- 文件读取层（临时目录夹具，不碰真实 data/orders） ----------

function fixture() {
  const root = tmp('ff-dash-');
  const dir = join(root, 'o1');
  mkdirSync(join(dir, 'logs'), { recursive: true });
  const t0 = Date.parse(iso(-9));
  writeFileSync(join(dir, `policy-manager-triage-${t0}.audit.jsonl`), JSON.stringify({ at: iso(-9), tool: 'Read', input: { file_path: '/a' }, ok: true, reason: '' }) + '\n');
  writeFileSync(join(dir, 'policy-worker-1.audit.jsonl'), JSON.stringify({ at: iso(-6), tool: 'Bash', input: { command: 'curl x' }, ok: false, reason: '工厂授权边界：命令不在白名单内' }) + '\n{坏行\n');
  writeFileSync(join(dir, 'logs', 'manager.jsonl'), [`### ${new Date(t0 + 300).toISOString()} claude new session=a cwd=/`, toolUse('Read', { file_path: '/a' }), '{坏行', result(0.4, 9000)].join('\n') + '\n');
  writeFileSync(join(dir, 'logs', 'worker-1.jsonl'), [toolUse('Bash', { command: 'curl x' }), result(0.6, 60_000, 7)].join('\n') + '\n');
  writeFileSync(join(dir, 'logs', 'cold-1.jsonl'), result(0.2, 4000) + '\n');
  const run = { n: 1, instruction_file: '', report_file: '', log_file: '', policy_file: '', profile: 'dev', session_id: '', started_at: iso(-6), heartbeat_at: iso(-5), deadline: iso(-5), ended_at: iso(-5), outcome: 'DONE', cost_usd: 0.6 };
  const order = mkOrder('o1', { runs: [run], cost_usd: 1.2 });
  return { root, dir, order };
}

test('loadOrderData：厂长/工人/冷验证三类步骤按时间排序，审计对应放行与被拒', () => {
  clearCache();
  const { dir, order } = fixture();
  const d = loadOrderData(order, dir);
  assert.deepEqual(d.steps.map((s) => s.role), ['manager', 'worker', 'cold']);
  assert.equal(d.steps[0].phase, 'triage');
  assert.equal(d.steps[1].denied_count, 1);
  assert.equal(d.steps[1].tool_calls[0].ok, false);
  assert.equal(d.steps[2].cost_usd, 0.2);
  assert.equal(d.audit.length, 2); // 审计里的坏行被跳过
});

test('缺日志 / 缺审计 / 目录不存在：返回空步骤，不报错', () => {
  clearCache();
  const root = tmp('ff-dash-');
  const order = mkOrder('o2');
  assert.deepEqual(loadOrderData(order, join(root, 'nope')).steps, []);
  mkdirSync(join(root, 'o2'));
  assert.deepEqual(loadOrderData(order, join(root, 'o2')), { order, steps: [], audit: [] });
  // 有日志但没审计文件：工具调用裁决为 null（无审计记录）
  mkdirSync(join(root, 'o2', 'logs'));
  writeFileSync(join(root, 'o2', 'logs', 'worker-1.jsonl'), toolUse('Read', { file_path: '/a' }) + '\n');
  const run = { n: 1, started_at: iso(-3) } as any;
  const d = loadOrderData({ ...order, runs: [run] }, join(root, 'o2'));
  assert.equal(d.steps[0].tool_calls[0].ok, null);
  // 不合法单号：直接空
  assert.deepEqual(loadOrderData({ ...order, id: '../etc' }, join(root, 'o2')).steps, []);
});

test('mtime 缓存：mtime 未变不重新读取解析，变了才重读', () => {
  clearCache();
  const root = tmp('ff-dash-');
  const f = join(root, 'a.jsonl');
  writeFileSync(f, '{"type":"result"}\n');
  const t = new Date('2026-01-01T00:00:00Z');
  utimesSync(f, t, t);
  assert.equal(readCached(f, parseLog)?.length, 1);
  assert.equal(readCached(f, parseLog)?.length, 1);
  assert.equal(readCached(f, parseLog)?.length, 1);
  assert.deepEqual({ ...cacheStats }, { parses: 1, hits: 2 });
  // 追加内容并显式改 mtime → 重新解析
  appendFileSync(f, '{"type":"assistant"}\n');
  const t2 = new Date('2026-01-02T00:00:00Z');
  utimesSync(f, t2, t2);
  assert.equal(readCached(f, parseLog)?.length, 2);
  assert.equal(cacheStats.parses, 2);
  // 文件消失 → null，不抛错
  assert.equal(readCached(join(root, 'missing.jsonl'), parseLog), null);
});

test('handleDashboard / handleTrace：API 返回结构；非法 range 回退；缺日志不 500；单号校验', () => {
  clearCache();
  const { root, order } = fixture();
  const ghost = mkOrder('ghost'); // 没有目录
  const dirOf = (id: string) => join(root, id);
  const r = handleDashboard('bogus', [order, ghost], dirOf, NOW);
  assert.equal(r.code, 200);
  const body = r.body as ReturnType<typeof summarize>;
  assert.equal(body.range, '7d');
  assert.equal(body.kpi.completed, 2);
  assert.equal(body.by_role.cold, 0.2);
  assert.deepEqual(body.denied_tools.map((x) => [x.tool, x.count]), [['Bash', 1]]);
  assert.equal(handleDashboard('24h', [], dirOf, NOW).code, 200);
  assert.equal((handleDashboard(undefined, [], dirOf, NOW).body as any).empty, true);

  const tr = handleTrace('o1', order, dirOf);
  assert.equal(tr.code, 200);
  assert.equal((tr.body as any).steps.length, 3);
  const none = handleTrace('ghost', ghost, dirOf);
  assert.equal(none.code, 200);
  assert.deepEqual((none.body as any).steps, []);
  assert.equal((none.body as any).empty, true);
  assert.equal(handleTrace('nope', undefined, dirOf).code, 404);
  assert.equal(handleTrace('../../etc/passwd', undefined, dirOf).code, 400);
  // 把一份真实形状的返回打出来，供报告引用
  if (process.env.DASH_SAMPLE) {
    console.log(JSON.stringify({ dashboard: { kpi: body.kpi, by_role: body.by_role, failures: body.failures, denied_tools: body.denied_tools, phases: body.phases.filter((p) => p.n) }, trace: (tr.body as any).steps.map((s: any) => ({ role: s.role, phase: s.phase, duration_ms: s.duration_ms, num_turns: s.num_turns, tokens: s.tokens, cost_usd: s.cost_usd, tool_count: s.tool_count, denied_count: s.denied_count, first_call: s.tool_calls[0] })) }, null, 1));
  }
});

// ---------- 总览改版：上一期对比 / 每单等待与交付 / 被拒归类 / 一句话结论 ----------

test('summarize：上一期 KPI（同长度前一段）、每单 budget/等待/交付/一次通过、被拒归类', () => {
  const cur = mkOrder('c1', { created_at: iso(-30), merge: { at: iso(-20), commit: 'a' }, cost_usd: 8, budget_usd: 6,
    runs: [{ n: 1, outcome: 'DONE' } as any],
    events: [{ at: iso(-29), type: 'waiting_user', by: 'scheduler', msg: '' }, { at: iso(-28), type: 'approved', by: 'user', msg: '' }] as any });
  const old = mkOrder('p1', { created_at: iso(-200), merge: { at: iso(-190), commit: 'b' }, cost_usd: 2 }); // 落在上一期（7d 前的 7 天内）
  const audit = [
    { at: iso(-25), tool: 'Bash', ok: false, reason: '工厂授权边界：Bash 只允许单条简单命令（不许 ; && || | 重定向 子命令替换 后台）。' },
    { at: iso(-25), tool: 'Bash', ok: false, reason: '工厂授权边界：命令不在白名单内。允许的命令前缀：ls' },
    { at: iso(-25), tool: 'Edit', ok: false, reason: '工厂授权边界：不允许写 /x。可写：/y' },
    { at: iso(-25), tool: 'Edit', ok: false, reason: '工厂授权边界：不允许写 /z。可写：/y' },
  ];
  const s = summarize([data(cur, [], audit), data(old)], '7d', NOW, 5);
  assert.equal(s.kpi.completed, 1);
  assert.ok(s.kpi_prev);
  assert.equal(s.kpi_prev!.completed, 1);
  assert.equal(s.kpi_prev!.total_cost_usd, 2);
  assert.equal(s.budget_usd, 5);
  const row = s.orders[0];
  assert.equal(row.budget_usd, 6); // 订单自己的预算优先
  assert.equal(row.waiting_ms, 3_600_000);
  assert.equal(row.delivery_ms, 10 * 3_600_000);
  assert.equal(row.first_pass, true);
  assert.deepEqual(s.denied_categories.map((c) => [c.cat, c.count]), [['write_scope', 2], ['compound', 1], ['bash_whitelist', 1]]);
  assert.deepEqual(s.denied_categories[0].tools, ['Edit']);
  assert.equal(s.insights[0].key, 'over_budget'); // $8 > $6
  // 上一期没有数据 → kpi_prev 为 null
  assert.equal(summarize([data(cur)], '7d', NOW).kpi_prev, null);
});

test('deniedCategory：按 hook.ts 文案归类', () => {
  assert.equal(deniedCategory('工厂授权边界：Bash 只允许单条简单命令（不许 ; && || | 重定向 子命令替换 后台）。请拆成单条命令分别执行。'), 'compound');
  assert.equal(deniedCategory('工厂授权边界：命令不在白名单内。允许的命令前缀：git log'), 'bash_whitelist');
  assert.equal(deniedCategory('工厂授权边界：/a/.git 属于禁止修改的范围（不许动的模块/工单 JSON/.git）'), 'write_scope');
  assert.equal(deniedCategory('工厂授权边界：不允许读取 /etc/passwd（只读范围：/w）'), 'read_scope');
  assert.equal(deniedCategory('工厂授权边界：工具 Task 不在本工位白名单内'), 'tool');
  assert.equal(deniedCategory('随便什么'), 'other');
});

test('buildInsights：各条规则的触发与排序，最多 4 条；无问题时给 all_good', () => {
  const kpi = { completed: 4, total_cost_usd: 20, avg_cost_usd: 5, avg_delivery_ms: 1000, first_pass_rate: 0.5, first_pass: { passed: 2, total: 4 }, waiting_ms: 0 };
  const orders = [
    { id: 'a', cost_usd: 12, budget_usd: 5, completed: true, delivery_ms: 1000, waiting_ms: 600 },
    { id: 'b', cost_usd: 8, budget_usd: 5, completed: true, delivery_ms: 1000, waiting_ms: 600 },
    { id: 'w', cost_usd: 0.1, budget_usd: 5, completed: false, delivery_ms: null, waiting_ms: 99_999 }, // 未完成单不计入等待占比
  ];
  const ins = buildInsights({ kpi, prev: { ...kpi, avg_cost_usd: 2 }, orders, failures: { VERIFY_FAILED: 2 }, denied: [{ cat: 'compound', count: 8 }, { cat: 'tool', count: 2 }] });
  assert.deepEqual(ins.map((i) => i.key), ['over_budget_n', 'rework', 'cost_up', 'denied']);
  assert.deepEqual(ins[0].params, { id: 'a', cost: '$12.00', x: '2.4', share: '60%', n: '2' });
  assert.equal(ins[2].params.pct, '150%');
  assert.equal(ins[3].params.cat, 'compound');
  const ok = buildInsights({ kpi: { ...kpi, first_pass_rate: 1, first_pass: { passed: 4, total: 4 } }, prev: { ...kpi, avg_cost_usd: 8 }, orders: [{ id: 'x', cost_usd: 1, budget_usd: 5, completed: true, delivery_ms: 1000, waiting_ms: 500 }], failures: {}, denied: [] });
  assert.deepEqual(ok.map((i) => [i.level, i.key]), [['info', 'waiting'], ['good', 'cost_down'], ['good', 'all_good']]);
  assert.equal(ok[0].params.share, '50%');
});
