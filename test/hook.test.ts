import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { decide } from '../src/hook.ts';
import { contractGate } from '../src/checks.ts';
import type { Policy } from '../src/policy.ts';

const root = mkdtempSync(join(tmpdir(), 'ff-'));
const wt = join(root, 'wt');
const od = join(root, 'order');
mkdirSync(join(wt, 'src'), { recursive: true });
mkdirSync(join(wt, 'secret'), { recursive: true });
mkdirSync(od, { recursive: true });
writeFileSync(join(od, 'order.json'), '{}');
const p: Policy = {
  role: 'worker:dev',
  readRoots: [wt, od],
  writeRoots: [wt],
  writeFiles: [join(od, 'report-1.md')],
  denyWrite: [join(wt, '.git'), join(wt, 'secret'), join(od, 'order.json')],
  bashPrefixes: ['git diff', 'node --test'],
  tools: [],
};

test('读：范围内放行，范围外拒绝', () => {
  assert.equal(decide(p, 'Read', { file_path: join(wt, 'src/a.js') }, wt)[0], true);
  assert.equal(decide(p, 'Read', { file_path: '/etc/passwd' }, wt)[0], false);
  assert.equal(decide(p, 'Grep', { pattern: 'x' }, wt)[0], true);
  assert.equal(decide(p, 'Glob', { pattern: '/home/**' }, wt)[0], false);
});

test('写：worktree 内放行；不许动的模块、工单 JSON、.git 拒绝', () => {
  assert.equal(decide(p, 'Write', { file_path: join(wt, 'src/new.js') }, wt)[0], true);
  assert.equal(decide(p, 'Edit', { file_path: 'src/rel.js' }, wt)[0], true);
  assert.equal(decide(p, 'Write', { file_path: join(od, 'report-1.md') }, wt)[0], true);
  assert.equal(decide(p, 'Write', { file_path: join(wt, 'secret/k.js') }, wt)[0], false);
  assert.equal(decide(p, 'Write', { file_path: join(od, 'order.json') }, wt)[0], false);
  assert.equal(decide(p, 'Write', { file_path: join(wt, '.git/config') }, wt)[0], false);
  assert.equal(decide(p, 'Write', { file_path: join(wt, '../order/x.md') }, wt)[0], false);
});

test('Bash：只放行白名单前缀的单条命令', () => {
  assert.equal(decide(p, 'Bash', { command: 'node --test' }, wt)[0], true);
  assert.equal(decide(p, 'Bash', { command: 'node --test 2>&1' }, wt)[0], true);
  assert.equal(decide(p, 'Bash', { command: 'node --test && rm -rf /' }, wt)[0], false);
  assert.equal(decide(p, 'Bash', { command: 'node -e "1"' }, wt)[0], false);
  assert.equal(decide(p, 'Bash', { command: 'git diff > x' }, wt)[0], false);
  assert.equal(decide(p, 'Bash', { command: 'curl http://x' }, wt)[0], false);
});

test('其他工具默认拒绝；StructuredOutput 始终放行', () => {
  assert.equal(decide(p, 'Agent', {}, wt)[0], false);
  assert.equal(decide(p, 'WebFetch', { url: 'http://x' }, wt)[0], false);
  assert.equal(decide(p, 'mcp__x__y', {}, wt)[0], false);
  assert.equal(decide(p, 'StructuredOutput', {}, wt)[0], true);
});

const PAGE = '## 签字页\n- 目标：把 X 做成 Y\n- 不做：不改 Z 模块\n- 需要你拍板的取舍：无\n- 厂长做的假设：无\n- 怎么算完成：node --test 全绿\n- 风险：低（只改一个函数）\n';

test('契约关卡：验收/范围外为空不许签', () => {
  const empty = '# 交付契约\n' + PAGE + '# 附件\n## 目标\n把 X 做成 Y\n## 范围外（明确不做什么）\n-\n## 验收（可观察、可测）\n- 通过条件：\n- 反例：\n';
  const r = contractGate(empty, 'delivery');
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((x) => x.includes('范围外')));
  assert.ok(r.problems.some((x) => x.includes('验收')));
  const full = '# 交付契约\n' + PAGE + '# 附件\n## 目标\n把 X 做成 Y\n## 范围外\n- 不改 Z 模块\n## 验收\n- 通过条件：node --test 全绿且新增用例覆盖 Y\n';
  assert.deepEqual(contractGate(full, 'delivery').problems, []);
  const probe = PAGE + '## 要弄清的问题\n1. 为什么慢\n## 时间盒\n__ 分钟\n## 验收（探针本身的验收）\n- 地图按时交付\n';
  assert.ok(contractGate(probe, 'probe').problems.some((x) => x.includes('时间盒')));
});

test('签字页：缺项、占位符、风险未分级、篇幅超限都拦下', () => {
  const body = '# 附件\n## 目标\n把 X 做成 Y\n## 范围外\n- 不改 Z 模块\n## 验收\n- 通过条件：node --test 全绿\n';
  const p = (page: string) => contractGate('# 交付契约\n' + page + body, 'delivery').problems;
  assert.ok(p('').some((x) => x.includes('缺少「签字页」')));
  assert.ok(p(PAGE.replace('- 厂长做的假设：无\n', '')).some((x) => x.includes('厂长做的假设')));
  assert.ok(p(PAGE.replace('需要你拍板的取舍：无', '需要你拍板的取舍：')).some((x) => x.includes('为空')));
  assert.ok(p(PAGE.replace('目标：把 X 做成 Y', '目标：<一句话>')).some((x) => x.includes('占位符')));
  assert.ok(p(PAGE.replace('风险：低（只改一个函数）', '风险：不大')).some((x) => x.includes('低/中/高')));
  assert.ok(p(PAGE + Array.from({ length: 8 }, (_, i) => `- 补充 ${i}：xxxx`).join('\n') + '\n').some((x) => x.includes('太长')));
});

test('模板原样（未填写）过不了关卡', () => {
  for (const [f, kind] of [['A-probe.md', 'probe'], ['B-delivery.md', 'delivery'], ['C-small.md', 'small']] as const) {
    const text = readFileSync(new URL(`../factory/templates/${f}`, import.meta.url), 'utf8');
    assert.equal(contractGate(text, kind).ok, false, f);
  }
});

test('关卡按节名开头匹配：标题里出现「目标」等词不会被误认成那一节', () => {
  const text = '# 交付契约：支持任意目标仓库的验收范围外配置\n' + PAGE + '# 附件\n## 1. 目标（一句话）\n让工厂支持任意仓库\n## 范围外\n- 不改调度器\n## 验收（可观察、可测）\n- 通过条件：npm test 全绿\n';
  assert.deepEqual(contractGate(text, 'delivery').problems, []);
  // 真正的「目标」节为空时，不能被标题里的「目标」蒙混过去
  const emptyGoal = text.replace('让工厂支持任意仓库\n', '');
  assert.ok(contractGate(emptyGoal, 'delivery').problems.some((x) => x.includes('「目标」为空')));
});
