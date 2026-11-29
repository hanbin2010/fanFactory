// 终验预览：配置解析 / 端口 / 起停回收 / 超时 / 并发 / detail() / 接口 / 调度器回收挂点
// 必须在 import 业务模块之前把数据目录指到临时目录（不碰真实 data/）
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { groupAlive, makeRepo, portFree, sleep, tmp, waitFor, writeProbe } from './helpers.ts';

const DATA = tmp('ff-data-');
process.env.FACTORY_DATA = DATA;
process.env.FF_TEST_SECRET = 'top-secret-token';

const { parsePreview, repoConfig, previewConfig } = await import('../src/policy.ts');
const pv = await import('../src/preview.ts');
const { detail, handlePreview, hostnameOf } = await import('../src/server.ts');
const { store, now } = await import('../src/store.ts');
const { userAction } = await import('../src/scheduler.ts');
const { loadConfig, applyEnvOverrides } = await import('../src/config.ts');

const root = tmp('ff-root-');
const probeCmd = writeProbe(root);
const defaults = { ...pv.previewSettings };

after(async () => {
  await pv.stopAllPreviews(500);
  Object.assign(pv.previewSettings, defaults);
});

function finalOrder(repo: string, worktree: string, branch: string) {
  const o = store.create({ requirement: 'r', repo, important: false, title: 't' });
  store.update(o.id, (x) => {
    x.status = 'WAITING_USER';
    x.waiting = { type: 'final_accept', since: now() };
    x.git = { branch, worktree, base: 'x' };
  });
  return store.get(o.id)!;
}

function wtDir(name: string) {
  const d = join(root, name);
  mkdirSync(d, { recursive: true });
  return d;
}

test('配置：默认值未被改动（并发 2 / 30 分钟 / 127.0.0.1）', () => {
  assert.equal(defaults.maxConcurrent, 2);
  assert.equal(defaults.idleMs, 30 * 60_000);
  assert.equal(loadConfig().previewHost, '127.0.0.1');
});

test('配置：FACTORY_PORT / FACTORY_HOST 覆盖，非法端口报错', () => {
  const base = loadConfig();
  assert.equal(applyEnvOverrides(base, { FACTORY_PORT: '45123', FACTORY_HOST: '127.0.0.1' }).port, 45123);
  assert.equal(applyEnvOverrides(base, {}).port, base.port);
  assert.throws(() => applyEnvOverrides(base, { FACTORY_PORT: 'abc' }), /FACTORY_PORT/);
  assert.throws(() => applyEnvOverrides(base, { FACTORY_PORT: '70000' }), /FACTORY_PORT/);
});

test('解析：合法 / 缺省 / 非法 preview', () => {
  assert.deepEqual(parsePreview({ cmd: ' npm start ' }), { cmd: 'npm start', readyPath: '/' });
  assert.deepEqual(parsePreview({ cmd: 'x', readyPath: '/health' }), { cmd: 'x', readyPath: '/health' });
  assert.equal(parsePreview(undefined), undefined);
  assert.throws(() => parsePreview('npm start'), /对象/);
  assert.throws(() => parsePreview([]), /对象/);
  assert.throws(() => parsePreview({}), /cmd/);
  assert.throws(() => parsePreview({ cmd: '  ' }), /cmd/);
  assert.throws(() => parsePreview({ cmd: 1 }), /cmd/);
  assert.throws(() => parsePreview({ cmd: 'x', readyPath: 'health' }), /readyPath/);
  assert.throws(() => parsePreview({ cmd: 'x', readyPath: '/a b' }), /readyPath/);
});

