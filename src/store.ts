/**
 * 工单 JSON 的唯一写者（单写者规则）。
 * 厂长、工人、网页都不直接改 JSON：厂长和工人只写各自的 .md 文件，
 * 网页的签字/驳回/回答作为请求进到调度器，由这里落盘。
 */
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { saveImages, type ParsedImage } from './attachments.ts';
import { DATA, LESSONS, LAW, ORDERS } from './config.ts';
import { migrateScopes } from './lessons.ts';
import type { Lesson, Order, OrderEvent, Whitelist } from './types.ts';

export const now = () => new Date().toISOString();
export const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');

function atomicWrite(path: string, data: string) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

export const orderDir = (id: string) => join(ORDERS, id);

class Store extends EventEmitter {
  private orders = new Map<string, Order>();

  load() {
    for (const id of readdirSync(ORDERS)) {
      const p = join(ORDERS, id, 'order.json');
      if (existsSync(p)) this.orders.set(id, JSON.parse(readFileSync(p, 'utf8')));
    }
  }

  list(): Order[] {
    return [...this.orders.values()];
  }

  get(id: string): Order | undefined {
    return this.orders.get(id);
  }

  create(init: Pick<Order, 'requirement' | 'source' | 'pointers' | 'repo' | 'important' | 'discuss_first' | 'title'>, opts: { draft?: boolean; images?: ParsedImage[] } = {}): Order {
    const d = new Date();
    const stamp = d.toISOString().slice(0, 10).replaceAll('-', '');
    const seq = this.list().filter((o) => o.id.startsWith(stamp)).length + 1;
    const id = `${stamp}-${String(seq).padStart(3, '0')}`;
    const o: Order = {
      id,
      created_at: now(),
      updated_at: now(),
      status: opts.draft ? 'DRAFT' : 'NEW',
      ...init,
      task: opts.draft ? null : { kind: 'triage', payload: {}, tries: 0, queued_at: now() },
      waiting: null,
      contract: { versions: [], phase: 'none' },
      manager: { session_id: randomUUID(), started: false, running: false, cost_usd: 0, failures: 0 },
      attempts: 0,
      instructions: [],
      runs: [],
      lesson_ids: [],
      cost_usd: 0,
      events: [],
    };
    mkdirSync(orderDir(id), { recursive: true });
    // 订单目录建好之后才落盘图片（含草稿）；图片已在调用前校验过
    const imgs = saveImages(id, opts.images ?? []);
    if (imgs.length) o.requirement_images = imgs;
    this.orders.set(id, o);
    // event() 经 update() 原子落盘，草稿因此立即持久化
    this.event(id, 'created', 'user', opts.draft ? '仅保存：草稿已登记，尚未提交分诊' : '下单：原始需求已收录');
    return o;
  }

  /** 唯一的修改入口：同步修改 + 原子落盘 */
  update(id: string, fn: (o: Order) => void): Order {
    const o = this.orders.get(id);
    if (!o) throw new Error(`no order ${id}`);
    fn(o);
    o.updated_at = now();
    atomicWrite(join(orderDir(id), 'order.json'), JSON.stringify(o, null, 2) + '\n');
    this.emit('change', id);
    return o;
  }

  event(id: string, type: string, by: OrderEvent['by'], msg: string, data?: unknown) {
    this.update(id, (o) => {
      o.events.push({ at: now(), type, by, msg, ...(data === undefined ? {} : { data }) });
    });
    this.emit('event', { id, type, by, msg });
  }

  // ---------- 学习回路：候选池 / 规则库 ----------
  private lessonsPath = join(LESSONS, 'lessons.json');

  lessons(): Lesson[] {
    return existsSync(this.lessonsPath) ? JSON.parse(readFileSync(this.lessonsPath, 'utf8')) : [];
  }

  /** 旧教训补上适用范围（按证据订单的仓库收窄），启动时调用一次 */
  migrateLessons() {
    const all = this.lessons();
    if (migrateScopes(all, (id) => this.orders.get(id)?.repo)) this.saveLessons(all);
  }

  saveLessons(all: Lesson[]) {
    atomicWrite(this.lessonsPath, JSON.stringify(all, null, 2) + '\n');
    // 已签字规则同时渲染成一份人读的规则库
    const approved = all.filter((l) => l.status === 'approved');
    const md = [
      '# 规则库（已签字教训，自动生成，勿手改）',
      '',
      ...approved.map(
        (l) =>
          `## ${l.id}（${l.kind === 'default_acceptance' ? '默认验收项' : '规则'}｜${l.task_type}｜${l.audience}｜${l.scope === 'repo' ? `仅限 ${l.repo}` : '通用'}）\n- 触发条件：${l.trigger}\n- 规则：${l.rule}\n- 证据订单：${l.evidence_orders.join(', ')}\n- 签字：${l.signed_by} ${l.signed_at?.slice(0, 10)}｜复核日期：${l.review_by}\n`,
      ),
    ].join('\n');
    atomicWrite(join(LESSONS, 'rules.md'), md);
    this.emit('change', '*lessons');
  }

  // ---------- 小单白名单 ----------
  private whitelistPath = join(LESSONS, '..', 'small-whitelist.json');

  whitelist(): Whitelist {
    if (existsSync(this.whitelistPath)) return JSON.parse(readFileSync(this.whitelistPath, 'utf8'));
    return JSON.parse(readFileSync(join(LAW, 'small-whitelist.default.json'), 'utf8'));
  }

  saveWhitelist(w: Whitelist) {
    atomicWrite(this.whitelistPath, JSON.stringify(w, null, 2) + '\n');
    this.emit('change', '*whitelist');
  }

  // ---------- 下单页仓库清单（只存路径字符串；不含 defaultRepo） ----------
  private reposPath = join(DATA, 'repos.json');

  repos(): string[] {
    if (!existsSync(this.reposPath)) return [];
    try {
      const j = JSON.parse(readFileSync(this.reposPath, 'utf8'));
      return Array.isArray(j?.repos) ? j.repos.filter((p: unknown): p is string => typeof p === 'string' && p.length > 0) : [];
    } catch {
      return [];
    }
  }

  saveRepos(repos: string[]) {
    mkdirSync(DATA, { recursive: true });
    atomicWrite(this.reposPath, JSON.stringify({ repos }, null, 2) + '\n');
    this.emit('change', '*repos');
  }
}

export const store = new Store();
