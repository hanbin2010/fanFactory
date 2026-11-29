import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { imageNote } from './attachments.ts';
import { LAW } from './config.ts';
import { discussPromptNote } from './discuss.ts';
import { PROFILE_DESC, repoConfig } from './policy.ts';
import { applies } from './lessons.ts';
import { store } from './store.ts';
import type { Lesson, ManagerTaskKind, Order, TaskType } from './types.ts';

const str = { type: 'string' } as const;
const strArr = { type: 'array', items: str } as const;

export const ACTIONS_BY_PHASE: Record<ManagerTaskKind, string[]> = {
  triage: ['draft_contract', 'ask_user'],
  dispatch: ['dispatch', 'ask_user'],
  failure: ['dispatch', 'ask_user'],
  blocked: ['dispatch', 'ask_user'],
  rework: ['dispatch', 'ask_user'],
  verify: ['verify_result', 'ask_user'],
  reconcile: ['reconcile'],
};

const candidateSchema = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['rule', 'default_acceptance'] },
    task_type: { type: 'string', enum: ['dev', 'doc', 'research', 'all'] },
    audience: { type: 'string', enum: ['manager', 'worker'] },
    scope: { type: 'string', enum: ['all', 'repo'], description: 'all=换任何仓库都成立的通用规律；repo=只因这个仓库的结构/约定才成立' },
    repo: { type: 'string', description: '定期提炼时 scope=repo 必填：适用的仓库路径（取证据订单所在仓库）' },
    trigger: str,
    rule: str,
    evidence_orders: strArr,
  },
  required: ['kind', 'task_type', 'audience', 'scope', 'trigger', 'rule', 'evidence_orders'],
};

export const MANAGER_SCHEMA = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['draft_contract', 'ask_user', 'dispatch', 'verify_result', 'reconcile'] },
    judgment: { type: 'string', description: '本轮判断的简述（进时间线，给签字人看）' },
    // draft_contract
    kind: { type: 'string', enum: ['small', 'probe', 'delivery'] },
    task_type: { type: 'string', enum: ['dev', 'doc', 'research'] },
    title: str,
    small_category: str,
    important: { type: 'boolean', description: '重要订单：验收时加冷验证' },
    // ask_user
    question: str,
    options: strArr,
    package: { type: 'object', properties: { category: str, tried: str, evidence: str } },
    // dispatch
    instruction_file: str,
    tool_profile: { type: 'string', enum: ['readonly', 'dev', 'doc', 'research'], description: 'dispatch 时必填：工人的工具档位，按契约授权边界填' },
    timeout_minutes: { type: 'number' },
    forbidden_paths: strArr,
    extra_bash: strArr,
    failure_class: str,
    changed_variable: str,
    // verify_result
    pass: { type: 'boolean' },
    evidence_file: str,
    failed_items: strArr,
    // reconcile
    reconcile_file: str,
    candidates: { type: 'array', items: candidateSchema },
  },
  required: ['action', 'judgment'],
};

export const COLD_SCHEMA = {
  type: 'object',
  properties: { pass: { type: 'boolean' }, evidence_file: str, failed_items: strArr, judgment: str },
  required: ['pass', 'evidence_file', 'failed_items', 'judgment'],
};

export const DISTILL_SCHEMA = {
  type: 'object',
  properties: { judgment: str, candidates: { type: 'array', items: candidateSchema }, retire_ids: strArr },
  required: ['judgment', 'candidates', 'retire_ids'],
};

export function rulesFor(taskType: TaskType | undefined, audience: Lesson['audience'], repo: string): string {
  const today = new Date().toISOString().slice(0, 10);
  const rules = store.lessons().filter((l) => applies(l, { taskType, audience, repo }));
  if (!rules.length) return '（暂无）';
  const line = (l: Lesson) => `- [${l.id}${l.review_by && l.review_by < today ? '｜已过复核日期，谨慎使用' : ''}] 触发：「${l.trigger}」→ ${l.rule}`;
  const plain = rules.filter((l) => l.kind !== 'default_acceptance');
  const acc = rules.filter((l) => l.kind === 'default_acceptance');
  const out: string[] = [];
  if (plain.length) out.push(`### 规则（照做）\n${plain.map(line).join('\n')}`);
  if (acc.length) {
    out.push(
      audience === 'manager'
        ? `### 默认验收项（起草契约时逐条判断：触发条件是否对得上、工人环境是否做得到；在附件「验收」里写采纳/改写/不适用及原因，签字页「套用的教训」列编号。不许照抄）\n${acc.map(line).join('\n')}`
        : `### 默认验收项\n${acc.map(line).join('\n')}`,
    );
  }
  return out.join('\n\n');
}

