import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function tmp(prefix = 'ff-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** 端口当前是否可再次绑定 */
export function portFree(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once('error', () => resolve(false));
    s.listen(port, host, () => s.close(() => resolve(true)));
  });
}

/** 测试用：让系统分配一个当前空闲的端口 */
export function findFreePortForTest(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

export async function waitFor(fn: () => boolean | Promise<boolean>, ms = 5000, step = 50): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(step);
  }
  return fn();
}

/** 进程组是否还存在 */
export function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 写一个探针服务：把 cwd 和 PORT/HOST/PREVIEW_DATA 写到 $PREVIEW_DATA/probe.json，并监听 PORT */
export function writeProbe(dir: string): string {
  const f = join(dir, 'probe.cjs');
  writeFileSync(
    f,
    `const fs=require('fs'),http=require('http'),path=require('path');
fs.writeFileSync(path.join(process.env.PREVIEW_DATA,'probe.json'),JSON.stringify({cwd:process.cwd(),PORT:process.env.PORT,HOST:process.env.HOST,PREVIEW_DATA:process.env.PREVIEW_DATA,secret:process.env.FF_TEST_SECRET??null,factoryData:process.env.FACTORY_DATA??null}));
http.createServer((q,r)=>r.end('ok')).listen(+process.env.PORT,process.env.HOST);
`,
  );
  return `'${process.execPath}' '${f}'`;
}

/** 建一个带初始提交的 git 仓库，并可选开 factory/<id> 分支的 worktree */
export function makeRepo(root: string, opts: { factoryJson?: unknown; worktreeFor?: string } = {}): { repo: string; worktree?: string; branch?: string } {
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, stdio: 'pipe' });
  g(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), 'a');
  if (opts.factoryJson !== undefined) writeFileSync(join(repo, '.factory.json'), JSON.stringify(opts.factoryJson));
  g(repo, 'add', '-A');
  g(repo, 'commit', '-q', '-m', 'init');
  if (!opts.worktreeFor) return { repo };
  const branch = `factory/${opts.worktreeFor}`;
  const worktree = join(root, 'wt');
  g(repo, 'worktree', 'add', '-q', '-b', branch, worktree);
  return { repo, worktree, branch };
}