test('解析：repoConfig 遇到非法 preview 只记 previewError，不抛；其余字段不受影响', () => {
  const a = makeRepo(tmp(), { factoryJson: { checks: ['node --test'], preview: { cmd: 5 } } }).repo;
  const rc = repoConfig(a);
  assert.deepEqual(rc.checks, ['node --test']);
  assert.equal(rc.preview, undefined);
  assert.match(rc.previewError!, /cmd/);
  const b = makeRepo(tmp(), { factoryJson: { checks: ['x'] } }).repo;
  assert.equal(repoConfig(b).preview, undefined);
  assert.equal(repoConfig(b).previewError, undefined);
  const c = makeRepo(tmp(), { factoryJson: { preview: { cmd: 'ok', readyPath: '/r' } } }).repo;
  assert.deepEqual(repoConfig(c).preview, { cmd: 'ok', readyPath: '/r' });
  // 无 .factory.json
  assert.deepEqual(previewConfig(makeRepo(tmp()).repo), { preview: undefined, error: undefined });
  // 坏 JSON 对预览来说只是「不可用」
  const d = makeRepo(tmp()).repo;
  writeFileSync(join(d, '.factory.json'), '{bad');
  assert.match(previewConfig(d).error!, /解析失败/);
});

test('端口分配：落在配置范围内、可绑定、避开已占用', async () => {
  for (let i = 0; i < 5; i++) {
    const p = await pv.findFreePort('127.0.0.1');
    assert.ok(p >= pv.previewSettings.portMin && p <= pv.previewSettings.portMax);
    assert.equal(await portFree(p), true);
  }
  pv.previewSettings.portMin = 50000;
  pv.previewSettings.portMax = 50000;
  const p = await pv.findFreePort('127.0.0.1');
  assert.equal(p, 50000);
  await assert.rejects(pv.findFreePort('127.0.0.1', new Set([50000])), /空闲端口/);
  pv.previewSettings.portMin = defaults.portMin;
  pv.previewSettings.portMax = defaults.portMax;
});

test('起停：cwd=worktree、PORT/HOST/PREVIEW_DATA 注入、敏感环境变量不透传；停后进程组消失、端口释放、临时目录清理', async () => {
  const wt = wtDir('wt-a');
  const info = await pv.startPreview('o-a', wt, { cmd: probeCmd, readyPath: '/' }, '127.0.0.1');
  const probe = JSON.parse(readFileSync(join(info.dataDir, 'probe.json'), 'utf8'));
  assert.equal(realpathSync(probe.cwd), realpathSync(wt));
  assert.equal(probe.PORT, String(info.port));
  assert.equal(probe.HOST, '127.0.0.1');
  assert.equal(probe.PREVIEW_DATA, info.dataDir);
  assert.equal(probe.secret, null, 'FF_TEST_SECRET 不应透传');
  assert.equal(probe.factoryData, null, 'FACTORY_DATA 不应透传');
  assert.ok(info.port >= pv.previewSettings.portMin);
  assert.equal(await portFree(info.port), false);
  assert.equal(groupAlive(info.pid), true);

  assert.equal(await pv.stopPreview('o-a'), true);
  assert.equal(groupAlive(info.pid), false);
  assert.equal(await waitFor(() => portFree(info.port)), true);
  assert.equal(existsSync(info.dataDir), false);
  assert.equal(pv.getPreview('o-a'), undefined);
  assert.equal(await pv.stopPreview('o-a'), false);
});

test('同单重复起返回已有预览；并发上限 2，超过被拒；停掉一个后可再起', async () => {
  const wt = wtDir('wt-b');
  const a = await pv.startPreview('o-b1', wt, { cmd: probeCmd, readyPath: '/' }, '127.0.0.1');
  const a2 = await pv.startPreview('o-b1', wt, { cmd: probeCmd, readyPath: '/' }, '127.0.0.1');
  assert.equal(a2.pid, a.pid);
  assert.equal(pv.listPreviews().length, 1);
  const b = await pv.startPreview('o-b2', wt, { cmd: probeCmd, readyPath: '/' }, '127.0.0.1');
  assert.notEqual(b.port, a.port);
  await assert.rejects(pv.startPreview('o-b3', wt, { cmd: probeCmd, readyPath: '/' }, '127.0.0.1'), (e: any) => e.status === 429 && /上限/.test(e.message));
  assert.equal(pv.listPreviews().length, 2);
  await pv.stopPreview('o-b1');
  const c = await pv.startPreview('o-b3', wt, { cmd: probeCmd, readyPath: '/' }, '127.0.0.1');
  assert.ok(c.port > 0);
  await pv.stopAllPreviews();
  assert.equal(pv.listPreviews().length, 0);
  for (const i of [a, b, c]) {
    assert.equal(groupAlive(i.pid), false);
    assert.equal(await waitFor(() => portFree(i.port)), true);
  }
});

