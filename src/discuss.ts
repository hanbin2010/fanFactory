/**
 * 「先讨论，不要直接起草」：分诊阶段的限制判断（纯函数，调度器与提示词共用）。
 * 勾选且本轮 payload 没有签字人回答（user_answer）时：
 *  - 普通分诊：只能起草探针契约，或 ask_user；
 *  - 探针后的分诊（post_probe）：只能 ask_user（把地图交给签字人）。
 * 签字人对 ask_user 回答一次（payload 带 user_answer）后限制解除。
 */
import type { ContractKind } from './types.ts';

export interface DiscussGate {
  discuss_first?: boolean;
  hasUserAnswer: boolean;
  postProbe: boolean;
  /** 厂长起草的契约类型 */
  kind: ContractKind;
}

/** 限制是否生效 */
export const discussRestricted = (g: { discuss_first?: boolean; hasUserAnswer: boolean }): boolean => !!g.discuss_first && !g.hasUserAnswer;

/** 返回 undefined 表示放行；否则返回要退回给厂长的错误文案 */
export function discussProblem(g: DiscussGate): string | undefined {
  if (!discussRestricted(g)) return undefined;
  if (g.postProbe) return '本单勾选了「先讨论，不要直接起草」：探针完成后必须先 ask_user 把探针地图和出口选项交给签字人，签字人回答之前不许起草任何契约';
  if (g.kind === 'small' || g.kind === 'delivery') return `本单勾选了「先讨论，不要直接起草」：签字人回答之前只能起草探针契约（kind=probe）或 ask_user，不许起草${g.kind === 'small' ? '小单' : '交付'}契约`;
  return undefined;
}

/** 追加进分诊提示词的限制说明；不受限时返回空串 */
export function discussPromptNote(g: { discuss_first?: boolean; hasUserAnswer: boolean; postProbe: boolean }): string {
  if (!discussRestricted(g)) return '';
  return g.postProbe
    ? '## 本单要求先讨论\n本单要求先讨论：探针已完成，你必须先 ask_user，把探针地图要点和出口选项交给签字人；签字人回答之前不许起草任何契约（调度器会拦截）。'
    : '## 本单要求先讨论\n本单要求先讨论：只能 draft_contract 且 kind=probe，或 ask_user；不许 small/delivery（调度器会拦截）。';
}
