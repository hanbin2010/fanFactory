import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { beginConflictMerge, merge, MergeConflictError, mergeConflicts } from '../src/git.ts';

const g = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();

/** 主线和订单分支改了同一行：造一个真实冲突 */
function conflictedRepo() {
  const root = mkdtempSync(join(tmpdir(), 'ff-merge-'));
  const repo = join(root, 'repo');
  const wt = join(root, 'wt');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'app.js'), 'const title = "old";\n');
  g(repo, 'add', '-A');
  g(repo, 'commit', '-qm', 'init');
  g(repo, 'worktree', 'add', '-q', '-b', 'factory/x', wt);
  writeFileSync(join(wt, 'app.js'), 'const title = "from order";\n');
  g(wt, 'commit', '-qam', 'order change');
  writeFileSync(join(repo, 'app.js'), 'const title = "from main";\n');
  g(repo, 'commit', '-qam', 'main change');
  return { repo, wt };
}

test('预检报出冲突文件，主线不动', async () => {
  const { repo } = conflictedRepo();
  assert.deepEqual(await mergeConflicts(repo, 'factory/x'), ['app.js']);
  assert.equal(g(repo, 'status', '--porcelain'), '');
});

test('merge() 遇冲突抛 MergeConflictError，主线工作区保持干净、无冲突标记', async () => {
  const { repo } = conflictedRepo();
  const head = g(repo, 'rev-parse', 'HEAD');
  await assert.rejects(merge(repo, 'factory/x', 'm'), (e) => e instanceof MergeConflictError && e.files.includes('app.js'));
  assert.equal(g(repo, 'status', '--porcelain'), '');
  assert.equal(g(repo, 'rev-parse', 'HEAD'), head);
  assert.doesNotMatch(readFileSync(join(repo, 'app.js'), 'utf8'), /<{7}/);
});

test('冲突交给本单分支：worktree 里有冲突标记，主线不受影响', async () => {
  const { repo, wt } = conflictedRepo();
  const { files, mainHead } = await beginConflictMerge(repo, wt);
  assert.deepEqual(files, ['app.js']);
  assert.equal(mainHead, g(repo, 'rev-parse', 'main'));
  assert.match(readFileSync(join(wt, 'app.js'), 'utf8'), /^<{7} /m);
  assert.equal(g(repo, 'status', '--porcelain'), '');
});

test('无冲突时 merge() 正常合并', async () => {
  const { repo, wt } = conflictedRepo();
  // 换一个不冲突的分支
  g(repo, 'worktree', 'add', '-q', '-b', 'factory/y', join(wt, '..', 'wt2'));
  writeFileSync(join(wt, '..', 'wt2', 'other.js'), 'x\n');
  g(join(wt, '..', 'wt2'), 'add', '-A');
  g(join(wt, '..', 'wt2'), 'commit', '-qm', 'other');
  await merge(repo, 'factory/y', 'merge y');
  assert.match(g(repo, 'log', '--oneline', '-1'), /merge y/);
});