test('就绪超时：命令起不来/不监听 → 失败带原因，并清理进程与临时目录', async () => {
  const wt = wtDir('wt-c');
  pv.previewSettings.readyTimeoutMs = 800;
  pv.previewSettings.killGraceMs = 500;
  const before = pv.listPreviews().length;
  await assert.rejects(pv.startPreview('o-c1', wt, { cmd: 'sleep 30', readyPath: '/' }, '127.0.0.1'), (e: any) => e.status === 504 && /超时/.test(e.message));
  await assert.rejects(pv.startPreview('o-c2', wt, { cmd: 'exit 3', readyPath: '/' }, '127.0.0.1'), (e: any) => e.status === 502 && /退出码 3/.test(e.message));
  assert.equal(pv.listPreviews().length, before);
  // 失败后不占并发名额，可以继续起
  const ok = await pv.startPreview('o-c3', wt, { cmd: probeCmd, readyPath: '/' }, '127.0.0.1');
  assert.ok(ok.port);
  await pv.stopAllPreviews();
  pv.previewSettings.readyTimeoutMs = defaults.readyTimeoutMs;
  pv.previewSettings.killGraceMs = defaults.killGraceMs;
});

test('无操作超时自动回收；查询状态算一次操作（续期）', async () => {
  const wt = wtDir('wt-d');
  pv.previewSettings.idleMs = 700;
  const info = await pv.startPreview('o-d', wt, { cmd: probeCmd, readyPath: '/' }, '127.0.0.1');
  await sleep(400);
  assert.ok(pv.getPreview('o-d'), '400ms 时仍在');
  await sleep(500); // 距上次查询 500ms < 700ms：靠续期还活着
  assert.ok(pv.getPreview('o-d'), '查询续期后仍在');
  assert.equal(await waitFor(() => pv.listPreviews().length === 0, 3000), true, '无操作后被回收');
  assert.equal(await waitFor(() => !groupAlive(info.pid), 3000), true);
  assert.equal(await waitFor(() => portFree(info.port)), true);
  assert.equal(await waitFor(() => !existsSync(info.dataDir)), true);
  pv.previewSettings.idleMs = defaults.idleMs;
});

test('预览进程运行中自己退出：登记被清掉，不占并发名额', async () => {
  const wt = wtDir('wt-e');
  const f = join(root, 'dies.cjs');
  writeFileSync(f, `require('http').createServer((q,r)=>r.end('ok')).listen(+process.env.PORT,process.env.HOST,()=>setTimeout(()=>process.exit(0),600));`);
  await pv.startPreview('o-e', wt, { cmd: `'${process.execPath}' '${f}'`, readyPath: '/' }, '127.0.0.1');
  assert.equal(await waitFor(() => pv.listPreviews().length === 0, 4000), true);
});

test('hostnameOf：只接受合法主机名，危险 Host 头回落', () => {
  assert.equal(hostnameOf('factory.local:8787'), 'factory.local');
  assert.equal(hostnameOf('192.168.1.5:8787'), '192.168.1.5');
  assert.equal(hostnameOf('[::1]:8787'), '[::1]');
  assert.equal(hostnameOf(undefined), '127.0.0.1');
  assert.equal(hostnameOf('evil.com/"><script>'), '127.0.0.1');
  assert.equal(hostnameOf('a b'), '127.0.0.1');
});

test('detail()：无声明的仓库给验证命令（含 worktree 绝对路径与分支）；接口返回明确错误，不崩溃', async () => {
  const r = makeRepo(tmp(), { worktreeFor: 'x1' });
  const o = finalOrder(r.repo, r.worktree!, r.branch!);
  const d = detail(o, 'factory.local');
  assert.equal(d.preview.declared, false);
  assert.equal(d.preview.running, false);
  assert.equal(d.preview.can_start, false);
  assert.ok(d.verify_cmd!.includes(r.worktree!));
  assert.ok(d.verify_cmd!.includes(r.branch!));
  assert.match(d.verify_cmd!, /npm test$/);
  const res = await handlePreview('POST', o, 'factory.local:8787');
  assert.equal(res.code, 422);
  assert.match((res.body as any).error, /没有在 \.factory\.json 声明 preview/);
  assert.equal(pv.listPreviews().length, 0);
});

