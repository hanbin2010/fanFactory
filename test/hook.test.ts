import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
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

test('契约关卡：验收/范围外为空不许签', () => {
  const empty = '# 交付契约\n## 目标\n把 X 做成 Y\n## 范围外（明确不做什么）\n-\n## 验收（可观察、可测）\n- 通过条件：\n- 反例：\n';
  const r = contractGate(empty, 'delivery');
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((x) => x.includes('范围外')));
  assert.ok(r.problems.some((x) => x.includes('验收')));
  const full = '# 交付契约\n## 目标\n把 X 做成 Y\n## 范围外\n- 不改 Z 模块\n## 验收\n- 通过条件：node --test 全绿且新增用例覆盖 Y\n';
  assert.equal(contractGate(full, 'delivery').ok, true);
  const probe = '## 要弄清的问题\n1. 为什么慢\n## 时间盒\n__ 分钟\n## 验收（探针本身的验收）\n- 地图按时交付\n';
  assert.ok(contractGate(probe, 'probe').problems.some((x) => x.includes('时间盒')));
});
