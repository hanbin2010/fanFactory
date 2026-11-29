// 「工厂预览自己」：FACTORY_DATA / FACTORY_PORT / FACTORY_NO_SCHEDULER 启动 worktree 里的面板，
// 不写真实 data/、不占 8787、不起调度器；并验证面板 SIGTERM 时回收所有预览（含「预览自己」这条建议的 preview.cmd）。
import { spawn, type ChildProcess } from 'node:child_process';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { findFreePortForTest, groupAlive, makeRepo, portFree, tmp, waitFor } from './helpers.ts';

const ROOT = resolve(import.meta.dirname, '..');
const REAL_DATA = join(ROOT, 'data');
const realDataBefore = existsSync(REAL_DATA) ? readdirSync(REAL_DATA).sort().join(',') : null;

const children: ChildProcess[] = [];
after(() => {
  for (const c of children) {
    try {
      process.kill(-c.pid!, 'SIGKILL');
    } catch {}
  }
});

function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH, HOME: process.env.HOME, ...extra };
}

function startPanel(env: Record<string, string>) {
  const child = spawn(process.execPath, ['src/main.ts'], { cwd: ROOT, env: cleanEnv(env), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let out = '';
  child.stdout!.on('data', (c) => (out += c));
  child.stderr!.on('data', (c) => (out += c));
  return { child, output: () => out };
}

async function http200(port: number, path = '/'): Promise<number> {
  try {
    return (await fetch(`http://127.0.0.1:${port}${path}`)).status;
  } catch {
    return 0;
  }
}

test('FACTORY_NO_SCHEDULER=1 但没给 FACTORY_DATA：拒绝启动（不碰真实 data/）', async () => {
  const child = spawn(process.execPath, ['src/main.ts'], { cwd: ROOT, env: cleanEnv({ FACTORY_NO_SCHEDULER: '1', FACTORY_PORT: String(await findFreePortForTest()) }), stdio: 'pipe' });
  const code = await new Promise((r) => child.on('exit', r));
  assert.equal(code, 2);
  assert.equal(existsSync(REAL_DATA) ? readdirSync(REAL_DATA).sort().join(',') : null, realDataBefore);
});

test('验收 7：工厂预览自己——HTTP 200、只写临时数据目录、不启调度器、不占 8787', async () => {
  const data = tmp('ff-self-data-');
  const port = await findFreePortForTest();
  const { child, output } = startPanel({ FACTORY_DATA: data, FACTORY_PORT: String(port), FACTORY_HOST: '127.0.0.1', FACTORY_NO_SCHEDULER: '1' });
  assert.equal(await waitFor(async () => (await http200(port)) === 200, 10000, 100), true, output());
  assert.equal(await http200(port, '/api/status'), 200);
  const out = output();
  assert.match(out, new RegExp(`面板 http://127\\.0\\.0\\.1:${port}`));
  assert.match(out, /调度器已禁用/);
  assert.doesNotMatch(out, /8787/);
  // 数据写在 FACTORY_DATA 下，真实 data/ 没有被创建或改动
  assert.ok(existsSync(join(data, 'config.json')));
  assert.equal(JSON.parse(readFileSync(join(data, 'config.json'), 'utf8')).port, 8787, '覆盖值不应写回 config.json');
  assert.equal(existsSync(REAL_DATA) ? readdirSync(REAL_DATA).sort().join(',') : null, realDataBefore);
  process.kill(-child.pid!, 'SIGTERM');
  await new Promise((r) => child.on('exit', r));
  assert.equal(await waitFor(() => portFree(port)), true);
  console.log(`[手测证据] 面板输出：\n${out.trim()}\nGET / -> 200；GET /api/status -> 200；真实 data/ 未变（${realDataBefore ?? '不存在'}）`);
});

test('面板 SIGTERM 时回收全部预览（preview.cmd 即建议片段：预览工厂自己）', async () => {
  const data = tmp('ff-outer-data-');
  process.env.FACTORY_DATA = data; // 仅用于在本进程里往 outer 的数据目录播种一张订单
  const { store, now } = await import('../src/store.ts');
  const cmd = `FACTORY_DATA=$PREVIEW_DATA FACTORY_PORT=$PORT FACTORY_HOST=$HOST FACTORY_NO_SCHEDULER=1 '${process.execPath}' src/main.ts`;
  const { repo } = makeRepo(tmp(), { factoryJson: { preview: { cmd, readyPath: '/' } } });
  const o = store.create({ requirement: 'r', repo, important: false, title: 't' });
  store.update(o.id, (x) => {
    x.status = 'WAITING_USER';
    x.waiting = { type: 'final_accept', since: now() };
    x.git = { branch: 'factory/zz', worktree: ROOT, base: 'x' };
  });

  const outerPort = await findFreePortForTest();
  const { child, output } = startPanel({ FACTORY_DATA: data, FACTORY_PORT: String(outerPort), FACTORY_HOST: '127.0.0.1', FACTORY_NO_SCHEDULER: '1' });
  assert.equal(await waitFor(async () => (await http200(outerPort)) === 200, 10000, 100), true, output());

  const res = await fetch(`http://127.0.0.1:${outerPort}/api/orders/${o.id}/preview`, { method: 'POST', headers: { host: `factory.example:${outerPort}` } });
  const body: any = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.preview.running, true);
  const innerPort: number = body.preview.port;
  assert.notEqual(innerPort, outerPort);
  assert.notEqual(innerPort, 8787);
  assert.equal(await http200(innerPort), 200, '预览出来的工厂应能返回 200');
  assert.equal(await portFree(innerPort), false);

  process.kill(child.pid!, 'SIGTERM');
  await new Promise((r) => child.on('exit', r));
  assert.equal(await waitFor(() => portFree(innerPort), 5000), true, 'SIGTERM 后预览端口应释放');
  assert.equal(await http200(innerPort), 0);
  assert.equal(existsSync(REAL_DATA) ? readdirSync(REAL_DATA).sort().join(',') : null, realDataBefore);
  void groupAlive;
});