function header(o: Order, dir: string, phase: ManagerTaskKind): string {
  return [
    `# 订单 ${o.id}｜当前阶段：${phase}`,
    `本轮允许的动作：${ACTIONS_BY_PHASE[phase].join(' / ')}（用结构化输出返回）`,
    '语言：一律用中文写（judgment、问题与选项、契约、指令、证据表、对账、教训）。代码、命令、路径保持原样。',
    '',
    `- 本单目录（你只能在这里写 .md）：${dir}`,
    `- 目标仓库：${o.repo}${o.git ? `\n- 本单分支 worktree：${o.git.worktree}（分支 ${o.git.branch}，基线 ${o.git.base.slice(0, 10)}）` : ''}`,
    `- 契约模板：${join(LAW, 'templates')}`,
    o.contract.versions.length
      ? `- 已签字契约（冻结，最新版）：${o.contract.versions.at(-1)!.file}`
      : '- 尚无已签字契约',
    '',
    '工具规矩：找文件用 Glob，搜内容用 Grep，读文件用 Read（这三个不受限，优先用）。Bash 只允许单条白名单命令（如 git log / git diff / git show / git status / git ls-files / ls / wc），不许 cd、&&、管道、重定向、git -C。被「工厂授权边界」拒绝就是边界：换允许的工具，不要换个写法重试。',
    '本轮是**全新会话**：你没有前几轮的记忆，订单的全部状态都在本单目录的文件和下面的「订单历程」里。需要细节就读文件，不要凭空推断。',
    `- 本单目录现有文件：${orderFiles(dir)}`,
    '',
    `## 仓库文件清单（git ls-files，${o.git ? '本单 worktree' : '目标仓库'}；不用再逐个 ls）`,
    repoFiles(o.git?.worktree ?? o.repo),
    '',
    '## 订单历程（时间线摘要，最近 25 条）',
    timeline(o),
    '',
    '## 原始需求（原文）',
    o.requirement,
    o.source ? `\n来源/票号：${o.source}` : '',
    o.pointers ? `\n相关文件指针：${o.pointers}` : '',
    '',
    imageNote(o, 'manager'),
    `## 适用的已签字规则（厂长工位，${o.contract.task_type ?? '未定类型'}）`,
    rulesFor(o.contract.task_type, 'manager', o.repo),
  ].join('\n');
}

function orderFiles(dir: string): string {
  try {
    return readdirSync(dir).filter((f) => f.endsWith('.md')).sort().join('、') || '（无）';
  } catch {
    return '（无）';
  }
}

/** 仓库文件清单直接给厂长，省掉逐目录 ls 的十来轮往返 */
function repoFiles(dir: string, max = 300): string {
  try {
    const files = execFileSync('git', ['ls-files'], { cwd: dir, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 }).trim().split('\n').filter(Boolean);
    const shown = files.slice(0, max).join('\n');
    return files.length > max ? `${shown}\n…（共 ${files.length} 个，只列前 ${max} 个；其余用 Glob 查）` : shown || '（空仓库）';
  } catch {
    return '（读取失败，用 Glob 查）';
  }
}

function timeline(o: Order): string {
  return (
    o.events
      .filter((e) => e.type !== 'manager_wake')
      .slice(-25)
      .map((e) => `- ${e.at.slice(5, 16).replace('T', ' ')} [${e.by}] ${e.msg.replace(/\s+/g, ' ').slice(0, 300)}`)
      .join('\n') || '（无）'
  );
}

function userAnswer(p: Record<string, unknown>): string {
  const parts: string[] = [];
  if (p.user_answer) parts.push(`## 签字人的回答/指示\n${p.user_answer}`);
  if (p.feedback) parts.push(`## 签字人打回的意见（据此修改）\n${p.feedback}`);
  return parts.join('\n\n');
}

