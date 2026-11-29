import { killAll } from './claude.ts';
import { configPath, loadConfig } from './config.ts';
import { stopAllPreviews } from './preview.ts';
import { beginShutdown, start } from './scheduler.ts';
import { startServer } from './server.ts';
import { store } from './store.ts';

const noScheduler = process.env.FACTORY_NO_SCHEDULER === '1';
// 只起面板（预览模式）却没指定独立数据目录 = 会读写真实 data/，直接拒绝
if (noScheduler && !process.env.FACTORY_DATA) {
  console.error('[factory] FACTORY_NO_SCHEDULER=1 必须同时设置 FACTORY_DATA（独立数据目录），拒绝使用真实 data/');
  process.exit(2);
}

const cfg = loadConfig();
store.load();
store.migrateLessons();
console.log(`[factory] 订单 ${store.list().length} 个；配置 ${configPath()}；签字人 ${cfg.signerName}`);
if (noScheduler) console.log('[factory] 调度器已禁用（FACTORY_NO_SCHEDULER=1），只起面板');
else start();
const server = startServer();

function shutdown(sig: string) {
  console.log(`[factory] 收到 ${sig}，终止子进程后退出（中断的工人在重启时按静默失败处理）`);
  beginShutdown();
  killAll();
  void stopAllPreviews(1000);
  server.close();
  setTimeout(() => process.exit(0), 1500);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
