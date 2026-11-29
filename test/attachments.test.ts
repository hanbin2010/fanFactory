import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { tmp } from './helpers.ts';

// 必须在 import src 之前指向临时数据目录
const dataDir = tmp('ff-att-');
process.env.FACTORY_DATA = dataDir;

const { loadConfig } = await import('../src/config.ts');
loadConfig();
const { store, orderDir } = await import('../src/store.ts');
const { userAction } = await import('../src/scheduler.ts');
const A = await import('../src/attachments.ts');
const { readBody } = await import('../src/server.ts');
const { managerPrompt, workerPrompt } = await import('../src/prompts.ts');
const { managerPolicy, workerPolicy } = await import('../src/policy.ts');
const { decide } = await import('../src/hook.ts');

// 最小合法文件头（魔数检查只看头部）
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest')]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const GIF = Buffer.from('GIF89a-rest');
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([1, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);
const url = (mime: string, b: Buffer) => ({ dataUrl: `data:${mime};base64,${b.toString('base64')}` });
const png = () => url('image/png', PNG);

const init = { requirement: '附图测试', repo: '/tmp/none', important: false, title: '附图测试' };

test('四种白名单图片按魔数通过', () => {
  const r = A.parseImages([png(), url('image/jpeg', JPG), url('image/gif', GIF), url('image/webp', WEBP)]);
  assert.deepEqual(r.map((x) => x.ext), ['png', 'jpg', 'gif', 'webp']);
  assert.deepEqual(A.parseImages(undefined), []);
});

test('非图片 / 伪造类型 / 超大 / 超数量 均被拒，错误为中文', () => {
  assert.throws(() => A.parseImages([url('application/pdf', Buffer.from('%PDF-1.4'))]), /类型不受支持/);
  // 声明 png，内容是文本（伪造扩展名/类型）
  assert.throws(() => A.parseImages([url('image/png', Buffer.from('hello world, not an image'))]), /文件头/);
  // 声明 jpeg，内容其实是 PNG
  assert.throws(() => A.parseImages([url('image/jpeg', PNG)]), /不符/);
  // 5MB + 1 字节
  const big = Buffer.concat([PNG, Buffer.alloc(A.MAX_IMAGE_BYTES)]);
  assert.throws(() => A.parseImages([url('image/png', big)]), /超过 5MB/);
  // 恰好 5MB 可以
  assert.equal(A.parseImages([url('image/png', Buffer.concat([PNG, Buffer.alloc(A.MAX_IMAGE_BYTES - PNG.length)]))]).length, 1);
  // 6 张
  assert.throws(() => A.parseImages(Array.from({ length: 6 }, png)), /最多附 5 张/);
  assert.equal(A.parseImages(Array.from({ length: 5 }, png)).length, 5);
  // 结构不对
  assert.throws(() => A.parseImages('x'), /格式不对/);
  assert.throws(() => A.parseImages([{ base64: 'x' }]), /dataUrl/);
  assert.throws(() => A.parseImages([{ dataUrl: 'not-a-data-url' }]), /dataURL/);
});

test('客户端文件名被忽略：落盘文件名由服务端生成', () => {
  const [img] = A.parseImages([{ ...png(), name: '../../evil.sh', filename: '/etc/passwd' }]);
  const names = A.saveImages('20260101-001', [img]);
  assert.equal(names.length, 1);
  assert.match(names[0], A.ATTACHMENT_NAME);
  assert.ok(!names[0].includes('evil'));
});

test('下单（含草稿）：图片落盘到 <订单目录>/attachments/，并记入订单', () => {
  for (const draft of [false, true]) {
    const o = store.create(init, { draft, images: A.parseImages([png(), url('image/jpeg', JPG)]) });
    const dir = join(orderDir(o.id), 'attachments');
    const files = readdirSync(dir);
    assert.equal(files.length, 2);
    assert.deepEqual([...files].sort(), [...o.requirement_images!].sort());
    assert.ok(files.every((f) => A.ATTACHMENT_NAME.test(f)));
    assert.deepEqual(readFileSync(join(dir, o.requirement_images!.find((n) => n.endsWith('.png'))!)), PNG);
    // 落盘到订单 JSON
    assert.deepEqual(JSON.parse(readFileSync(join(orderDir(o.id), 'order.json'), 'utf8')).requirement_images, o.requirement_images);
    assert.equal(o.status, draft ? 'DRAFT' : 'NEW');
  }
});

test('不带图片的下单：没有 attachments 目录、没有 requirement_images（行为不变）', () => {
  const o = store.create(init);
  assert.equal(existsSync(join(orderDir(o.id), 'attachments')), false);
  assert.equal(o.requirement_images, undefined);
});

test('读取接口：路径穿越 / 非法文件名 / 他单文件 / 不存在 一律 null', () => {
  const o = store.create(init, { images: A.parseImages([png()]) });
  const good = o.requirement_images![0];
  const r = A.readAttachment(o.id, good);
  assert.ok(r);
  assert.equal(r.mime, 'image/png');
  assert.deepEqual(r.data, PNG);
  for (const bad of ['../order.json', '..%2Forder.json', '../../etc/passwd', 'order.json', '/etc/passwd', `${good}/../${good}`, '..', '', 'img-1-abc.png', `${good}.exe`, good.toUpperCase()]) {
    assert.equal(A.readAttachment(o.id, bad), null, `应拒绝：${bad}`);
  }
  assert.equal(A.readAttachment('../' + o.id, good), null);
  const other = store.create(init);
  assert.equal(A.readAttachment(other.id, good), null);
  // 符号链接指向目录外：即使文件名合法也不读
  const dir = join(orderDir(other.id), 'attachments');
  mkdirSync(dir, { recursive: true });
  const link = 'img-1700000000000-deadbeef.png';
  symlinkSync(join(orderDir(o.id), 'order.json'), join(dir, link));
  assert.equal(A.readAttachment(other.id, link), null);
});

test('readBody：默认 2MB 上限，图片接口传大上限才放行', async () => {
  const mk = (n: number) => Readable.from([Buffer.from(JSON.stringify({ x: 'a'.repeat(n) }))]) as unknown as IncomingMessage;
  await assert.rejects(() => readBody(mk(3_000_000)), /请求过大/);
  assert.equal((await readBody(mk(3_000_000), A.IMAGE_BODY_LIMIT)).x.length, 3_000_000);
  await assert.rejects(() => readBody(mk(A.IMAGE_BODY_LIMIT + 10), A.IMAGE_BODY_LIMIT), /请求过大/);
  // 5 张各 5MB 的 base64 放得进去
  assert.ok(Math.ceil((A.MAX_IMAGE_BYTES * 4) / 3) * 5 + 100_000 < A.IMAGE_BODY_LIMIT);
});

test('回复附图：契约打回落盘并进事件；校验失败时不落盘', async () => {
  const o = store.create(init);
  store.update(o.id, (x) => {
    x.status = 'WAITING_USER';
    x.waiting = { type: 'sign_contract', since: new Date().toISOString() };
  });
  await userAction(o.id, 'reject', { text: '看图', images: A.parseImages([png()]) });
  const after = store.get(o.id)!;
  const ev = after.events.find((e) => e.type === 'contract_rejected')!;
  const names = (ev.data as { images: string[] }).images;
  assert.equal(names.length, 1);
  assert.deepEqual(readdirSync(join(orderDir(o.id), 'attachments')), names);
  assert.equal(after.task?.kind, 'triage');

  // 非法图片在 parseImages 就被拒，userAction 根本没机会落盘
  const o2 = store.create(init);
  assert.throws(() => A.parseImages([url('image/png', Buffer.from('nope'))]));
  assert.equal(existsSync(join(orderDir(o2.id), 'attachments')), false);
});

test('提示词含图片绝对路径；无图片时不出现该段', () => {
  const o = store.create(init, { images: A.parseImages([png()]) });
  store.event(o.id, 'final_rejected', 'user', '终验不通过', { images: A.saveImages(o.id, A.parseImages([url('image/gif', GIF)])) });
  const cur = store.get(o.id)!;
  const paths = A.imagePaths(cur);
  assert.equal(paths.length, 2);
  for (const p of paths) assert.ok(p.startsWith(join(orderDir(o.id), 'attachments') + '/'));

  const withContract = { ...cur, contract: { ...cur.contract, versions: [{ version: 1, file: '/x/c.md', sha256: 'a'.repeat(64), signed_by: 's', signed_at: '', kind: 'delivery' as const }] } };
  const wp = workerPrompt(withContract, '/x/i.md', '/x/r.md');
  const mp = managerPrompt(cur, orderDir(o.id), 'reconcile', {});
  for (const p of paths) {
    assert.ok(wp.includes(p), `工人提示词应含 ${p}`);
    assert.ok(mp.includes(p), `厂长提示词应含 ${p}`);
  }
  assert.match(wp, /可用 Read 工具直接查看/);

  const plain = store.create(init);
  assert.ok(!workerPrompt({ ...plain, contract: withContract.contract }, '/x/i.md', '/x/r.md').includes('签字人附的图片'));
});

test('hook/policy：工人与厂长可只读 attachments，写入被拒', () => {
  const wt = tmp('ff-att-wt-');
  const o = store.create(init, { images: A.parseImages([png()]) });
  const dir = orderDir(o.id);
  const file = join(dir, 'attachments', o.requirement_images![0]);
  for (const profile of ['readonly', 'dev', 'doc', 'research'] as const) {
    const wp = workerPolicy({ profile, orderDir: dir, worktree: wt, reportFile: join(dir, 'report-1.md'), forbidden: [], extraBash: [] });
    assert.equal(decide(wp, 'Read', { file_path: file }, wt)[0], true, `${profile} 应能读图`);
    assert.equal(decide(wp, 'Write', { file_path: file, content: 'x' }, wt)[0], false, `${profile} 不应能写图`);
    assert.equal(decide(wp, 'Write', { file_path: join(dir, 'attachments', 'img-1700000000000-aaaaaaaa.png'), content: 'x' }, wt)[0], false);
  }
  const mpol = managerPolicy(dir, wt);
  assert.equal(decide(mpol, 'Read', { file_path: file }, dir)[0], true);
  assert.equal(decide(mpol, 'Write', { file_path: file, content: 'x' }, dir)[0], false);
  assert.equal(decide(mpol, 'Write', { file_path: join(dir, 'note.md'), content: 'x' }, dir)[0], true, '厂长写 .md 不受影响');
});