export function managerPrompt(o: Order, dir: string, kind: ManagerTaskKind, p: Record<string, unknown>): string {
  const parts = [header(o, dir, kind)];
  switch (kind) {
    case 'triage': {
      const wl = store.whitelist();
      const draft = join(dir, `contract-draft-v${o.contract.versions.length + 1}.md`);
      parts.push(
        '## 本轮任务：入口分诊 + 起草契约',
        p.post_probe
          ? `探针已完成，地图在：${p.probe_report}\n探针验收证据：${p.probe_evidence}\n根据地图起草**交付契约**（kind 只能是 delivery 或 small）；若地图显示不值得做/还说不清，用 ask_user 把出口选项交给签字人。`
          : '按守则「入口分诊」判断小单/交付/探针，起草对应契约。',
        `草稿写到：${draft}（返回 draft_contract 前必须已写好；调度器会校验：签字页六项齐全不空、≤12 行，附件里「验收」「范围外」等不为空）。签字页是签字人唯一会读的部分，取舍和假设必须写在那里。`,
        `小单白名单（kind=small 时 small_category 必须是其中之一，类别预设的工具档位不得扩大）：\n${wl.entries.map((e) => `- ${e.category}（${e.task_type}/${e.profile}）：${e.description}`).join('\n')}`,
        `目标仓库 .factory.json：确定性检查命令 ${JSON.stringify(repoConfig(o.repo).checks ?? [])}，工人可跑命令前缀 ${JSON.stringify(repoConfig(o.repo).bash ?? [])}。验收的「验证方式」请用这些命令写。`,
        `工具档位：\n${Object.entries(PROFILE_DESC).map(([k, v]) => `- ${k}：${v}`).join('\n')}`,
        o.contract.versions.length ? `已有签字版本：${o.contract.versions.map((v) => v.file).join(', ')}。改范围要在新版「变更记录」里记一笔。` : '',
        discussPromptNote({ discuss_first: o.discuss_first, hasUserAnswer: !!p.user_answer, postProbe: !!p.post_probe }),
      );
      break;
    }
    case 'dispatch':
    case 'failure':
    case 'blocked':
    case 'rework': {
      const n = o.instructions.length + 1;
      const instr = join(dir, `instruction-${n}.md`);
      const repoCfg = repoConfig(o.git?.worktree ?? o.repo);
      const last = o.runs.at(-1);
      if (kind === 'dispatch') parts.push('## 本轮任务：按已签字契约派工', '契约刚签字。写派工指令，然后返回 dispatch。');
      if (kind === 'failure')
        parts.push(
          '## 本轮任务：工人失败，按失败回路处理',
          `上一次尝试（第 ${last?.n} 次，结果 ${last?.outcome}）：${last?.outcome_detail ?? ''}`,
          `工人报告：${last?.report_file}（可能不存在）\n工人日志：${last?.log_file}\n授权审计（哪些调用被拒）：${last?.policy_file?.replace(/\.json$/, '.audit.jsonl')}`,
          `本周期已用尝试 ${o.attempts}/${p.max_attempts}。先分类（明失败/静默失败），重试必须换变量；判断重试无望就 ask_user 升级。`,
        );
      if (kind === 'blocked')
        parts.push(
          '## 本轮任务：工人报告 BLOCKED（提问）',
          `工人报告：${last?.report_file}`,
          '契约授权边界内 → 写新指令继续（dispatch）；超出边界 → ask_user，带齐升级包裹（分类/试过什么/证据/选项）。',
        );
      if (kind === 'rework')
        parts.push(
          '## 本轮任务：验收未通过，返工',
          `未通过项：\n${((p.failed_items as string[]) ?? []).map((x) => `- ${x}`).join('\n')}`,
          o.verify?.evidence_file ? `证据表：${o.verify.evidence_file}` : '',
          '只针对未通过项写返工指令，不整单重来。',
          Array.isArray(p.conflict_files) && p.conflict_files.length
            ? `【合并冲突】终验合并时与主线冲突。调度器已在本单 worktree 里执行了 git merge（最新主线），冲突文件里留有 <<<<<<< / ======= / >>>>>>> 标记：${(p.conflict_files as string[]).join('、')}。先读这些文件，弄清主线那边加了什么（看时间线和 git log），再写指令：让工人在每处冲突保留双方意图、删掉全部冲突标记、跑检查命令。工人不碰 git，调度器会提交并完成这次合并。`
            : '',
        );
      parts.push(
        `指令写到：${instr}（必须先落盘，调度器只发送这个文件）`,
        o.dispatch ? `上一次派工设置：档位 ${o.dispatch.profile}，超时 ${o.dispatch.timeout_minutes} 分钟，不许动 ${o.dispatch.forbidden_paths.join(', ') || '无'}` : '',
        o.contract.kind === 'small' ? `小单：tool_profile 必须是白名单类别「${o.contract.small_category}」的预设档位。` : '',
        o.contract.kind === 'probe' && o.contract.phase === 'probe' ? '探针阶段：tool_profile 必须是 readonly（或 research）。' : '',
        `工人报告会写到：${join(dir, `report-${o.runs.length + 1}.md`)}（调度器会告诉工人；指令里不要另定报告位置）。每次尝试工人都写一份**完整的新报告**，旧报告只读——返工/重试时让工人在新报告里写全部内容，不要让它去改旧报告。`,
        `目标仓库 .factory.json：确定性检查命令 ${JSON.stringify(repoCfg.checks ?? [])}；dev 工人可跑的 Bash 命令前缀 ${JSON.stringify(repoCfg.bash ?? [])}（另有只读 git/ls/wc）。指令里只能让工人跑这些命令，其他命令会被 hook 拒绝。`,
        'forbidden_paths 填契约「不许动的模块」（仓库相对路径）。extra_bash 只能填目标仓库 .factory.json 里 bash 声明过的命令前缀，其余会被调度器丢弃。',
      );
      break;
    }
    case 'verify': {
      const last = o.runs.at(-1)!;
      const ev = join(dir, `evidence-${last.n}.md`);
      parts.push(
        '## 本轮任务：验收（对照契约逐条出证据表）',
        `工人报告：${last.report_file}`,
        `diff：在 worktree 里运行 git diff ${o.git?.base.slice(0, 12)}..HEAD`,
        '## 确定性检查结果（不可被你的判断覆盖）',
        ...(o.verify?.checks ?? []).map((c) => `- [${c.ok ? '通过' : '不通过'}] ${c.name}${c.output ? `\n  ${c.output.split('\n').slice(-8).join('\n  ')}` : ''}`),
        `证据表写到：${ev}，格式：| 验收项 | 证据 | 通过与否 |`,
        o.contract.kind === 'probe' && o.contract.phase === 'probe' ? '这是探针：验的是地图本身（按时、未知项已分类、无未标注假设）。' : '',
      );
      break;
    }
    case 'reconcile': {
      const rf = join(dir, 'reconcile.md');
      const userEvents = o.events.filter((e) => e.by === 'user').map((e) => `- ${e.at.slice(0, 16)} ${e.msg}`);
      parts.push(
        '## 本轮任务：验收对账 + 候选教训',
        '订单已终验合并。拿契约逐条对交付物，写对账记录，提候选教训。',
        `签字人在本单的全部介入（最硬的标签）：\n${userEvents.join('\n') || '（无）'}`,
        `本单尝试记录：\n${o.runs.map((r) => `- 第 ${r.n} 次：${r.outcome} ${r.outcome_detail ?? ''}`).join('\n')}`,
        `对账记录写到：${rf}`,
        `每条候选都要判断 scope：换到任何仓库都成立的通用规律 → all；只因本仓库（${o.repo}）的目录结构、文件名、约定才成立 → repo（会只对这个仓库生效）。拿不准就选 repo。`,
        `已有规则库：${join(dir, '..', '..', 'lessons', 'rules.md')}（避免提重复的候选）`,
      );
      break;
    }
  }
  const ua = userAnswer(p);
  if (ua) parts.push(ua);
  return parts.filter(Boolean).join('\n\n');
}

