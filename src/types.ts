export type Status =
  | 'DRAFT' // 草稿，已登记、未提交分诊
  | 'NEW' // 刚下单，等厂长分诊
  | 'TRIAGING' // 厂长分诊/起草契约中
  | 'WAITING_USER' // 等本人：签字 / 回答 / 终验
  | 'DISPATCHING' // 厂长写派工指令中
  | 'WORKING' // 工人进程在跑
  | 'VERIFYING' // 确定性检查 + 厂长验收
  | 'HANDOVER' // 厂长 session 已释放给本人讨论
  | 'RECONCILING' // 已合并，厂长对账中
  | 'DONE'
  | 'CANCELLED';

export type ContractKind = 'small' | 'probe' | 'delivery';
export type TaskType = 'dev' | 'doc' | 'research';
export type ManagerTaskKind = 'triage' | 'dispatch' | 'verify' | 'failure' | 'blocked' | 'rework' | 'reconcile';

export interface ManagerTask {
  kind: ManagerTaskKind;
  payload: Record<string, unknown>;
  tries: number;
  queued_at: string;
}

export type WaitingType = 'sign_contract' | 'question' | 'escalation' | 'final_accept';

export interface Waiting {
  type: WaitingType;
  question?: string;
  options?: string[];
  /** 升级包裹：分类 / 试过什么 / 证据 / 选项 */
  package?: { category?: string; tried?: string; evidence?: string; options?: string[] };
  /** 预算用完的升级：本人追加预算后，恢复到厂长阶段或排队等工人 */
  budget?: boolean;
  resume_worker?: boolean;
  /** 本人回答后，回到哪个厂长阶段继续 */
  resume_kind?: ManagerTaskKind;
  resume_payload?: Record<string, unknown>;
  since: string;
}

export interface ContractVersion {
  version: number;
  file: string;
  sha256: string;
  signed_by: string;
  signed_at: string;
  kind: ContractKind;
}

export interface Instruction {
  n: number;
  file: string;
  sha256: string;
  written_at: string;
  sent_at?: string;
  attempt_kind: 'first' | 'retry' | 'continue' | 'rework';
}

export interface WorkerRun {
  n: number;
  instruction_file: string;
  report_file: string;
  log_file: string;
  policy_file: string;
  profile: string;
  session_id: string;
  pid?: number;
  started_at: string;
  heartbeat_at: string;
  deadline: string;
  ended_at?: string;
  /** DONE / FAILED / BLOCKED / TIMEOUT / STALLED / CRASHED / NO_REPORT */
  outcome?: string;
  outcome_detail?: string;
  cost_usd?: number;
  commit?: string;
}

export interface CheckResult {
  name: string;
  ok: boolean;
  output: string;
}

export interface OrderEvent {
  at: string;
  type: string;
  by: 'scheduler' | 'manager' | 'worker' | 'user' | 'cold-verifier';
  msg: string;
  data?: unknown;
}

export interface Order {
  id: string;
  created_at: string;
  updated_at: string;
  status: Status;
  title: string;
  requirement: string;
  source?: string;
  pointers?: string;
  /** 下单时附的图片文件名（服务端生成，存于本单目录 attachments/） */
  requirement_images?: string[];
  repo: string;
  important: boolean;
  /** 先讨论，不要直接起草：分诊只能探针契约或 ask_user（缺省 = false，老订单无此字段） */
  discuss_first?: boolean;

  task: ManagerTask | null;
  waiting: Waiting | null;

  contract: {
    kind?: ContractKind;
    task_type?: TaskType;
    small_category?: string;
    draft_file?: string;
    versions: ContractVersion[];
    /** 探针签过后，生产要另签交付契约 */
    phase: 'none' | 'probe' | 'production';
  };

  manager: { session_id: string; started: boolean; running: boolean; cost_usd: number; failures: number };

  git?: { branch: string; worktree: string; base: string };
  dispatch?: { profile: string; timeout_minutes: number; forbidden_paths: string[]; extra_bash: string[] };

  /** 已派工、等工人名额 */
  worker_queued?: boolean;
  /** 交接前的状态 */
  handover_from?: Status;

  attempts: number;
  instructions: Instruction[];
  runs: WorkerRun[];
  verify?: {
    at: string;
    checks: CheckResult[];
    evidence_file?: string;
    pass?: boolean;
    failed_items?: string[];
    cold?: { pass: boolean; file: string; at: string };
  };
  merge?: { at: string; commit: string };
  reconcile_file?: string;
  lesson_ids: string[];
  cost_usd: number;
  /** 本单预算（缺省取配置 maxOrderUsd；签字人追加后变大） */
  budget_usd?: number;
  events: OrderEvent[];
}

export interface Lesson {
  id: string;
  status: 'candidate' | 'approved' | 'rejected';
  kind: 'rule' | 'default_acceptance';
  /** 适用范围：dev / doc / research / all，以及 manager / worker 工位 */
  task_type: TaskType | 'all';
  audience: 'manager' | 'worker';
  /** 适用仓库：all = 通用；repo = 仅限 repo 字段指定的仓库 */
  scope?: 'all' | 'repo';
  repo?: string;
  trigger: string;
  rule: string;
  evidence_orders: string[];
  created_at: string;
  signed_by?: string;
  signed_at?: string;
  review_by?: string;
  note?: string;
}

export interface WhitelistEntry {
  category: string;
  description: string;
  task_type: TaskType;
  profile: string;
}

export interface Whitelist {
  entries: WhitelistEntry[];
  signed_by?: string;
  signed_at?: string;
}
