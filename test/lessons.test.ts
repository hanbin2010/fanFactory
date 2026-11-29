import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applies, candidateScope, migrateScopes, sameRepo } from '../src/lessons.ts';
import type { Lesson } from '../src/types.ts';

const A = '/home/u/fan-factory';
const B = '/home/u/fan-factory/demo-repo';

const lesson = (over: Partial<Lesson> = {}): Lesson => ({
  id: 'L-1',
  status: 'approved',
  kind: 'rule',
  task_type: 'dev',
  audience: 'manager',
  trigger: 't',
  rule: 'r',
  evidence_orders: ['o1'],
  created_at: '2026-11-29T00:00:00Z',
  ...over,
});

test('通用教训对所有仓库生效；仅限仓库的只对那个仓库生效', () => {
  const all = lesson({ scope: 'all' });
  const onlyA = lesson({ scope: 'repo', repo: A });
  for (const repo of [A, B]) assert.equal(applies(all, { audience: 'manager', taskType: 'dev', repo }), true);
  assert.equal(applies(onlyA, { audience: 'manager', taskType: 'dev', repo: A }), true);
  assert.equal(applies(onlyA, { audience: 'manager', taskType: 'dev', repo: `${A}/` }), true, '尾斜杠视为同一仓库');
  assert.equal(applies(onlyA, { audience: 'manager', taskType: 'dev', repo: B }), false, '子目录里的另一个仓库不算');
});

test('原有筛选照旧：未签字、工位不符、任务类型不符都不注入', () => {
  const base = { audience: 'manager' as const, taskType: 'dev' as const, repo: A };
  assert.equal(applies(lesson({ scope: 'all', status: 'candidate' }), base), false);
  assert.equal(applies(lesson({ scope: 'all', audience: 'worker' }), base), false);
  assert.equal(applies(lesson({ scope: 'all', task_type: 'doc' }), base), false);
  assert.equal(applies(lesson({ scope: 'all', task_type: 'doc' }), { ...base, taskType: undefined }), true, '分诊时类型未定：全给');
});

test('候选范围：通用照旧；仓库专属锁定到本单仓库，不信厂长乱填的路径', () => {
  assert.deepEqual(candidateScope({ scope: 'all' }, A), { scope: 'all' });
  assert.deepEqual(candidateScope({ scope: 'repo' }, A), { scope: 'repo', repo: A });
  assert.deepEqual(candidateScope({ scope: 'repo', repo: '/etc' }, A, [A, B]), { scope: 'repo', repo: A });
  assert.deepEqual(candidateScope({ scope: 'repo', repo: B }, A, [A, B]), { scope: 'repo', repo: B });
  assert.deepEqual(candidateScope({}, A), { scope: 'repo', repo: A }, '没写 scope 时宁窄勿宽');
  assert.deepEqual(candidateScope({ scope: 'repo' }, undefined), { scope: 'all' });
});

test('迁移：旧教训按证据订单的仓库收窄，已有范围的不动', () => {
  const repos: Record<string, string> = { o1: A, o2: B };
  const ls = [lesson({ id: 'a', evidence_orders: ['missing', 'o1'] }), lesson({ id: 'b', evidence_orders: ['nope'] }), lesson({ id: 'c', scope: 'all', evidence_orders: ['o2'] })];
  assert.equal(migrateScopes(ls, (id) => repos[id]), true);
  assert.deepEqual([ls[0].scope, ls[0].repo], ['repo', A]);
  assert.deepEqual([ls[1].scope, ls[1].repo], ['all', undefined], '找不到仓库只能按通用');
  assert.deepEqual([ls[2].scope, ls[2].repo], ['all', undefined]);
  assert.equal(migrateScopes(ls, (id) => repos[id]), false, '再跑一次无改动');
  assert.equal(sameRepo(A, `${A}/`), true);
});
