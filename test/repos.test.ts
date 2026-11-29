// 下单页仓库清单：store 读写 / handleRepos（添加校验、幂等、defaultRepo 不可删）
// 必须在 import 业务模块之前把数据目录指到临时目录（不碰真实 data/）
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeRepo, tmp } from './helpers.ts';

const DATA = tmp('ff-data-');
process.env.FACTORY_DATA = DATA;

const { handleRepos } = await import('../src/server.ts');
const { store } = await import('../src/store.ts');

const root = tmp('ff-root-');
const { repo: defaultRepo } = makeRepo(join(root, 'a'));
const { repo: other } = makeRepo(join(root, 'b'));
const reposFile = join(DATA, 'repos.json');

test('清单读写：文件不存在为空；保存后落盘并可读回', () => {
  assert.deepEqual(store.repos(), []);
  assert.equal(existsSync(reposFile), false);
  store.saveRepos(['/x/y']);
  assert.deepEqual(JSON.parse(readFileSync(reposFile, 'utf8')), { repos: ['/x/y'] });
  assert.deepEqual(store.repos(), ['/x/y']);
  store.saveRepos([]);
});

test('清单文件损坏时按空清单处理', () => {
  mkdirSync(DATA, { recursive: true });
  writeFileSync(reposFile, '{not json');
  assert.deepEqual(store.repos(), []);
  store.saveRepos([]);
});

test('GET 返回 defaultRepo + 清单', async () => {
  const r = await handleRepos('GET', undefined, defaultRepo);
  assert.equal(r.code, 200);
  assert.deepEqual(r.body, { defaultRepo, repos: [] });
});

test('POST 添加合法仓库（去首尾空格），重复添加幂等', async () => {
  const r1 = await handleRepos('POST', `  ${other}  `, defaultRepo);
  assert.equal(r1.code, 200);
  assert.deepEqual((r1.body as any).repos, [other]);
  const r2 = await handleRepos('POST', other, defaultRepo);
  assert.equal(r2.code, 200);
  assert.deepEqual(store.repos(), [other]);
  assert.deepEqual(JSON.parse(readFileSync(reposFile, 'utf8')), { repos: [other] });
});

test('POST 添加 defaultRepo 不产生重复项', async () => {
  const r = await handleRepos('POST', defaultRepo, defaultRepo);
  assert.equal(r.code, 200);
  assert.deepEqual(store.repos(), [other]);
});

test('POST 非法路径被拒（不存在 / 不是 git 仓库 / 空），清单不变', async () => {
  const notRepo = join(root, 'plain');
  mkdirSync(notRepo, { recursive: true });
  for (const bad of [join(root, 'nope'), notRepo, '', '   ', undefined]) {
    const r = await handleRepos('POST', bad, defaultRepo);
    assert.equal(r.code, 400, String(bad));
    assert.ok((r.body as any).error);
  }
  assert.deepEqual(store.repos(), [other]);
});

test('DELETE：defaultRepo 不可删；清单项可删；不存在的幂等', async () => {
  const d = await handleRepos('DELETE', defaultRepo, defaultRepo);
  assert.equal(d.code, 400);
  assert.deepEqual((await handleRepos('GET', undefined, defaultRepo)).body, { defaultRepo, repos: [other] });

  const r = await handleRepos('DELETE', other, defaultRepo);
  assert.equal(r.code, 200);
  assert.deepEqual(store.repos(), []);
  const again = await handleRepos('DELETE', other, defaultRepo);
  assert.equal(again.code, 200);
  assert.equal((await handleRepos('DELETE', '', defaultRepo)).code, 400);
});
