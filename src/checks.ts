/**
 * 确定性检查（第三步）。按任务类型分套；结果不许被 LLM 印象覆盖：
 * 任一确定性检查不过，订单就不能进终验，厂长的结论再好也没用。
 */
import { exec } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { changedFiles } from './git.ts';
import { repoConfig } from './policy.ts';
import type { CheckResult, ContractKind, TaskType } from './types.ts';

const pexec = promisify(exec);

async function runCmd(cmd: string, cwd: string): Promise<CheckResult> {
  try {
    const { stdout, stderr } = await pexec(cmd, { cwd, timeout: 10 * 60_000, maxBuffer: 10 * 1024 * 1024 });
    return { name: `命令：${cmd}`, ok: true, output: tail(stdout + stderr) };
  } catch (e: any) {
    return { name: `命令：${cmd}`, ok: false, output: tail(`${e.stdout ?? ''}${e.stderr ?? ''}\n${e.message}`) };
  }
}

const tail = (s: string) => (s.length > 4000 ? '…' + s.slice(-4000) : s);

export function reportStatus(reportFile: string): { status?: string; text: string } {
  if (!existsSync(reportFile)) return { text: '' };
  const text = readFileSync(reportFile, 'utf8');
  const m = text.match(/^\s*STATUS:\s*(DONE|FAILED|BLOCKED)\b/m);
  return { status: m?.[1], text };
}

const PROBE_MAP_ITEMS = ['一句话目标候选', '选项', '未知项', '不做', '交付契约要点'];

export async function runChecks(opts: {
  kind: ContractKind;
  taskType: TaskType;
  worktree: string;
  base: string;
  reportFile: string;
  forbidden: string[];
}): Promise<CheckResult[]> {
  const { worktree, base } = opts;
  const results: CheckResult[] = [];
  const rep = reportStatus(opts.reportFile);
  results.push({ name: '报告已落盘且状态为 DONE', ok: rep.status === 'DONE', output: rep.status ? `STATUS: ${rep.status}` : '报告缺失或无 STATUS 行' });

  const files = await changedFiles(worktree, base);
  const hit = files.filter((f) => opts.forbidden.some((p) => f === p || f.startsWith(p.replace(/\/?$/, '/'))));
  results.push({ name: '未触碰不许动的模块', ok: hit.length === 0, output: hit.length ? `越界文件：${hit.join(', ')}` : `改动文件 ${files.length} 个` });
  results.push({ name: '未修改 .factory.json', ok: !files.includes('.factory.json'), output: '' });

  if (opts.kind === 'probe') {
    results.push({ name: '探针为只读：仓库无改动', ok: files.length === 0, output: files.join(', ') || '无改动' });
    const missing = PROBE_MAP_ITEMS.filter((k) => !rep.text.includes(k));
    results.push({ name: '地图包含必备栏目', ok: missing.length === 0, output: missing.length ? `缺少：${missing.join('、')}` : '五项齐全' });
    return results;
  }

  const rc = repoConfig(worktree);
  switch (opts.taskType) {
    case 'dev':
      results.push({ name: '有代码改动', ok: files.length > 0, output: files.join(', ') });
      for (const c of rc.checks ?? []) results.push(await runCmd(c, worktree));
      if (!rc.checks?.length) results.push({ name: '仓库声明了检查命令（.factory.json checks）', ok: false, output: '目标仓库没有声明 build/lint/测试命令，开发类订单无法做确定性检查' });
      break;
    case 'doc':
      results.push({ name: '有文书改动', ok: files.length > 0, output: files.join(', ') });
      for (const c of rc.docChecks ?? []) results.push(await runCmd(c, worktree));
      break;
    case 'research': {
      results.push({ name: '调研不改仓库', ok: files.length === 0, output: files.join(', ') || '无改动' });
      const links = rep.text.match(/https?:\/\/\S+|出处[:：]/g) ?? [];
      results.push({ name: '结论带出处', ok: links.length > 0, output: `出处标记 ${links.length} 处` });
      break;
    }
  }
  return results;
}

/** 签字前的关卡：验收/范围外为空不许启动生产线 */
export function contractGate(text: string, kind: ContractKind): { ok: boolean; problems: string[] } {
  const need = kind === 'probe' ? ['要弄清的问题', '验收', '时间盒'] : ['目标', '验收', '范围外'];
  const problems: string[] = [];
  for (const key of need) {
    const body = section(text, key);
    if (body === undefined) problems.push(`缺少「${key}」一节`);
    else if (!meaningful(body)) problems.push(`「${key}」为空`);
    else if (key === '时间盒' && !/\d/.test(body)) problems.push('「时间盒」没有填具体时长');
  }
  if (/签字[:：]\s*\S/.test(text.replace(/签字[:：]\s*_+/g, ''))) problems.push('草稿里不许预填签字（签字由网页落盘）');
  return { ok: problems.length === 0, problems };
}

function section(text: string, key: string): string | undefined {
  const lines = text.split('\n');
  const idx = lines.findIndex((l) => /^#{1,4}\s/.test(l) && l.includes(key));
  if (idx < 0) return undefined;
  const out: string[] = [];
  for (let i = idx + 1; i < lines.length && !/^#{1,4}\s/.test(lines[i]); i++) out.push(lines[i]);
  return out.join('\n');
}

function meaningful(body: string): boolean {
  const stripped = body
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/[-*_□\s:：（）()]|通过条件|反例|验证方式|假设|可做|禁止/g, '');
  return stripped.length >= 4;
}
