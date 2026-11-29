/**
 * 调度器：工厂的身体和时钟（确定性程序）。
 * - 监视工单，在正确的时间唤醒厂长（每个阶段一轮 claude -p，续接同一个厂长 session）
 * - dispatch 异步：厂长返回派工决定后本轮结束；调度器拉起工人，工人结束再唤醒厂长
 * - 心跳/超时/重试计数/状态全由调度器记录（工单 JSON 单写者）
 */
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runClaude } from './claude.ts';
import { contractGate, reportStatus, runChecks } from './checks.ts';
import { CONTRACTS, LAW, LESSONS, loadConfig } from './config.ts';
import { discussProblem } from './discuss.ts';
import { beginConflictMerge, commitAll, diff, ensureWorktree, merge, MergeConflictError, removeWorktree, repoProblem } from './git.ts';
import { notify } from './notify.ts';
import { stopPreview } from './preview.ts';
import { coldVerifierPolicy, managerPolicy, PROFILES, type Profile, settingsFor, workerPolicy } from './policy.ts';
import { ACTIONS_BY_PHASE, COLD_SCHEMA, coldPrompt, DISTILL_SCHEMA, MANAGER_SCHEMA, managerPrompt, workerPrompt } from './prompts.ts';
import { saveImages, type ParsedImage } from './attachments.ts';
import { candidateScope } from './lessons.ts';
import { now, orderDir, sha256, store } from './store.ts';
import type { ContractKind, Lesson, ManagerTask, ManagerTaskKind, Order, Status, TaskType, Waiting } from './types.ts';

const cfg = () => loadConfig();
const managersRunning = new Set<string>();
const workersRunning = new Map<string, number>(); // order id -> pid
const workerQueue: string[] = [];
let distilling = false;
/** 调度器正在退出：此后任何中断都不算失败、不改订单状态，交给重启后的 recover() */
let shuttingDown = false;
export function beginShutdown() {
  shuttingDown = true;
}

const STATUS_FOR_TASK: Record<ManagerTaskKind, Status> = {
  triage: 'TRIAGING',
  dispatch: 'DISPATCHING',
  failure: 'DISPATCHING',
  blocked: 'DISPATCHING',
  rework: 'DISPATCHING',
  verify: 'VERIFYING',
  reconcile: 'RECONCILING',
};

function law(name: string) {
  return readFileSync(join(LAW, name), 'utf8');
}

function queueTask(o: Order, kind: ManagerTaskKind, payload: Record<string, unknown> = {}) {
  o.task = { kind, payload, tries: 0, queued_at: now() };
  o.waiting = null;
  o.status = STATUS_FOR_TASK[kind];
}

function setWaiting(id: string, w: Omit<Waiting, 'since'>, msg: string) {
  if (shuttingDown) return;
  store.update(id, (o) => {
    o.task = null;
    o.waiting = { ...w, since: now() };
    o.status = 'WAITING_USER';
  });
  store.event(id, 'waiting_user', 'scheduler', msg, w);
  notify(store.get(id)!, msg);
}

// ======================= 主循环 =======================

export function start() {
  recover();
  setInterval(tick, 2000);
  tick();
}

/** 重启恢复：中断的工人按静默失败处理；中断的厂长轮次重新跑 */
function recover() {
  for (const o of store.list()) {
    if (o.manager.running) store.update(o.id, (x) => (x.manager.running = false));
    const run = o.runs.at(-1);
    if (run && !run.ended_at) {
      if (run.pid) {
        try {
          process.kill(-run.pid, 'SIGKILL');
        } catch {}
      }
      if (run.pid || o.status === 'WORKING') {
        store.update(o.id, (x) => {
          const r = x.runs.at(-1)!;
          r.ended_at = now();
          r.outcome = 'CRASHED';
          r.outcome_detail = '调度器重启时工人仍在运行，已终止（静默失败）';
        });
        store.event(o.id, 'worker_crashed', 'scheduler', '调度器重启：中断的工人按静默失败处理');
        void afterWorkerFailure(o.id);
        continue;
      }
    }
    if (o.worker_queued) workerQueue.push(o.id);
  }
}

/** 导出仅供测试 */
export function tick() {
  for (const o of store.list()) {
    if (!o.task || o.manager.running || managersRunning.has(o.id)) continue;
    if (o.status === 'DRAFT' || o.status === 'HANDOVER' || o.status === 'CANCELLED') continue;
    if (managersRunning.size >= cfg().maxManagers) break;
    const retryAfter = (o.task.payload._retry_after as string | undefined) ?? '';
    if (retryAfter && retryAfter > now()) continue;
    // 对账在交付之后，便宜且是学习回路的原料，不受预算拦截
    if (o.task.kind !== 'reconcile' && overBudget(o)) {
      budgetStop(o.id, { resume_kind: o.task.kind, resume_payload: o.task.payload });
      continue;
    }
    void runManager(o.id);
  }
  while (workerQueue.length && workersRunning.size < cfg().maxWorkers) {
    const id = workerQueue.shift()!;
    const o = store.get(id);
    if (!o || o.status !== 'WORKING' || !o.worker_queued) continue;
    if (overBudget(o)) {
      store.update(id, (x) => (x.worker_queued = false));
      budgetStop(id, { resume_worker: true });
      continue;
    }
    void startWorker(id);
  }
}

