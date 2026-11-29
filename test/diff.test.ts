import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { branchDiff, DIFF_LIMIT } from '../src/git.ts';
import { handleDiff } from '../src/server.ts';
import { makeRepo, tmp } from './helpers.ts';

const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' });

function repoWithChange(content = 'hello <b>&</b>\n') {
  const root = tmp('ff-diff-');
  const { repo, worktree, branch } = makeRepo(root, { worktreeFor: 'o1' });
  writeFileSync(join(worktree!, 'new.txt'), content);
  g(worktree!, 'add', '-A');
  g(worktree!, 'commit', '-qm', 'change');
  return { repo, worktree: worktree!, branch: branch! };
}

const order = (repo: string, branch?: string) => ({ id: 'o1', repo, git: branch ? { branch, worktree: '/nonexistent', base: 'x' } : undefined }) as any;

test('有改动：stat/patch 与 git diff main...branch 一致', async () => {
  const { repo, branch } = repoWithChange();
  const r = await branchDiff(repo, branch);
  assert.equal(r.branch, branch);
  assert.equal(r.truncated, false);
  assert.equal(r.patch, g(repo, 'diff', 'main...' + branch, '--').replace(/\n$/, '') + '\n');
  assert.match(r.stat, /new\.txt/);
  assert.match(r.patch, /^\+hello <b>&<\/b>$/m);
});

test('主线之后又有新提交：仍以 merge-base 为起点（只含本单改动）', async () => {
  const { repo, branch } = repoWithChange();
  writeFileSync(join(repo, 'main-only.txt'), 'm');
  g(repo, 'add', '-A');
  g(repo, 'commit', '-qm', 'main moves');
  const r = await branchDiff(repo, branch);
  assert.match(r.patch, /new\.txt/);
  assert.doesNotMatch(r.patch, /main-only/);
});

test('已终验合并：主线...分支为空时，改用合并提交算出本单改动', async () => {
  const { repo, branch } = repoWithChange();
  writeFileSync(join(repo, 'main-only.txt'), 'm'); // 主线另有提交，合并才会产生真正的合并提交
  g(repo, 'add', '-A');
  g(repo, 'commit', '-qm', 'main moves');
  g(repo, 'merge', '--no-ff', '-qm', 'merge o1', branch);
  const merge = g(repo, 'rev-parse', 'HEAD').trim();
  assert.equal((await branchDiff(repo, branch)).patch, ''); // 旧算法：合并后为空
  const r = await branchDiff(repo, branch, merge);
  assert.match(r.patch, /new\.txt/);
  assert.doesNotMatch(r.patch, /main-only\.txt/); // 只含本单带进来的改动
  const api = await handleDiff({ ...order(repo, branch), merge: { at: 'x', commit: merge } });
  assert.match((api.body as any).patch, /new\.txt/);
  // 提交号不像 sha / 不是合并提交：回退到按分支算，不报错
  assert.equal((await branchDiff(repo, branch, '--output=/tmp/x')).patch, '');
  assert.equal((await branchDiff(repo, branch, g(repo, 'rev-parse', 'HEAD~1').trim())).patch, '');
});

test('无改动：返回空 stat/patch', async () => {
  const root = tmp('ff-diff-');
  const { repo, branch } = makeRepo(root, { worktreeFor: 'o1' });
  const r = await branchDiff(repo, branch);
  assert.deepEqual({ ...r }, { stat: '', patch: '', truncated: false, branch });
});

test('worktree 已删、分支仍在：照常返回', async () => {
  const { repo, worktree, branch } = repoWithChange();
  g(repo, 'worktree', 'remove', '--force', worktree);
  const r = await branchDiff(repo, branch);
  assert.match(r.patch, /new\.txt/);
  const h = await handleDiff(order(repo, branch));
  assert.equal(h.code, 200);
  assert.match((h.body as any).patch, /new\.txt/);
});

test('分支不存在 / 订单无分支：空结果而非报错', async () => {
  const { repo } = repoWithChange();
  assert.equal((await branchDiff(repo, 'factory/nope')).patch, '');
  assert.deepEqual(await handleDiff(order(repo)), { code: 200, body: { stat: '', patch: '', truncated: false, branch: '' } });
});

test('订单不存在：404', async () => {
  assert.equal((await handleDiff(undefined)).code, 404);
});

test('超过 512000 字节：截断并 truncated=true，且不留半行', async () => {
  const { repo, branch } = repoWithChange('x'.repeat(99) + '\n'.repeat(1) + ('y'.repeat(99) + '\n').repeat(6000));
  const r = await branchDiff(repo, branch);
  assert.equal(r.truncated, true);
  assert.ok(Buffer.byteLength(r.patch) <= DIFF_LIMIT);
  assert.ok(r.patch.endsWith('\n'));
  assert.ok(r.patch.length > DIFF_LIMIT - 1000);
});

test('分支名只来自订单记录：恶意分支名不被当作选项/不执行', async () => {
  const { repo } = repoWithChange();
  const r = await branchDiff(repo, '--output=/tmp/ff-pwned');
  assert.equal(r.patch, '');
});

// ---- 前端渲染：从 web/app.js 里取出纯函数 diffHtml 在隔离 vm 里跑 ----
function loadDiffHtml() {
  const src = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  const esc = src.match(/^const esc = .*$/m)![0];
  const fn = src.slice(src.indexOf('function diffHtml'), src.indexOf('function tabDiff'));
  const ctx: any = { t: (k: string) => `[${k}]` };
  vm.runInNewContext(`${esc}\n${fn}\nthis.diffHtml = diffHtml;`, ctx);
  return ctx.diffHtml as (d: any) => string;
}

test('diffHtml：行分类 + 转义，不会注入 HTML', () => {
  const html = loadDiffHtml()({
    branch: 'factory/o1',
    stat: ' a<script>.txt | 1 +',
    truncated: true,
    patch: 'diff --git a/x b/x\n@@ -1 +1 @@\n-old & "q"\n+<script>alert(1)</script>\n ctx',
  });
  assert.doesNotMatch(html, /<script/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /class="df-line df-add">\+&lt;script/);
  assert.match(html, /class="df-line df-del">-old &amp; &quot;q&quot;/);
  assert.match(html, /df-hunk/);
  assert.match(html, /df-file/);
  assert.match(html, /\[df\.truncated\]/);
  assert.match(loadDiffHtml()({ patch: '', stat: '' }), /\[df\.empty\]/);
});

test('[运行证据] 接口真实输出 + 页签 HTML 片段', async () => {
  const { repo, branch } = repoWithChange('<script>alert(1)</script> & done\n');
  const r = await handleDiff(order(repo, branch));
  console.log('[证据] GET /api/orders/o1/diff ->', r.code, JSON.stringify(r.body, null, 1));
  console.log('[证据] git diff main...' + branch + ' 原文：\n' + g(repo, 'diff', 'main...' + branch, '--'));
  console.log('[证据] 页签 HTML：\n' + loadDiffHtml()(r.body));
  assert.equal(r.code, 200);
});

test('i18n：代码改动相关 key zh/ja 都有', () => {
  const src = readFileSync(new URL('../web/i18n.js', import.meta.url), 'utf8');
  for (const k of ['tab.diff', 'df.loading', 'df.empty', 'df.truncated', 'df.hint']) {
    assert.equal(src.split(`'${k}'`).length - 1, 2, k);
  }
});
