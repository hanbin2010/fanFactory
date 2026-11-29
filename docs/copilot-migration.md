# 迁移到 Copilot SDK：Claude 专属代码清单与对照

目标：工厂最终部署在公司的 **Linux** 机器上，用 GitHub Copilot SDK 替换 Claude Code headless 作为厂长 / 工人 / 冷验证员的运行时。
本文是重构前的盘点（2026-11-29），代码尚未改动。

- 第 1 节：现有代码里所有 Claude 专属的地方（按功能分 A–I）
- 第 2 节：逐项对照 Copilot SDK 的对应能力（来自官方文档，未在真机验证）
- 第 3 节：建议的适配层结构
- 第 4 节：到公司机器上要实际确认的事项与验证方法

> 资料来源见文末。SDK 文档各页之间有不一致（包名、权限回调写法、GA/预览状态），**一切以公司机器上实际安装的版本为准**。

---

## 1. Claude 专属代码清单

### A. 拉起 agent 进程（核心，必须重写）

- `src/claude.ts` 整个文件
  - CLI 参数：`-p`、`--output-format stream-json`、`--verbose`、`--permission-mode dontAsk`、`--settings`、`--tools`、`--strict-mcp-config`、`--disable-slash-commands`、`--session-id` / `--resume`、`--append-system-prompt`、`--json-schema`、`--model`、`--effort`、`--max-budget-usd`、`--add-dir`
  - 环境变量 `CLAUDE_CODE_ENTRYPOINT`
  - stream-json 事件解析：`session_id`、`type: 'result'`、`total_cost_usd`、`is_error` / `subtype`、`structured_output`、`result`
  - 心跳摘要：`assistant.message.content[].tool_use` / `text`、`system.permission_denied`
  - 日志分隔行：`### <时间> claude new|resume session=… cwd=…`
  - **通用部分（应拆出保留）**：进程组强杀、超时 / 停滞判死、心跳计时、日志落盘
- 调用方：`src/scheduler.ts` 四处 `runClaude`（厂长、工人、冷验证、教训提炼）；`src/main.ts` 的 `killAll`

### B. 授权边界的执行方式

- `src/hook.ts`
  - Claude Code PreToolUse hook 协议：stdin `{tool_name, tool_input, cwd}`，stdout `hookSpecificOutput.permissionDecision`
  - Claude 工具名集合：`StructuredOutput`、`TodoWrite`、`ToolSearch`、`Task*`；`Read/Glob/Grep/LS`；`Write/Edit/MultiEdit/NotebookEdit`；`Bash`
  - 参数字段名：`file_path`、`path`、`pattern`、`notebook_path`、`command`
  - **`decide()` 的裁决逻辑本身是通用的**，换成映射表即可复用
- `src/policy.ts`
  - 通用：`Policy`、四个档位（readonly / dev / doc / research）、各角色 policy、`.factory.json` 读取
  - Claude 专属：`toolsFor()`（工具名）、`settingsFor()`（生成挂 hook 的 settings JSON）、`Sandbox` 类型、research 档位的 `WebSearch` / `WebFetch`

### C. 结构化输出

- `src/prompts.ts` 的 `MANAGER_SCHEMA` / `COLD_SCHEMA` / `DISTILL_SCHEMA` 是通用 JSON Schema
- Claude 专属的是传递方式：`--json-schema` 传入、从 `structured_output` 取回
- `factory/AGENTS.md:10` 写死了「必须用 StructuredOutput 返回」

### D. 会话与交接讨论

- `src/store.ts`、`src/scheduler.ts`：调用方自己生成 `session_id`（UUID）
- `src/server.ts`：`handover_cmd` = `claude --resume <id>`
- `web/i18n.js` 的 `ho.*` 文案、`README.md` 的交接说明
- `src/types.ts` 的 `session_id` 字段

### E. 提示词与守则里的 Claude 工具名

- `src/prompts.ts`：第 108、267 行（Glob/Grep/Read/Bash 规矩）、142–144 行（「用 Glob 查」）、223 行（「会被 hook 拒绝」）
- `src/attachments.ts:106`（「可用 Read 工具直接查看」）
- `factory/AGENTS.md:89`、`factory/WORKER.md:14`

### F. 配置

- `src/config.ts`：`claudeBin`、`managerModel` / `workerModel`（默认 `'sonnet'`）、`managerEffort`、`maxBudgetUsd`

### G. 美元成本与预算（功能语义问题）

- 唯一成本来源是 `result.total_cost_usd`
- 依赖它的功能：订单预算 `maxOrderUsd` / `budget_usd`、超预算暂停 `budgetStop`、面板花费显示、Dashboard 花费图表与「超预算」结论

### H. 可观测性（Dashboard / Trace）

