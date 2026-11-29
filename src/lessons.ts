/**
 * 教训的适用范围：通用 / 仅限某仓库。
 * 纯函数（不读写文件），便于测试；store / prompts / scheduler 调用。
 */
import { resolve } from 'node:path';
import type { Lesson, TaskType } from './types.ts';

export const sameRepo = (a?: string, b?: string): boolean => !!a && !!b && resolve(a) === resolve(b);

/** 一条已签字教训是否该注入给这一单的这个工位 */
export function applies(l: Lesson, o: { taskType?: TaskType; audience: Lesson['audience']; repo: string }): boolean {
  if (l.status !== 'approved' || l.audience !== o.audience) return false;
  if (l.task_type !== 'all' && o.taskType && l.task_type !== o.taskType) return false;
  // 缺 scope 的只可能是迁移失败的旧数据：按通用处理（迁移时已尽量收窄）
  return l.scope !== 'repo' || sameRepo(l.repo, o.repo);
}

/** 候选的范围：厂长说通用就通用；否则锁定到给定仓库（拿不到仓库时才退回通用） */
export function candidateScope(
  c: { scope?: string; repo?: string },
  fallbackRepo: string | undefined,
  knownRepos: string[] = [],
): Pick<Lesson, 'scope' | 'repo'> {
  if (c.scope === 'all') return { scope: 'all' };
  const claimed = c.repo && knownRepos.find((r) => sameRepo(r, c.repo));
  const repo = claimed || fallbackRepo;
  return repo ? { scope: 'repo', repo } : { scope: 'all' };
}

/** 旧教训没有 scope：按证据订单所在仓库收窄（宁窄勿宽）。返回是否有改动 */
export function migrateScopes(lessons: Lesson[], repoOfOrder: (id: string) => string | undefined): boolean {
  let changed = false;
  for (const l of lessons) {
    if (l.scope) continue;
    const repo = l.evidence_orders.map(repoOfOrder).find(Boolean);
    Object.assign(l, repo ? { scope: 'repo', repo } : { scope: 'all' });
    changed = true;
  }
  return changed;
}
