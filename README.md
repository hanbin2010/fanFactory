# fan-factory：软件工厂（本机版）

一个「轻档」AI 软件工厂：契约先行、工件驱动、独立验证、失败回路、学习回路。
调度器用 Node/TypeScript 自写（systemd 常驻）；厂长和工人都由调度器拉起 Claude Code headless 进程（`claude -p`）。

## 分工

| 角色 | 是什么 | 干什么 |
|---|---|---|
| 调度器 | `src/` 里的确定性程序 | 监视工单、唤醒厂长、拉起/回收工人、心跳与超时、重试计数、通知；**工单 JSON 的唯一写者** |
| 厂长 | 每个阶段一个全新 Claude session，只靠订单文件和时间线接续（上下文不随订单滚大） | 分诊、起草契约、写派工指令、验收证据表、对账、提教训 |
| 工人 | 每次派工一个全新 Claude session | 在本单分支的 worktree 里干活，只写 `report-N.md` |
| 冷验证员 | 重要订单才有，全新 session | 只拿契约 + diff + 检查结果做独立验收 |
| 签字人（本人） | 网页面板 | 下单、签字、回答、终验、签教训 |

## 一单的流程

1. 面板下单（只收原始需求）→ 生成工单 → 调度器唤醒厂长**分诊**：小单 → 模板 C；说得清 → 模板 B；说不清 → 模板 A 探针
2. 契约草稿进待批区并通知 → 你 **Approve / Edit / Reject**。关卡：「验收」「范围外」为空不许签
3. 签字后契约冻结到 `data/contracts/<单号>-vN.md`（只读 + sha256）；调度器为该单开分支 `factory/<单号>` 和独立 worktree
4. 厂长写派工指令 `instruction-N.md`（**先落盘再发送**，调度器记哈希，发送前核对）→ 返回 dispatch（异步，厂长本轮结束）
5. 调度器按契约的工具档位生成 policy，用 **PreToolUse hook** 强制授权边界，然后拉起工人
6. 工人结束 → 调度器提交改动 → 跑**确定性检查**（按任务类型）→ 唤醒厂长对照契约出**证据表**；重要订单再加冷验证
7. 失败：明失败/静默失败（超时、沉默、崩溃、没报告）都由调度器判定，每周期最多 3 次尝试（1 次 + 重试 2 次），用完升级给你
8. 厂长验收通过 → 你**终验** → 合并到主线 → 厂长**对账**并提候选教训 → 你在「教训」页签字后进规则库

探针单：侦察工人只读，交回地图 → 厂长据此起草交付契约 → 再签一次才进入生产。
需要来回讨论时点「交接讨论」：调度器暂停这一单，你 SSH 上来执行面板给出的 `claude --resume ...` 直接和厂长聊，聊完点「收回」再签字。

## 授权边界（harness 强制，不靠自觉）

`src/hook.ts` 对每次工具调用做裁决，默认拒绝。所有裁决记在 `policy-*.audit.jsonl`：

- **readonly**：读本单 worktree 和工单目录；只能写报告；Bash 只允许只读 git、ls、wc
- **dev**：可写 worktree（`.git`、`.factory.json`、契约里的「不许动的模块」除外）；Bash 允许目标仓库 `.factory.json` 里 `bash` 声明的命令
- **doc**：可写 worktree，不能跑命令
- **research**：只读 + WebSearch/WebFetch，只能写报告
- 所有档位：Bash 只能是单条命令（不许 `; && | > $( )`）；子 agent、MCP 等其他工具一律拒绝
- 厂长：只能写本单目录下的 .md；`order.json` 写不了

## 目标仓库约定

仓库根目录放 `.factory.json`：

```json
{ "checks": ["node --test"], "docChecks": [], "bash": ["node --test"] }
```

`checks` 是开发类订单的确定性检查；`bash` 是 dev 工人能跑的命令前缀。

## 终验预览（亲眼验证本单 worktree 的实际效果）

终验卡上有两种形态，工厂不猜仓库类型，由仓库自己声明：

1. **所有仓库（兜底）**：卡片给出可复制的本机验证命令，形如 `cd '<worktree 绝对路径>' && test "$(git branch --show-current)" = '<factory/单号>' && npm test`（仓库 `.factory.json` 声明了 `checks` 则用 checks）。worktree 是独立目录、独立分支，不需要切换你当前的分支，工作区不受影响。
2. **能起服务的仓库**：在 `.factory.json` 里声明 `preview`，卡片出现「启动预览 / 停止预览 / 打开链接」：