- `src/dashboard.ts`：`parseLog`（stream-json + 分隔行）、`buildStep`（`tool_use`、`usage.cache_read_input_tokens` 等、`duration_ms`、`num_turns`）、`splitManagerRounds`（依赖分隔行格式）
- 前端 Trace 的 token 分段（缓存读 / 缓存写）用的是 Claude 的计量口径

### I. 测试

- `test/hook.test.ts`、`test/dashboard.test.ts`（Claude 格式夹具）、`test/attachments.test.ts`

---

## 2. Copilot SDK 对照

| 项 | 现在（Claude Code） | Copilot SDK（文档所述） | 难度 |
|---|---|---|---|
| **A 拉起** | 每轮一个 `claude -p` 子进程 | `client.createSession()` + `session.send()` / `sendAndWait()`，订阅事件；一个 client 可并发多个 session。运行时默认进程内（原生库），可选子进程 `RuntimeConnection.forSpawnedStdio()` 或独立服务 `copilot-runtime --server`。**建议子进程模式**：崩溃隔离、可整体杀 | 中 |
| 超时 / 停滞 | 进程组强杀 | 用事件时间自判，`session.abort()` 取消；`sendAndWait` 的超时参数文档未写 | 低 |
| **B 授权边界** | 外部 hook 脚本 | `hooks: { handlers: { onPreToolUse } }`，**进程内同步回调**。入参 `toolName`、`toolArgs`、`workingDirectory`、`sessionId`；返回 `permissionDecision: "allow" \| "deny" \| "ask"`、`permissionDecisionReason`（还可 `modifiedArgs`、`additionalContext`）。`decide()` 可直接接入 | 低 |
| 工具白名单 | `--tools` | `availableTools` / `excludedTools`；MCP 工具名形如 `<server>-<tool>`，同样受这两个控制 | 低 |
| 权限 | `--permission-mode dontAsk` | 默认全拒，需 `onPermissionRequest`（README 写法为 `permissions: { onRequest }`）。文档：「approveAll is only valid when managed settings are disabled」 | **未确认** |
| **C 结构化输出** | `--json-schema` → `structured_output` | **无此功能**。替代：`defineTool("submit_result", { parameters: <JSON Schema>, handler })`，提示词要求最后必须调用；handler 收参数、校验；未调用则补一次提示 | 中 |
| **D 会话** | 自定 id、resume、追加 system prompt、add-dir、model、effort | `sessionId`、`client.resumeSession(id)`、`systemMessage: { mode: "append", content }`、`workingDirectory`、`additionalDirectories`、`model`、`reasoningEffort` 均有。状态存于 `~/.copilot/session-state/<id>/` | 低 |
| 交接讨论 | `claude --resume <id>` | CLI 续接 SDK 会话**未写**（只提到 `--continue`、TUI `/resume`）；不行就在面板内做对话 | **未确认** |
| **E 工具名** | Read/Glob/Grep/Bash/Write/Edit | 文档示例见 `view`、`edit`、`glob`、`grep`、`bash`（也有 `shell`）、`web_fetch`、`web_search`；**完整清单与参数字段名未确认** | 低（需实测） |
| **F 配置** | `claudeBin`、sonnet | 认证：`github.token` / `COPILOT_GITHUB_TOKEN` / `GH_TOKEN` / 已登录 CLI；`COPILOT_CLI_PATH`；需 Copilot 订阅（或 BYOK）；Node `^20.19.0` 或 `>=22.12.0` | 低 |
| **G 成本** | `total_cost_usd` | **无美元成本**。`assistant.usage.cost` = 高级请求倍率；累计 `session.rpc.usage.getMetrics()` → `totalPremiumRequestCost`、`totalNanoAiu`（实验性）；配额 `client.rpc.account.getQuota()` | 中（语义） |
| **H 可观测性** | stream-json | `tool.execution_start` / `tool.execution_complete`（含 `success`）、`assistant.usage`（`inputTokens`、`outputTokens`、`cacheReadTokens`、`cacheWriteTokens`、`duration`）、`session.idle`、`session.error` 等 | 中 |
| **I 测试** | Claude 夹具 | 随中立日志格式重写 | 低 |

---

## 3. 建议的适配层结构

```
src/agent/
  types.ts        AgentRunner 接口
                  run({ cwd, prompt, systemPrompt, schema, policy, model, effort, timeoutMs, stallMs, logFile })
                    → { ok, outcome, structured, text, sessionId, usage }
                  中立事件：tool_call / tool_result / usage / message
  runner.ts       通用：超时、停滞、心跳、日志（写中立格式 jsonl）
  claude/
    run.ts        CLI 参数 + stream-json → 中立事件
    hook.ts       PreToolUse 协议外壳（调用通用 decide）
    tools.ts      Claude 工具名 ↔ 能力类别（read / write / shell / web）
  copilot/        到公司后实现：createSession + onPreToolUse + submit_result
src/policy.ts     只留通用 Policy + decide()（按能力类别裁决）
```