test('detail()：仓库声明 checks 时验证命令用 checks；非法 preview 声明只报预览错误', async () => {
  const r = makeRepo(tmp(), { factoryJson: { checks: ['node --test', 'tsc --noEmit'], preview: { cmd: 7 } }, worktreeFor: 'x2' });
  const o = finalOrder(r.repo, r.worktree!, r.branch!);
  const d = detail(o);
  assert.match(d.verify_cmd!, /node --test && tsc --noEmit$/);
  assert.match(d.preview.config_error!, /cmd/);
  assert.equal(d.preview.declared, false);
  const res = await handlePreview('POST', o, undefined);
  assert.equal(res.code, 422);
  assert.match((res.body as any).error, /声明无效/);
});

test('detail()/接口：非 final_accept 状态起预览被拒；404', async () => {
  const r = makeRepo(tmp(), { factoryJson: { preview: { cmd: probeCmd } }, worktreeFor: 'x3' });
  const o = finalOrder(r.repo, r.worktree!, r.branch!);
  store.update(o.id, (x) => {
    x.status = 'WORKING';
    x.waiting = null;
  });
  const res = await handlePreview('POST', store.get(o.id), 'h:1');
  assert.equal(res.code, 409);
  assert.equal(detail(store.get(o.id)!).preview.can_start, false);
  assert.equal(pv.listPreviews().length, 0);
  assert.equal((await handlePreview('POST', undefined, 'h:1')).code, 404);
});

test('接口：有声明时 final_accept 可起，链接用请求主机名；重复起返回同一个；DELETE 停；请求体里的命令无处可传', async () => {
  const r = makeRepo(tmp(), { factoryJson: { preview: { cmd: probeCmd, readyPath: '/' } }, worktreeFor: 'x4' });
  const o = finalOrder(r.repo, r.worktree!, r.branch!);
  const res = await handlePreview('POST', o, 'factory.local:8787');
  assert.equal(res.code, 200);
  const d = res.body as ReturnType<typeof detail>;
  assert.equal(d.preview.running, true);
  const info = pv.listPreviews()[0];
  assert.equal(d.preview.url, `http://factory.local:${info.port}/`);
  // cwd 是 worktree
  const probe = JSON.parse(readFileSync(join(info.dataDir, 'probe.json'), 'utf8'));
  assert.equal(realpathSync(probe.cwd), realpathSync(r.worktree!));
  const again = await handlePreview('POST', o, 'other.host:1');
  assert.equal(pv.listPreviews().length, 1);
  assert.match((again.body as any).preview.url, new RegExp(`^http://other\\.host:${info.port}/`));
  const del = await handlePreview('DELETE', o, 'factory.local:8787');
  assert.equal(del.code, 200);
  assert.equal((del.body as any).preview.running, false);
  assert.equal(groupAlive(info.pid), false);
  assert.equal(await waitFor(() => portFree(info.port)), true);
});

test('调度器回收挂点：cancel / reject / approve 都先停预览', async () => {
  for (const action of ['cancel', 'reject', 'approve'] as const) {
    const r = makeRepo(tmp(), { factoryJson: { preview: { cmd: probeCmd } }, worktreeFor: `y-${action}` });
    const o = finalOrder(r.repo, r.worktree!, r.branch!);
    assert.equal((await handlePreview('POST', o, 'h:1')).code, 200);
    const info = pv.listPreviews().find((i) => i.orderId === o.id)!;
    assert.ok(info);
    await userAction(o.id, action, { text: '测试' });
    assert.equal(pv.listPreviews().some((i) => i.orderId === o.id), false, `${action} 后预览应已回收`);
    assert.equal(groupAlive(info.pid), false, `${action} 后进程组应已消失`);
    assert.equal(await waitFor(() => portFree(info.port)), true, `${action} 后端口应已释放`);
    assert.equal(existsSync(info.dataDir), false);
  }
});