// ======================= 预算 =======================

export const budgetOf = (o: Order) => o.budget_usd ?? cfg().maxOrderUsd;
const overBudget = (o: Order) => o.cost_usd >= budgetOf(o);

/** 预算用完：停下来升级给签字人，不再闷头烧钱 */
function budgetStop(id: string, resume: { resume_kind?: ManagerTaskKind; resume_payload?: Record<string, unknown>; resume_worker?: boolean }) {
  const o = store.get(id)!;
  setWaiting(
    id,
    {
      type: 'escalation',
      budget: true,
      question: `本单已花费 $${o.cost_usd.toFixed(2)}，达到预算 $${budgetOf(o).toFixed(2)}，已暂停。下一步原本是：${resume.resume_worker ? '拉起工人' : `厂长 ${resume.resume_kind}`}。`,
      options: [`追加预算 $${cfg().maxOrderUsd} 继续`, '取消订单'],
      package: { category: '预算用完', tried: o.runs.map((r) => `第${r.n}次:${r.outcome ?? '进行中'}`).join('，') || '尚未派工', evidence: `厂长 $${o.manager.cost_usd.toFixed(2)}，合计 $${o.cost_usd.toFixed(2)}` },
      ...resume,
    },
    `预算用完，暂停：${o.title}`,
  );
}

// ======================= 厂长 =======================

async function runManager(id: string) {
  managersRunning.add(id);
  const o0 = store.get(id)!;
  const task = o0.task as ManagerTask;
  const dir = orderDir(id);
  mkdirSync(join(dir, 'logs'), { recursive: true });
  store.update(id, (o) => {
    o.manager.running = true;
    o.status = STATUS_FOR_TASK[task.kind];
  });
  // 每个阶段开全新会话：状态全在文件里（工件驱动），上下文不随订单滚大。
  // session_id 记最新一轮，交接讨论时续接它。
  const sessionId = randomUUID();
  store.update(id, (x) => (x.manager.session_id = sessionId));
  store.event(id, 'manager_wake', 'scheduler', `唤醒厂长：${task.kind}`);
  const o = store.get(id)!;
  const policyFile = join(dir, `policy-manager-${task.kind}-${Date.now()}.json`);
  const res = await runClaude({
    cwd: dir,
    prompt: managerPrompt(o, dir, task.kind, { ...task.payload, max_attempts: cfg().maxAttempts }),
    sessionId,
    resume: false,
    sandbox: settingsFor(managerPolicy(dir, o.repo, o.git?.worktree), policyFile),
    appendSystemPrompt: law('AGENTS.md'),
    jsonSchema: MANAGER_SCHEMA,
    addDirs: [o.repo, LAW, CONTRACTS, LESSONS, ...(o.git ? [o.git.worktree] : [])],
    model: cfg().managerModel,
    effort: cfg().managerEffort,
    timeoutMs: cfg().managerTimeoutMin * 60_000,
    stallMs: cfg().stallMinutes * 60_000,
    logFile: join(dir, 'logs', 'manager.jsonl'),
  });
  store.update(id, (x) => {
    x.manager.running = false;
    x.manager.started = x.manager.started || !!res.sessionId;
    x.manager.cost_usd += res.costUsd;
    x.cost_usd += res.costUsd;
  });
  // 处理结果期间（可能含冷验证等长耗时步骤）本单仍占着厂长名额，
  // 否则 task 还挂着、主循环会重复唤醒厂长做同一阶段
  try {
    if (shuttingDown || res.outcome === 'SHUTDOWN') return; // 任务原样保留，重启后重跑
    if (store.get(id)!.status === 'CANCELLED') return;
    const out = res.structured;
    let problem: string | undefined;
    if (!res.ok) problem = `厂长调用失败（${res.outcome}）：${res.error}`;
    else if (!out || !ACTIONS_BY_PHASE[task.kind].includes(out.action)) problem = `厂长返回了本阶段不允许的动作：${out?.action}`;
    if (!problem) {
      try {
        problem = await handleManager(id, task, out);
      } catch (e) {
        problem = `处理厂长结果出错：${(e as Error).message}`;
      }
    }
    if (problem) managerProblem(id, task, problem);
  } finally {
    managersRunning.delete(id);
  }
}

/** 厂长出错：重试最多 3 次（带退避），然后升级给签字人 */
function managerProblem(id: string, task: ManagerTask, problem: string) {
  if (shuttingDown) return;
  const tries = task.tries + 1;
  store.event(id, 'manager_problem', 'scheduler', problem);
  if (tries >= 3) {
    setWaiting(
      id,
      {
        type: 'escalation',
        question: `厂长在「${task.kind}」阶段连续 ${tries} 次未能给出有效结果。最后一次：${problem}`,
        options: ['重试该阶段', '取消订单'],
        package: { category: '厂长故障', tried: `${tries} 次`, evidence: problem },
        resume_kind: task.kind,
        resume_payload: task.payload,
      },
      '厂长连续失败，升级给签字人',
    );
    return;
  }
  store.update(id, (o) => {
    o.manager.failures++;
    o.task = {
      ...task,
      tries,
      payload: { ...task.payload, _retry_after: new Date(Date.now() + 30_000 * tries).toISOString(), feedback: `上一轮的问题（必须修正）：${problem}` },
    };
  });
}

