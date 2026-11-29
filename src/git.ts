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

export const DIFF_LIMIT = 512000;

export interface BranchDiff {
  stat: string;
  patch: string;
  truncated: boolean;
  branch: string;
}

/**
 * 本单的代码改动。
 *  - 未合并：本单分支相对主线（等价 `git diff <主线>...<分支>`，三点语法即以 merge-base 为起点）。
 *  - 已合并：用合并提交本身（`git diff <合并提交>^1 <合并提交>`），即本单给主线带来的净改动。
 *    合并后分支已是主线的祖先，三点 diff 会变成空，所以不能再用分支算。
 * 只读；在 repo 里按分支名 / 提交号查，不依赖 worktree 目录（worktree 清理后分支仍在）。
 * 分支名、提交号只能来自订单记录，不接受外部输入。查不到返回空结果，不抛错。
 * 禁用 ext-diff / textconv：不执行仓库配置的外部程序。
 */
export async function branchDiff(repo: string, branch: string | undefined, mergeCommit?: string): Promise<BranchDiff> {
  const empty: BranchDiff = { stat: '', patch: '', truncated: false, branch: branch ?? '' };
  let range: string[] | undefined;
  if (mergeCommit && /^[0-9a-f]{7,40}$/.test(mergeCommit)) {
    try {
      // 必须是真的合并提交（有第二个父提交），否则回退到按分支算
      await git(repo, 'rev-parse', '--verify', '--quiet', `${mergeCommit}^2`);
      range = [`${mergeCommit}^1`, mergeCommit];
    } catch {}
  }
  if (!range) {
    if (!branch) return empty;
    try {
      await git(repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`);
    } catch {
      return empty;
    }
    range = [`${await mainBranch(repo)}...${branch}`];
  }
  const common = ['diff', '--no-color', '--no-ext-diff', '--no-textconv'];
  const stat = await git(repo, ...common, '--stat', ...range, '--');
  let patch: string;
  let overflow = false;
  try {
    const { stdout } = await pexec('git', [...common, '--patch', ...range, '--'], { cwd: repo, maxBuffer: 64 * 1024 * 1024 });
    patch = stdout;
  } catch (e: any) {
    if (e.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw e;
    patch = String(e.stdout ?? ''); // 超出缓冲区：只取已有部分，随后按上限截断
    overflow = true;
  }
  const buf = Buffer.from(patch, 'utf8');
  if (buf.length <= DIFF_LIMIT && !overflow) return { stat, patch, truncated: false, branch: branch ?? '' };
  let cut = buf.subarray(0, DIFF_LIMIT).toString('utf8');
  const nl = cut.lastIndexOf('\n');
  if (nl > 0) cut = cut.slice(0, nl + 1); // 不留半行
  return { stat, patch: cut, truncated: true, branch: branch ?? '' };
}

/** 与主线有冲突：主线一个字没动，冲突交给本单返工解决 */
export class MergeConflictError extends Error {
  files: string[];
  constructor(files: string[]) {
    super(`与主线冲突：${files.join(', ')}`);
    this.files = files;
  }
}

/** 不碰工作区地试合并（git merge-tree），返回冲突文件；无冲突返回 [] */
export async function mergeConflicts(repo: string, branch: string): Promise<string[]> {
  try {
    await pexec('git', ['merge-tree', '--write-tree', '--name-only', await mainBranch(repo), branch], { cwd: repo });
    return [];
  } catch (e: any) {
    if (e.code !== 1) throw e; // 1 = 有冲突；其他是真错误
    // 输出：第一行是树对象，之后是冲突文件名，空行后是说明
    const lines = String(e.stdout ?? '').split('\n');
    const files: string[] = [];
    for (const l of lines.slice(1)) {
      if (!l.trim()) break;
      files.push(l.trim());
    }
    return [...new Set(files)];
  }
}

export async function merge(repo: string, branch: string, message: string): Promise<string> {
  const dirty = await git(repo, 'status', '--porcelain', '--untracked-files=no');
  if (dirty) throw new Error(`主线工作区有未提交改动，拒绝合并：\n${dirty}`);
  // 先试合并：有冲突就不动主线（曾经冲突标记留在主线工作区，面板直接读到坏的 app.js）
  const conflicts = await mergeConflicts(repo, branch);
  if (conflicts.length) throw new MergeConflictError(conflicts);
  try {
    await git(repo, '-c', 'user.name=fan-factory', '-c', 'user.email=factory@localhost', 'merge', '--no-ff', '-m', message, branch);
  } catch (e) {
    await git(repo, 'merge', '--abort').catch(() => {}); // 无论如何不把半截合并留在主线
    throw e;
  }
  return git(repo, 'rev-parse', 'HEAD');
}

/** 在本单 worktree 里把最新主线合进来；冲突标记只出现在本单分支上，返回冲突文件 */
export async function beginConflictMerge(repo: string, worktree: string): Promise<{ files: string[]; mainHead: string }> {
  const main = await mainBranch(repo);
  const mainHead = await git(repo, 'rev-parse', main);
  try {
    await git(worktree, '-c', 'user.name=fan-factory', '-c', 'user.email=factory@localhost', 'merge', '--no-ff', '--no-commit', main);
  } catch {
    // 有冲突时 git 以非零退出，属预期
  }
  const out = await git(worktree, 'diff', '--name-only', '--diff-filter=U');
  return { files: out ? out.split('\n') : [], mainHead };
}

export async function removeWorktree(repo: string, worktree: string) {
  try {
    await git(repo, 'worktree', 'remove', '--force', worktree);
  } catch {}
}