设计要点：

1. **`decide()` 保持纯函数**，按「读 / 写 / 命令 / 联网」裁决；各适配器负责把自己的工具名和参数字段映射过来。Claude 由 hook 脚本调用，Copilot 由 `onPreToolUse` 调用。
2. **结构化输出在适配层统一**：对外只有「给 schema，拿回 JSON」。
3. **日志用中立格式**：Dashboard / Trace 只读中立格式，换后端不动可观测性。
4. **用量支持两种单位**：`{ inputTokens, outputTokens, cacheRead, cacheWrite, usd?, premiumRequests? }`；订单预算可按美元或高级请求数，面板随之显示。
5. **提示词里的工具名由适配器注入**（如 `{{tools.read}}`），不再写死。

---

## 4. 到公司机器上要确认的事项

已确定：**部署在 Linux**（现有的进程组、bash 规则、systemd 方案可沿用）。

| # | 事项 | 怎么确认 | 影响 |
|---|---|---|---|
| 2 | 企业托管设置：是否允许 SDK、可用哪些模型、能否在回调里自动批准（`approveAll` 限制） | 问管理员；装好后跑下面的探测脚本，看权限请求是否被拦 | B 是否可行 |
| 3 | 内置工具完整名单 + 每个工具的参数字段名 | `copilot help`；探测脚本里把 `onPreToolUse` 的 `toolName` / `toolArgs` 打出来 | B、E 的映射表 |
| 4 | `submit_result` 工具式结构化输出是否稳定 | 探测脚本里定义该工具，连续跑 10 次看是否每次都调用、参数是否合规 | C |
| 5 | CLI 能否续接 SDK 创建的会话 | 用固定 `sessionId` 跑一轮后，在终端试 `copilot --resume <id>` / `--continue` / TUI `/resume` | D 交接讨论 |
| 6 | npm 包名与版本（`@github/copilot-sdk` 还是 `@microsoft/copilot-sdk`） | `npm view` 两个名字，看公司 npm 镜像能装哪个 | 依赖 |
| 7 | 用量数据实际长什么样（`assistant.usage.cost`、`getMetrics()` 是否可用） | 探测脚本打印 | G 预算口径 |

### 探测脚本骨架（API 名按文档，装好后按实际版本调整）

```js
// probe.mjs —— 只做观察，不改任何东西
import { CopilotClient, defineTool } from '@github/copilot-sdk'; // 或 @microsoft/copilot-sdk

const client = new CopilotClient();
let result;
const submit = defineTool('submit_result', {
  description: '最后必须调用一次，提交结果',
  parameters: { type: 'object', properties: { action: { type: 'string' }, note: { type: 'string' } }, required: ['action'] },
  handler: async (args) => { result = args; return 'ok'; },
});

const session = await client.createSession({
  sessionId: 'probe-1',
  model: '<公司可用的模型>',
  workingDirectory: process.cwd(),
  systemMessage: { mode: 'append', content: '完成后必须调用 submit_result。' },
  tools: [submit],
  hooks: { handlers: { onPreToolUse: async (i) => { console.log('PRE', i.toolName, JSON.stringify(i.toolArgs)); return { permissionDecision: 'allow' }; } } },
  onPermissionRequest: async (r) => { console.log('PERM', JSON.stringify(r)); return { kind: 'approve-once' }; },
});
session.on((ev) => { if (ev.type === 'assistant.usage' || ev.type.startsWith('tool.')) console.log('EV', ev.type, JSON.stringify(ev.data)); });

await session.sendAndWait({ prompt: '列出当前目录的文件，读一下 README，然后用 submit_result 提交 action="done"。' });
console.log('RESULT', result);
console.log('METRICS', JSON.stringify(await session.rpc.usage.getMetrics?.()));
```

跑完把输出贴回来，即可定下第 3 节的映射表和用量口径，再开始重构。

---

## 资料来源

- [github/copilot-sdk](https://github.com/github/copilot-sdk) · [Node README](https://github.com/github/copilot-sdk/blob/main/nodejs/README.md) · [pre-tool-use hook](https://github.com/github/copilot-sdk/blob/main/docs/hooks/pre-tool-use.md) · [hooks](https://github.com/github/copilot-sdk/blob/main/docs/features/hooks.md)
- [Usage and billing](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/usage-and-billing) · [Session persistence](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/session-persistence) · [SDK and CLI compatibility](https://docs.github.com/en/copilot/how-tos/copilot-sdk/troubleshooting/sdk-and-cli-compatibility)
- [Copilot CLI: allowing tools](https://docs.github.com/en/copilot/how-tos/copilot-cli/allowing-tools) · [CLI command reference](https://docs.github.com/en/copilot/reference/cli-command-reference)
