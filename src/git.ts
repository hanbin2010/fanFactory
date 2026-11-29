import { execFile } from 'node:child_process';
import { existsSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { WORKTREES } from './config.ts';

const pexec = promisify(execFile);

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await pexec('git', args, { cwd, maxBuffer: 50 * 1024 * 1024 });
  return stdout.trim();
}

export async function isRepo(dir: string): Promise<boolean> {
  try {
    await git(dir, 'rev-parse', '--git-dir');
    return true;
  } catch {
    return false;
  }
}

/** 工厂能接单的仓库：是 git 仓库，且至少有一个提交（否则签字时开不了分支） */
export async function repoProblem(dir: string): Promise<string | undefined> {
  if (!(await isRepo(dir))) return `不是 git 仓库：${dir}`;
  try {
    await git(dir, 'rev-parse', '--verify', 'HEAD');
  } catch {
    return `仓库 ${dir} 还没有任何提交，工厂无法从主线开分支。请先在该仓库做一次初始提交。`;
  }
  return undefined;
}

export async function mainBranch(repo: string): Promise<string> {
  return git(repo, 'rev-parse', '--abbrev-ref', 'HEAD');
}

/** 每单一个分支 + 独立 worktree，多单并行互不踩脚 */
export async function ensureWorktree(repo: string, id: string): Promise<{ branch: string; worktree: string; base: string }> {
  const branch = `factory/${id}`;
  const worktree = join(WORKTREES, id);
  if (existsSync(worktree)) {
    const base = await git(repo, 'merge-base', await mainBranch(repo), branch);
    return { branch, worktree, base };
  }
  const base = await git(repo, 'rev-parse', 'HEAD');
  await git(repo, 'worktree', 'add', '-b', branch, worktree, base);
  // node_modules 不进 git：链接主仓库的依赖，检查命令（如 tsc）才能在 worktree 里跑。
  // 写入经 hook 解析真实路径后落在 worktree 之外，会被拒绝，工人改不了主仓库依赖。
  const deps = join(repo, 'node_modules');
  if (existsSync(deps) && !existsSync(join(worktree, 'node_modules'))) symlinkSync(deps, join(worktree, 'node_modules'), 'dir');
  return { branch, worktree, base };
}

/** 工人不碰 git；工人退出后由调度器统一提交，提交记录就是工件 */
export async function commitAll(worktree: string, message: string): Promise<string | undefined> {
  await git(worktree, 'add', '-A');
  const status = await git(worktree, 'status', '--porcelain');
  if (!status) return undefined;
  await git(worktree, '-c', 'user.name=fan-factory', '-c', 'user.email=factory@localhost', 'commit', '-q', '-m', message);
  return git(worktree, 'rev-parse', 'HEAD');
}

export async function changedFiles(worktree: string, base: string): Promise<string[]> {
  const out = await git(worktree, 'diff', '--name-only', `${base}..HEAD`);
  return out ? out.split('\n') : [];
}

export async function diff(worktree: string, base: string): Promise<string> {
  return git(worktree, 'diff', '--stat', '--patch', `${base}..HEAD`);
}

export async function merge(repo: string, branch: string, message: string): Promise<string> {
  const dirty = await git(repo, 'status', '--porcelain', '--untracked-files=no');
  if (dirty) throw new Error(`主线工作区有未提交改动，拒绝合并：\n${dirty}`);
  await git(repo, '-c', 'user.name=fan-factory', '-c', 'user.email=factory@localhost', 'merge', '--no-ff', '-m', message, branch);
  return git(repo, 'rev-parse', 'HEAD');
}

export async function removeWorktree(repo: string, worktree: string) {
  try {
    await git(repo, 'worktree', 'remove', '--force', worktree);
  } catch {}
}