export function workerPrompt(o: Order, instructionFile: string, reportFile: string): string {
  const c = o.contract.versions.at(-1)!;
  return [
    `# 派工：订单 ${o.id}`,
    '语言：报告一律用中文写；代码、命令、路径、测试输出原文保持原样。',
    '工具规矩：找文件用 Glob，搜内容用 Grep，读文件用 Read（这三个不受限，优先用）。Bash 只允许单条白名单命令（只读 git、ls、wc，以及目标仓库 .factory.json 声明的测试/检查命令），不许 cd、&&、管道、重定向、git -C。被「工厂授权边界」拒绝就是边界：换允许的工具，不要换个写法重试。',
    `已签字契约（版本 v${c.version}，签字人 ${c.signed_by}，sha256 ${c.sha256.slice(0, 12)}）：${c.file}`,
    `派工指令：${instructionFile}`,
    `你的工作目录：本单分支 worktree（当前目录）`,
    `报告写到：${reportFile}（第一行 STATUS: DONE / FAILED / BLOCKED）`,
    '',
    '先读契约，再读指令，然后开工。',
    '',
    imageNote(o, 'worker'),
    `## 适用的已签字规则（工人工位）\n${rulesFor(o.contract.task_type, 'worker', o.repo)}`,
  ].join('\n');
}

export function coldPrompt(o: Order, diffFile: string, checksFile: string, outFile: string, reportFile: string): string {
  return [
    `# 冷验证：订单 ${o.id}`,
    '语言：证据表和结论一律用中文写。',
    `已签字契约：${o.contract.versions.at(-1)!.file}`,
    `diff：${diffFile}`,
    `确定性检查结果：${checksFile}`,
    `工人报告（仅作参考，保持怀疑）：${reportFile}`,
    `证据表写到：${outFile}，格式：| 验收项 | 证据 | 通过与否 |`,
  ].join('\n');
}