async function handleManager(id: string, task: ManagerTask, out: any): Promise<string | undefined> {
  const o = store.get(id)!;
  const dir = orderDir(id);
  store.event(id, `manager_${out.action}`, 'manager', out.judgment ?? '', out);

  if (out.action === 'ask_user') {
    setWaiting(
      id,
      {
        type: task.kind === 'failure' || task.kind === 'blocked' ? 'escalation' : 'question',
        question: out.question ?? '(厂长未写问题)',
        options: out.options ?? [],
        package: out.package,
        resume_kind: task.kind,
        resume_payload: stripInternal(task.payload),
      },
      `厂长需要签字人决定：${(out.question ?? '').slice(0, 60)}`,
    );
    return;
  }

  switch (task.kind) {
    case 'triage': {
      const expected = join(dir, `contract-draft-v${o.contract.versions.length + 1}.md`);
      if (!existsSync(expected)) return `契约草稿不在指定路径 ${expected}`;
      const kind = out.kind as ContractKind;
      if (!kind) return 'draft_contract 缺少 kind';
      const discuss = discussProblem({ discuss_first: o.discuss_first, hasUserAnswer: !!task.payload.user_answer, postProbe: !!task.payload.post_probe, kind });
      if (discuss) return discuss;
      if (task.payload.post_probe && kind === 'probe') return '探针完成后必须起草交付契约（delivery/small），继续探请用 ask_user 让签字人选出口';
      let taskType = out.task_type as TaskType | undefined;
      if (kind === 'small') {
        const entry = store.whitelist().entries.find((e) => e.category === out.small_category);
        if (!entry) return `small_category「${out.small_category}」不在小单白名单内——不在白名单就不是小单，请按交付/探针契约起草`;
        taskType = entry.task_type;
      }
      const gate = contractGate(readFileSync(expected, 'utf8'), kind);
      if (!gate.ok) return `契约草稿过不了关卡：${gate.problems.join('；')}`;
      store.update(id, (x) => {
        x.title = out.title || x.title;
        x.important = x.important || !!out.important;
        x.contract.kind = kind;
        x.contract.task_type = taskType ?? 'dev';
        x.contract.small_category = kind === 'small' ? out.small_category : undefined;
        x.contract.draft_file = expected;
      });
      setWaiting(id, { type: 'sign_contract' }, `契约草稿待签字：${kindName(kind)}「${out.title ?? o.title}」`);
      return;
    }

    case 'dispatch':
    case 'failure':
    case 'blocked':
    case 'rework': {
      const n = o.instructions.length + 1;
      const expected = join(dir, `instruction-${n}.md`);
      if (!existsSync(expected) || !readFileSync(expected, 'utf8').trim()) return `派工指令必须先落盘到 ${expected}（先落盘、再发送）`;
      // 档位必须每次显式给出：漏填时不静默套默认值（曾导致 dev 契约被派成 readonly，白跑一轮）
      if (!out.tool_profile) return `dispatch 必须填写 tool_profile（readonly/dev/doc/research），按契约「授权边界」里的工具档位填`;
      let profile = out.tool_profile as Profile;
      if (!PROFILES.includes(profile)) return `未知的工具档位 ${profile}`;
      if (o.contract.kind === 'small') {
        const entry = store.whitelist().entries.find((e) => e.category === o.contract.small_category);
        if (entry && profile !== entry.profile) {
          store.event(id, 'policy_override', 'scheduler', `小单档位不得扩大：${profile} → ${entry.profile}`);
          profile = entry.profile as Profile;
        }
      }
      if (o.contract.phase === 'probe' && !['readonly', 'research'].includes(profile)) {
        store.event(id, 'policy_override', 'scheduler', `探针阶段只能只读：${profile} → readonly`);
        profile = 'readonly';
      }
      const text = readFileSync(expected, 'utf8');
      store.update(id, (x) => {
        x.instructions.push({
          n,
          file: expected,
          sha256: sha256(text),
          written_at: now(),
          attempt_kind: task.kind === 'dispatch' ? 'first' : task.kind === 'blocked' ? 'continue' : task.kind === 'rework' ? 'rework' : 'retry',
        });
        x.dispatch = {
          profile,
          timeout_minutes: Math.max(1, Math.min(240, Number(out.timeout_minutes) || cfg().defaultWorkerTimeoutMin)),
          forbidden_paths: out.forbidden_paths ?? x.dispatch?.forbidden_paths ?? [],
          extra_bash: out.extra_bash ?? [],
        };
        x.task = null;
        x.status = 'WORKING';
        x.worker_queued = true;
      });
      if (out.changed_variable) store.event(id, 'retry_variable', 'manager', `失败分类：${out.failure_class ?? '-'}；本次换的变量：${out.changed_variable}`);
      workerQueue.push(id);
      return;
    }

    case 'verify': {
      const last = o.runs.at(-1)!;
      const checksOk = (o.verify?.checks ?? []).every((c) => c.ok);
      let pass = !!out.pass && checksOk;
      let failed: string[] = out.failed_items ?? [];
      if (out.pass && !checksOk) {
        failed = [...failed, ...o.verify!.checks.filter((c) => !c.ok).map((c) => `确定性检查不过：${c.name}`)];
        store.event(id, 'check_override_blocked', 'scheduler', '厂长判通过但确定性检查不过——以确定性检查为准');
      }
      store.update(id, (x) => {
        x.verify!.evidence_file = out.evidence_file;
        x.verify!.pass = pass;
        x.verify!.failed_items = failed;
      });
      if (pass && o.important && o.contract.phase === 'production') {
        const cold = await coldVerify(id);
        if (cold === null) return; // 调度器退出中断了冷验证：不算不通过，重启后重跑 verify
        if (!cold.pass) {
          pass = false;
          failed = cold.failed_items.map((f) => `冷验证：${f}`);
          store.update(id, (x) => {
            x.verify!.pass = false;
            x.verify!.failed_items = failed;
          });
        }
      }
      if (pass) {
        if (o.contract.phase === 'probe') {
          store.update(id, (x) => queueTask(x, 'triage', { post_probe: true, probe_report: last.report_file, probe_evidence: out.evidence_file }));
          store.event(id, 'probe_done', 'scheduler', '探针地图验收通过 → 起草交付契约');
        } else {
          setWaiting(id, { type: 'final_accept' }, `厂长验收通过，待签字人终验：${o.title}`);
        }
        return;
      }
      afterAttemptFailed(id, 'rework', { failed_items: failed }, `验收未通过：${failed.join('；')}`);
      return;
    }

    case 'reconcile': {
      const cands: Lesson[] = (out.candidates ?? []).map((c: any) => ({
        ...c,
        id: `L-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        status: 'candidate',
        created_at: now(),
        evidence_orders: c.evidence_orders?.length ? c.evidence_orders : [id],
        ...candidateScope({ scope: c.scope }, o.repo), // 仓库专属只能是本单仓库
      }));
      if (cands.length) store.saveLessons([...store.lessons(), ...cands]);
      store.update(id, (x) => {
        x.reconcile_file = out.reconcile_file;
        x.lesson_ids.push(...cands.map((c) => c.id));
        x.task = null;
        x.status = 'DONE';
      });
      store.event(id, 'done', 'scheduler', `订单关闭；候选教训 ${cands.length} 条进候选池`);
      return;
    }
  }
}

function stripInternal(p: Record<string, unknown>) {
  const { _retry_after, feedback, ...rest } = p;
  return rest;
}

const kindName = (k: ContractKind) => ({ small: '小单契约', probe: '探针契约', delivery: '交付契约' })[k];

// ======================= 工人 =======================

async function startWorker(id: string) {
  const o0 = store.get(id)!;
  const dir = orderDir(id);
  const instr = o0.instructions.at(-1)!;
  // 先落盘、再发送：发送前核对指令文件没被改过
  if (sha256(readFileSync(instr.file, 'utf8')) !== instr.sha256) {
    store.event(id, 'instruction_tampered', 'scheduler', '指令文件在登记后被改动，拒绝发送');
    store.update(id, (x) => {
      x.worker_queued = false;
      queueTask(x, 'dispatch', { feedback: '指令文件在登记后被改动过，请重新写一份新的指令文件' });
    });
    return;
  }
  const git = o0.git ?? (await ensureWorktree(o0.repo, id));
  const n = o0.runs.length + 1;
  const reportFile = join(dir, `report-${n}.md`);
  const policyFile = join(dir, `policy-worker-${n}.json`);
  const logFile = join(dir, 'logs', `worker-${n}.jsonl`);
  const contractFile = o0.contract.versions.at(-1)!.file;
  const d = o0.dispatch!;
  const policy = workerPolicy({ profile: d.profile as Profile, orderDir: dir, worktree: git.worktree, reportFile, forbidden: d.forbidden_paths, extraBash: d.extra_bash });
  policy.readRoots.push(contractFile);
  // 工人只能写 report，不能改指令/契约/证据等过程工件
  policy.denyWrite.push(...o0.instructions.map((i) => i.file), join(dir, 'order.json'), join(dir, 'contract-draft'), join(dir, 'evidence'));
  const timeoutMs = d.timeout_minutes * 60_000;
  const sessionId = randomUUID();
  store.update(id, (x) => {
    x.git = git;
    x.worker_queued = false;
    x.status = 'WORKING';
    x.instructions.at(-1)!.sent_at = now();
    x.runs.push({
      n,
      instruction_file: instr.file,
      report_file: reportFile,
      log_file: logFile,
      policy_file: policyFile,
      profile: d.profile,
      session_id: sessionId,
      started_at: now(),
      heartbeat_at: now(),
      deadline: new Date(Date.now() + timeoutMs).toISOString(),
    });
  });
  store.event(id, 'worker_start', 'scheduler', `拉起工人（第 ${n} 次，档位 ${d.profile}，超时 ${d.timeout_minutes} 分钟）`);
  let lastWrite = 0;
  const res = await runClaude({
    cwd: git.worktree,
    prompt: workerPrompt(store.get(id)!, instr.file, reportFile),
    sessionId,
    resume: false,
    sandbox: settingsFor(policy, policyFile),
    appendSystemPrompt: law('WORKER.md'),
    addDirs: [dir, CONTRACTS],
    model: cfg().workerModel,
    timeoutMs,
    stallMs: cfg().stallMinutes * 60_000,
    logFile,
    onStart: (pid) => {
      workersRunning.set(id, pid);
      store.update(id, (x) => (x.runs.at(-1)!.pid = pid));
    },
    onHeartbeat: (hb) => {
      if (Date.now() - lastWrite < 10_000) return;
      lastWrite = Date.now();
      store.update(id, (x) => {
        const r = x.runs.at(-1)!;
        r.heartbeat_at = hb.at;
        if (hb.summary) r.outcome_detail = `进行中：${hb.summary}`;
      });
    },
  });
  workersRunning.delete(id);
  if (store.get(id)!.status === 'CANCELLED') return;

  const rep = reportStatus(reportFile);
  let outcome: string;
  let detail: string;
  if (!res.ok && res.outcome !== 'error') {
    outcome = res.outcome; // TIMEOUT / STALLED / CRASHED / SHUTDOWN
    detail = res.error ?? '';
  } else if (!rep.status) {
    outcome = 'NO_REPORT';
    detail = res.ok ? '工人结束但没有写报告（或缺 STATUS 行）——静默失败' : `工人出错且没有报告：${res.error}`;
  } else {
    outcome = rep.status;
    detail = rep.status === 'DONE' ? '工人报告完成' : rep.text.split('\n').slice(1, 8).join(' ').slice(0, 300);
  }
  if (outcome === 'SHUTDOWN') return; // 调度器正在退出，重启时 recover() 接手
  const commit = await commitAll(git.worktree, `factory(${id}): 第 ${n} 次尝试（${outcome}）`).catch(() => undefined);
  store.update(id, (x) => {
    const r = x.runs.at(-1)!;
    r.ended_at = now();
    r.outcome = outcome;
    r.outcome_detail = detail;
    r.cost_usd = res.costUsd;
    r.commit = commit;
    r.pid = undefined;
    x.cost_usd += res.costUsd;
  });
  store.event(id, 'worker_end', 'worker', `工人结束：${outcome}${commit ? `（提交 ${commit.slice(0, 8)}）` : ''}`);

  if (outcome === 'DONE') {
    store.update(id, (x) => (x.status = 'VERIFYING'));
    const o = store.get(id)!;
    const checks = await runChecks({
      kind: o.contract.phase === 'probe' ? 'probe' : o.contract.kind!,
      taskType: o.contract.task_type!,
      worktree: git.worktree,
      base: git.base,
      reportFile,
      forbidden: d.forbidden_paths,
    });
    store.update(id, (x) => {
      x.verify = { at: now(), checks };
      queueTask(x, 'verify');
    });
    store.event(id, 'checks', 'scheduler', `确定性检查：${checks.filter((c) => c.ok).length}/${checks.length} 通过`, checks);
  } else if (outcome === 'BLOCKED') {
    store.update(id, (x) => queueTask(x, 'blocked'));
  } else {
    await afterWorkerFailure(id);
  }
}

async function afterWorkerFailure(id: string) {
  const r = store.get(id)!.runs.at(-1)!;
  afterAttemptFailed(id, 'failure', {}, `工人失败：${r.outcome} ${r.outcome_detail ?? ''}`);
}

/** 失败回路：计入重试额度，用完升级给签字人 */
function afterAttemptFailed(id: string, kind: 'failure' | 'rework', payload: Record<string, unknown>, msg: string) {
  if (shuttingDown) return;
  store.update(id, (x) => x.attempts++);
  const o = store.get(id)!;
  if (o.attempts >= cfg().maxAttempts) {
    setWaiting(
      id,
      {
        type: 'escalation',
        question: `本派工周期已尝试 ${o.attempts} 次仍未成功（重试额度用完）。最后一次：${msg}`,
        options: ['补充指示后再试（额度重置）', '修改契约（打回重拟）', '取消订单'],
        package: {
          category: kind === 'failure' ? '工人反复失败' : '反复验收不过',
          tried: o.runs.map((r) => `第${r.n}次:${r.outcome}`).join('，'),
          evidence: msg,
        },
        resume_kind: kind,
        resume_payload: payload,
      },
      `重试额度用完，升级：${o.title}`,
    );
    return;
  }
  store.update(id, (x) => queueTask(x, kind, payload));
  store.event(id, 'retry_queued', 'scheduler', `${msg}（已用 ${o.attempts}/${cfg().maxAttempts}）`);
}

// ======================= 冷验证 =======================

async function coldVerify(id: string): Promise<{ pass: boolean; failed_items: string[] } | null> {
  const o = store.get(id)!;
  const dir = orderDir(id);
  const n = o.runs.at(-1)!.n;
  const diffFile = join(dir, `cold-diff-${n}.patch`);
  const checksFile = join(dir, `cold-checks-${n}.json`);
  const outFile = join(dir, `cold-evidence-${n}.md`);
  writeFileSync(diffFile, await diff(o.git!.worktree, o.git!.base));
  writeFileSync(checksFile, JSON.stringify(o.verify?.checks ?? [], null, 2));
  store.event(id, 'cold_verify_start', 'scheduler', '重要订单：拉起冷验证员（只给契约 + diff + 检查结果）');
  const policyFile = join(dir, `policy-cold-${n}.json`);
  const res = await runClaude({
    cwd: dir,
    prompt: coldPrompt(o, diffFile, checksFile, outFile, o.runs.at(-1)!.report_file),
    sessionId: randomUUID(),
    resume: false,
    sandbox: settingsFor(coldVerifierPolicy(dir, o.git!.worktree, outFile), policyFile),
    appendSystemPrompt: law('COLD-VERIFIER.md'),
    jsonSchema: COLD_SCHEMA,
    addDirs: [CONTRACTS, o.git!.worktree],
    model: cfg().managerModel,
    timeoutMs: cfg().managerTimeoutMin * 60_000,
    stallMs: cfg().stallMinutes * 60_000,
    logFile: join(dir, 'logs', `cold-${n}.jsonl`),
  });
  store.update(id, (x) => (x.cost_usd += res.costUsd));
  if (shuttingDown || res.outcome === 'SHUTDOWN') return null;
  const out = res.structured ?? { pass: false, failed_items: [`冷验证员未给出结果：${res.error ?? res.outcome}`] };
  store.update(id, (x) => (x.verify!.cold = { pass: !!out.pass, file: outFile, at: now() }));
  store.event(id, 'cold_verify', 'cold-verifier', `冷验证：${out.pass ? '通过' : '不通过'}。${out.judgment ?? ''}`, out);
  return { pass: !!out.pass, failed_items: out.failed_items ?? [] };
}

// ======================= 签字人动作（网页 → 调度器） =======================

/** images 必须已由 parseImages 校验；只有「回复类」分支（契约打回/回复、问答、终验不通过）才会落盘并记入事件 */
export async function userAction(id: string, action: string, body: { text?: string; option?: string; images?: ParsedImage[] }): Promise<void> {
  const o = store.get(id);
  if (!o) throw new Error('订单不存在');
  const imgData = (): { images: string[] } | undefined => {
    const names = saveImages(id, body.images ?? []);
    return names.length ? { images: names } : undefined;
  };
  const signer = cfg().signerName;
  const text = (body.text ?? '').trim();
  const answer = [body.option, text].filter(Boolean).join('｜');

  if (action === 'cancel') {
    const pid = workersRunning.get(id);
    if (pid) {
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {}
    }
    await stopPreview(id); // 先停预览再动 worktree
    store.update(id, (x) => {
      x.status = 'CANCELLED';
      x.task = null;
      x.waiting = null;
      x.worker_queued = false;
    });
    if (o.git) await removeWorktree(o.repo, o.git.worktree);
    store.event(id, 'cancelled', 'user', `签字人取消订单${text ? `：${text}` : ''}`);
    return;
  }

  if (action === 'submit') {
    if (o.status !== 'DRAFT') throw new Error('只有草稿可以正式提交');
    store.update(id, (x) => {
      x.status = 'NEW';
      x.task = { kind: 'triage', payload: {}, tries: 0, queued_at: now() };
    });
    store.event(id, 'submitted', 'user', '签字人正式提交草稿，交给厂长分诊');
    return;
  }

  if (action === 'handover') {
    if (o.manager.running) throw new Error('厂长正在运行，等本轮结束再交接');
    if (!o.manager.started) throw new Error('厂长 session 还没开始过');
    store.update(id, (x) => {
      x.handover_from = x.status;
      x.status = 'HANDOVER';
    });
    store.event(id, 'handover', 'user', '暂停调度，厂长 session 交给签字人讨论');
    return;
  }
  if (action === 'reclaim') {
    if (o.status !== 'HANDOVER') throw new Error('不在交接状态');
    store.update(id, (x) => {
      x.status = x.handover_from ?? 'WAITING_USER';
      delete x.handover_from;
    });
    store.event(id, 'reclaim', 'user', `讨论结束，调度器收回控制${text ? `：${text}` : ''}`);
    return;
  }

  const w = o.waiting;
  if (!w || o.status !== 'WAITING_USER') throw new Error('该订单当前不需要签字人操作');

  if (w.type === 'sign_contract') {
    if (action === 'approve' || action === 'edit') {
      let draft = readFileSync(o.contract.draft_file!, 'utf8');
      if (action === 'edit') {
        if (!text) throw new Error('Edit 需要提交修改后的契约全文');
        draft = text;
        const edited = o.contract.draft_file!.replace(/\.md$/, '-edited.md');
        writeFileSync(edited, draft);
        store.update(id, (x) => (x.contract.draft_file = edited));
      }
      const gate = contractGate(draft, o.contract.kind!);
      if (!gate.ok) throw new Error(`契约过不了关卡，不能签字：${gate.problems.join('；')}`);
      // 先确认仓库能开分支，再落盘签字版本，避免签了字却开不了工
      const repoErr = o.git ? undefined : await repoProblem(o.repo);
      if (repoErr) throw new Error(`签字未生效：${repoErr}`);
      const version = o.contract.versions.length + 1;
      const signedAt = now();
      const signed = `${draft.trimEnd()}\n\n## 签字\n签字：${signer}　日期：${signedAt.slice(0, 10)}　（订单 ${id}，契约 v${version}，${action === 'edit' ? '签字人修改后签字' : '原稿签字'}）\n`;
      const file = join(CONTRACTS, `${id}-v${version}.md`);
      // 先开分支（可能失败），成功后才落盘签字版本
      const git = o.git ?? (await ensureWorktree(o.repo, id));
      // 未登记进订单的同名文件只可能是之前失败的残留，可以覆盖
      if (existsSync(file)) chmodSync(file, 0o644);
      writeFileSync(file, signed);
      chmodSync(file, 0o444);
      store.update(id, (x) => {
        x.git = git;
        x.contract.versions.push({ version, file, sha256: sha256(signed), signed_by: signer, signed_at: signedAt, kind: x.contract.kind! });
        x.contract.phase = x.contract.kind === 'probe' ? 'probe' : 'production';
        x.attempts = 0;
        queueTask(x, 'dispatch');
      });
      store.event(id, 'signed', 'user', `签字：${kindName(o.contract.kind!)} v${version}${action === 'edit' ? '（签字人修改后签）' : ''}`);
      return;
    }
    if (action === 'reject' || action === 'respond') {
      if (!text) throw new Error('打回/回复需要写明意见');
      const data = imgData();
      store.update(id, (x) => queueTask(x, 'triage', { feedback: text }));
      store.event(id, 'contract_rejected', 'user', `契约打回重拟：${text}`, data);
      return;
    }
  }

  if (w.type === 'question' || w.type === 'escalation') {
    if (action !== 'respond' && action !== 'approve') throw new Error('请回答问题（Respond）或取消订单');
    if (!answer) throw new Error('请写下回答或选择一个选项');
    if (w.budget) {
      if (!body.option?.startsWith('追加预算')) {
        if (/取消/.test(answer)) return userAction(id, 'cancel', { text: '预算用完，签字人取消' });
        throw new Error('预算用完：请选「追加预算」或「取消订单」');
      }
      store.update(id, (x) => {
        x.budget_usd = budgetOf(x) + cfg().maxOrderUsd;
        if (w.resume_worker) {
          x.waiting = null;
          x.status = 'WORKING';
          x.worker_queued = true;
        } else queueTask(x, w.resume_kind ?? 'triage', w.resume_payload ?? {});
      });
      if (w.resume_worker) workerQueue.push(id);
      store.event(id, 'budget_added', 'user', `追加预算，本单预算现为 $${budgetOf(store.get(id)!).toFixed(2)}`);
      return;
    }
    // 选了「取消订单」选项就直接取消，不再转给厂长（厂长没有取消动作，只会再问一遍）
    if (body.option && /^取消订单/.test(body.option)) return userAction(id, 'cancel', { text: text || '在升级/提问卡上选择了取消订单' });
    if (/修改契约|打回重拟/.test(answer)) {
      const data = imgData();
      store.update(id, (x) => queueTask(x, 'triage', { feedback: answer }));
      store.event(id, 'user_answer', 'user', `签字人：${answer}（转入重拟契约）`, data);
      return;
    }
    const kind = w.resume_kind ?? 'triage';
    const data = imgData();
    store.update(id, (x) => {
      if (w.type === 'escalation') x.attempts = 0; // 签字人介入后额度重置
      queueTask(x, kind, { ...(w.resume_payload ?? {}), user_answer: answer });
    });
    store.event(id, 'user_answer', 'user', `签字人回答：${answer}`, data);
    return;
  }

  if (w.type === 'final_accept') {
    if (action === 'approve') {
      try {
        const commit = await merge(o.repo, o.git!.branch, `factory: 合并订单 ${id}「${o.title}」（签字人 ${signer} 终验）`);
        await stopPreview(id); // 先停预览再动 worktree
        await removeWorktree(o.repo, o.git!.worktree);
        store.update(id, (x) => {
          x.merge = { at: now(), commit };
          queueTask(x, 'reconcile');
        });
        store.event(id, 'merged', 'user', `终验通过并合并（${commit.slice(0, 8)}）${text ? `：${text}` : ''}`);
      } catch (e) {
        if (e instanceof MergeConflictError) {
          // 冲突不让订单卡死：在本单 worktree 里合入最新主线，带着冲突退回返工
          await stopPreview(id);
          const { files, mainHead } = await beginConflictMerge(o.repo, o.git!.worktree);
          store.update(id, (x) => {
            x.git!.base = mainHead; // 之后的 diff/检查以最新主线为基线
            x.attempts = 0;
            queueTask(x, 'rework', {
              failed_items: [`与主线冲突，需合并双方改动：${files.join(', ')}`],
              conflict_files: files,
            });
          });
          store.event(id, 'merge_conflict', 'scheduler', `终验合并时与主线冲突（${files.join(', ')}）。主线未改动；已在本单分支合入最新主线，退回返工解决冲突，完成后重新验收`);
          return;
        }
        store.event(id, 'merge_failed', 'scheduler', `合并失败：${(e as Error).message}`);
        throw new Error(`合并失败：${(e as Error).message}`);
      }
      return;
    }
    if (action === 'reject' || action === 'respond') {
      if (!text) throw new Error('终验不通过时请写明具体哪条没过');
      await stopPreview(id); // 返工会改 worktree，先停预览
      const data = imgData();
      store.update(id, (x) => {
        x.attempts = 0;
        queueTask(x, 'rework', { failed_items: [`签字人终验不通过：${text}`], feedback: text });
      });
      store.event(id, 'final_rejected', 'user', `终验不通过：${text}`, data);
      return;
    }
  }
  throw new Error(`当前状态不支持动作 ${action}`);
}

// ======================= 学习回路 =======================

export function lessonAction(lid: string, action: string, body: { rule?: string; trigger?: string; note?: string; scope?: string }) {
  const all = store.lessons();
  const l = all.find((x) => x.id === lid);
  if (!l) throw new Error('教训不存在');
  const signer = cfg().signerName;
  if (action === 'approve' || action === 'edit') {
    if (action === 'edit') {
      if (body.rule) l.rule = body.rule;
      if (body.trigger) l.trigger = body.trigger;
    }
    l.status = 'approved';
    l.signed_by = signer;
    l.signed_at = now();
    l.review_by = new Date(Date.now() + 90 * 86400_000).toISOString().slice(0, 10);
  } else if (action === 'scope') {
    // 签字人改适用范围：仅限仓库时取原仓库，没有就取证据订单的仓库
    if (body.scope === 'all') Object.assign(l, { scope: 'all', repo: undefined });
    else {
      const repo = l.repo ?? l.evidence_orders.map((x) => store.get(x)?.repo).find(Boolean);
      if (!repo) throw new Error('找不到这条教训对应的仓库，无法设为仅限本仓库');
      Object.assign(l, { scope: 'repo', repo });
    }
  } else if (action === 'reject' || action === 'retire') {
    l.status = 'rejected';
    l.note = body.note ?? (action === 'retire' ? '签字人退役' : '签字人驳回');
  } else throw new Error(`未知动作 ${action}`);
  store.saveLessons(all);
}

export function isDistilling() {
  return distilling;
}

/** 定期提炼：从对账记录 + 候选池里找反复出现的形状，合并去重，检查反例 */
export async function distill(): Promise<void> {
  if (distilling) throw new Error('提炼正在进行');
  distilling = true;
  try {
    const reconciles = store
      .list()
      .filter((o) => o.reconcile_file && existsSync(o.reconcile_file))
      .map((o) => `- ${o.id}「${o.title}」（仓库 ${o.repo}）：${o.reconcile_file}`);
    const dir = LESSONS;
    const policyFile = join(dir, `policy-distill-${Date.now()}.json`);
    const pol = managerPolicy(dir, dir);
    pol.readRoots.push(...store.list().map((o) => orderDir(o.id)));
    pol.writeRoots = [];
    const prompt = [
      '# 定期提炼教训',
      `候选池与规则库：${join(dir, 'lessons.json')}（status=candidate 为候选，approved 为已签字规则）`,
      `对账记录：\n${reconciles.join('\n') || '（暂无）'}`,
      '任务：',
      '1. 找跨订单反复出现的形状（单次的是轶事，不提）；把重复的候选合并成一条新候选（evidence_orders 合并）。',
      '2. 签字人反复临时补的验收点 → kind=default_acceptance。',
      '每条候选判断 scope：通用规律 → all；只因某个仓库的结构/约定才成立 → repo，并在 repo 字段填那个仓库的路径（对账记录后面标了仓库）。跨仓库合并时，只有各仓库都成立才能标 all。',
      '3. 防漂移：检查已签字规则是否与新证据冲突、是否会对过去的好订单帮倒忙；建议退役的列进 retire_ids。',
      '只输出结构化结果，不写文件。',
    ].join('\n\n');
    const res = await runClaude({
      cwd: dir,
      prompt,
      sessionId: randomUUID(),
      resume: false,
      sandbox: settingsFor(pol, policyFile),
      appendSystemPrompt: law('AGENTS.md'),
      jsonSchema: DISTILL_SCHEMA,
      model: cfg().managerModel,
      timeoutMs: cfg().managerTimeoutMin * 60_000,
      stallMs: cfg().stallMinutes * 60_000,
      logFile: join(dir, 'distill.jsonl'),
    });
    if (!res.ok || !res.structured) throw new Error(res.error ?? '提炼失败');
    const all = store.lessons();
    const knownRepos = [...new Set(store.list().map((o) => o.repo))];
    for (const c of res.structured.candidates ?? []) {
      const evidenceRepo = (c.evidence_orders ?? []).map((x: string) => store.get(x)?.repo).find(Boolean);
      all.push({
        ...c,
        ...candidateScope(c, evidenceRepo, knownRepos),
        id: `L-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        status: 'candidate',
        created_at: now(),
        note: '定期提炼',
      });
    }
    for (const rid of res.structured.retire_ids ?? []) {
      const l = all.find((x) => x.id === rid);
      if (l) l.note = `厂长建议退役（待签字人决定）：${res.structured.judgment}`.slice(0, 300);
    }
    store.saveLessons(all);
  } finally {
    distilling = false;
  }
}

export function runtimeInfo() {
  return { managers: [...managersRunning], workers: [...workersRunning.keys()], queue: [...workerQueue], distilling };
}
