import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tmp } from './helpers.ts';

// 必须在 import src 之前指向临时数据目录
const dataDir = tmp('ff-draft-');
process.env.FACTORY_DATA = dataDir;

const { loadConfig } = await import('../src/config.ts');
loadConfig();
const { store, orderDir } = await import('../src/store.ts');
const { userAction, tick } = await import('../src/scheduler.ts');

const init = { requirement: '测试需求', repo: '/tmp/none', important: false, title: '测试需求' };

test('草稿：status=DRAFT、task 为空，tick() 不唤醒厂长', () => {
  const o = store.create(init, { draft: true });
  assert.equal(o.status, 'DRAFT');
  assert.equal(o.task, null);
  tick();
  const after = store.get(o.id)!;
  assert.equal(after.status, 'DRAFT');
  assert.equal(after.task, null);
  assert.equal(after.manager.running, false);
  assert.equal(after.manager.started, false);
});

test('submit：DRAFT → NEW 并挂 triage task', async () => {
  const o = store.create(init, { draft: true });
  await userAction(o.id, 'submit', {});
  const after = store.get(o.id)!;
  assert.equal(after.status, 'NEW');
  assert.equal(after.task?.kind, 'triage');
  assert.ok(after.events.some((e) => e.type === 'submitted'));
});

test('非 DRAFT 调 submit 被拒', async () => {
  const o = store.create(init); // 普通下单：NEW
  await assert.rejects(() => userAction(o.id, 'submit', {}), /草稿/);
  assert.equal(store.get(o.id)!.status, 'NEW');
  // 已提交过的草稿再提交也被拒
  const d = store.create(init, { draft: true });
  await userAction(d.id, 'submit', {});
  await assert.rejects(() => userAction(d.id, 'submit', {}), /草稿/);
});

test('草稿落盘后重新加载仍存在', async () => {
  const o = store.create(init, { draft: true });
  const file = join(orderDir(o.id), 'order.json');
  assert.ok(existsSync(file));
  const onDisk = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(onDisk.status, 'DRAFT');
  assert.equal(onDisk.task, null);
  // 全新的 Store 实例（等价于重启服务）重新读盘
  const spec = '../src/store.ts?reload'; // 变量说明符：绕过 tsc 的静态解析，运行时得到独立模块实例
  const fresh = (await import(spec)) as typeof import('../src/store.ts');
  fresh.store.load();
  const re = fresh.store.get(o.id);
  assert.ok(re);
  assert.equal(re.status, 'DRAFT');
  assert.equal(re.task, null);
});

test('不带草稿标志：仍为 NEW 且挂 triage task', () => {
  const o = store.create(init);
  assert.equal(o.status, 'NEW');
  assert.equal(o.task?.kind, 'triage');
  assert.equal(o.events[0].msg, '下单：原始需求已收录');
});

test('草稿可取消（沿用 cancel）', async () => {
  const o = store.create(init, { draft: true });
  await userAction(o.id, 'cancel', {});
  assert.equal(store.get(o.id)!.status, 'CANCELLED');
});