```json
{ "preview": { "cmd": "npm start", "readyPath": "/" } }
```

- `cmd`（必填，非空字符串）在本单 worktree 里执行（cwd 即 worktree）；`readyPath`（可选，默认 `/`）用于就绪探测，HTTP 有响应即就绪，60 秒不就绪则失败并清理。
- 工厂注入环境变量：`PORT`（空闲端口，49152–65535 内探测）、`HOST`（`previewHost`）、`PREVIEW_DATA`（本次预览专用临时目录，停止后删除）。仓库自己决定怎么用它们隔离自己（不要读写真实数据）。其余环境变量只透传白名单（`PATH`、`HOME`、`USER`、`LANG`、`LC_ALL`、`NODE_ENV`、`TERM`、`TZ`），面板的配置/凭据不会带给预览。
- 纯库/CLI 仓库：`cmd` 可写成任意演示命令；不声明就走第 1 种（跑测试/CLI）。
- `preview` 非法（类型不对、cmd 为空等）只会让预览不可用并在卡片上提示原因，不影响订单流程。
- 限制：仅**终验状态**可启动、手动启动、同一订单只有一个预览、全局并发 2、30 分钟无操作自动回收（起/再起/查询状态都算操作）；停止、终验通过、退回、取消、面板退出时自动回收（杀整个进程组）。
- 预览命令只来自 `.factory.json`（读取的是目标仓库主线工作区里的文件，工人无权写它），接口不接受请求体里的命令。

**安全提示**：预览执行的是**未合并、未经人审的代码**，等同于在这台机器上以面板用户身份运行它。默认只绑 `127.0.0.1`，需用 SSH 端口转发（`ssh -L <端口>:127.0.0.1:<端口> 服务器`）访问；如要局域网直接访问，由你自己在 `data/config.json` 里把 `previewHost` 改成 `0.0.0.0`（风险自负）。链接里的主机名取你浏览器当前访问面板用的主机名。预览使用主仓库 `node_modules` 的软链：订单若改了依赖，预览不反映。

「工厂预览自己」用的环境变量（`.factory.json` 里 fan-factory 自己的 `preview.cmd` 即靠它们）：

| 变量 | 作用 |
|---|---|
| `FACTORY_DATA` | 数据目录（默认 `<仓库>/data`）；预览模式下**必须**设置，指向临时目录 |
| `FACTORY_PORT` / `FACTORY_HOST` | 覆盖面板端口/地址（不写回 config.json） |
| `FACTORY_NO_SCHEDULER=1` | 只起面板、不启调度器；没有同时设置 `FACTORY_DATA` 会拒绝启动，避免碰真实 `data/` |

`data/config.json` 的可选 `previewHost`（默认 `127.0.0.1`）是预览进程的绑定地址。

## 运行与部署

```bash
npm start                 # 前台运行
npm test                  # hook / 契约关卡单元测试
npm run typecheck
deploy/install.sh         # 注册为 systemd 用户服务（开机自启、挂了自动重启）
journalctl --user -u fan-factory -f
```

**注意：面板没有访问控制**，默认监听 `0.0.0.0`，局域网内任何人都能下单、签字、启动 agent——只在完全可信的网络里使用。

配置在 `data/config.json`，首次启动时生成：
`host`/`port`、`signerName`、`managerModel`/`workerModel`（默认 sonnet）、`maxOrderUsd`（每单预算，默认 $5，用完暂停升级，可在面板追加）、`maxWorkers`、`maxAttempts`、`stallMinutes`、`webhookUrl`（通知）等。

## 目录

```
src/            调度器（main / scheduler / claude / hook / policy / checks / git / store / server / prompts）
web/            面板（下单 / 待批 / 看板 / 教训 / 小单白名单）
factory/        工厂法律：AGENTS.md（厂长）、WORKER.md、COLD-VERIFIER.md、templates/、小单白名单默认值
data/orders/<单号>/   order.json（调度器独写）、契约草稿、instruction-N、report-N、evidence-N、reconcile、logs、policy 审计
data/contracts/       已签字契约（冻结）
data/lessons/         lessons.json（候选池 + 规则库）、rules.md（人读版）
data/worktrees/       每单的分支工作区
demo-repo/            演示仓库
```
