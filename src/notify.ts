/**
 * 通知：只负责把人叫来，不承载讨论。
 * - 面板开着：SSE 推送 → 浏览器通知
 * - 可选 webhook（团队聊天工具 / 邮件网关），按环境政策配置
 */
import { loadConfig } from './config.ts';
import type { Order } from './types.ts';
import type { ServerResponse } from 'node:http';

const clients = new Set<ServerResponse>();

export function addSseClient(res: ServerResponse) {
  clients.add(res);
  res.on('close', () => clients.delete(res));
}

export function broadcast(type: string, data: unknown) {
  const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of clients) c.write(payload);
}

export function notify(o: Order, msg: string) {
  broadcast('notify', { id: o.id, title: o.title, msg });
  const cfg = loadConfig();
  if (!cfg.webhookUrl) return;
  const link = cfg.publicUrl ? `${cfg.publicUrl}/#/order/${o.id}` : '';
  fetch(cfg.webhookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: `【软件工厂】${msg}\n订单 ${o.id}「${o.title}」${link ? `\n${link}` : ''}`, order: o.id, status: o.status }),
  }).catch((e) => console.error('webhook failed', e.message));
}

// 心跳保持连接
setInterval(() => broadcast('ping', Date.now()), 25_000).unref();
