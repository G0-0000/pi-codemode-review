# AGENTS.md — pi-codemode-review 项目入口

Pi 1.11.0 `codemode` 脚本零依赖旁路审查、静态规范化、JEV 判定、分级 LLM 修复与受保护调用重放扩展。改动前必读并遵守 `.agents/rules/` 下两份项目规则。

## 必读规则

- [工程红线与协作纪律](.agents/rules/engineering.md) — 三条红线（无密钥与隐私泄露、零运行时依赖与 Node 原生 TS、执行前 fail-open / 失败重试 fail-closed）、测试纪律、备份与语言约定。
- [运行时与跨模块约束](.agents/rules/runtime.md) — Pi 1.11.0 `ExtensionAPI`/`ToolContext` 契约（含 `executeTool` 描述符陷阱）、配置解析、静态预检不变量、提示词边界、重试守卫与调用重放前缀锁。

## 模块地图

| 路径 | 职责 |
| --- | --- |
| `extensions/codemode-review.ts` | Pi 扩展入口：仅此处导入 `@earendil-works/pi-coding-agent`，向 `registerCodemodeReview` 注入 `createCodemodeExtension` |
| `src/extension-wrapper.ts` | `ExtensionAPI` Proxy 拦截 `codemode`、`Object.create` 派生 `execCtx`、`collectCallableTools`、`/codemode-review-status` 命令 |
| `src/pipeline.ts` | 单次 `execute()` 原子编排：预检 → JEV → 补丁/Tier-1 → Run #1 → 重试守卫/Tier-2 → Run #2 重放 → 用量合并与审计 |
| `src/static-check.ts`、`src/program-patcher.ts` | 5 个确定性静态直修 pass、`@options` 与 `vm.Script` 语法校验、词法作用域感知 QuickJS 禁用 API 扫描、2 个程序直修补丁 |
| `src/judge.ts`、`src/selfhost-jev.ts` | JEV 四分类判定与传输双路（`auto` / `selfhost` curl failover / `builtin`）、`callable_tools` 可选参数格式化 |
| `src/repair.ts`、`src/codemode-context.ts` | Tier-1（执行前）/ Tier-2（失败后）LLM 修复提示与边界约束、`<codemode>` 上下文切片、`agentIntent` 与 `partialOutput` 提取 |
| `src/retry-guard.ts`、`src/call-replay.ts` | fail-closed 失败重试守卫、Run #1→Run #2 `ctx.executeTool()` 结果重放缓存与粘性 Prefix Lock |
| `src/config.ts`、`src/audit.ts`、`src/types.ts` | 配置解析与 mtime 缓存、限长尾读 JSONL 审计（`0o700`/`0o600`）、全仓共享类型定义 |
| `eval/` | 离线/实机校准脚本与样例集：`run-calib.ts`（`node:worker_threads` 硬超时隔离）、`cases.json` |
| `examples/config.sample.json` | 运行时配置完整样例（非生产配置源，生产配置位于 `~/.pi/agent/codemode-review/config.json`） |

## 开发闭环

1. **读取现状** — 先读目标模块、`.agents/rules/` 与 `git diff`，不猜测接口或覆盖既有未提交改动。
2. **备份运行时档** — 涉及仓外运行时配置（`~/.pi/agent/codemode-review/config.json`、`~/.agents/*.md`）前先备份。
3. **聚焦修改** — 只改需求涉及处，守住红线与 Pi 1.11.0 宿主契约。
4. **测试验证** — 跑 `npm test`（零真实网络/模型请求，全绿方可提交）；改动 `extension-wrapper.ts` 或 `call-replay.ts` 时补跑 Pi `DefaultResourceLoader` 或真实 QuickJS 冒烟。
5. **按宿主生效**：
   - 子代理（`~/.agents/scout.md`、`~/.agents/worker.md`）：下一次运行自动生效（配置档按 mtime 缓存自动热更新）。
   - 主 Pi 会话：若接入 `~/.pi/agent/settings.json`（建议配合 `-builtin:codemode` 抑制重复注册提示），改码后在 Pi 内 `/reload`。

## 文档导航

- 面向用户的架构说明、配置字段与 `/codemode-review-status` 用法 → [README.md](README.md)
- 领域术语表与文档分工 → [CONTEXT.md](CONTEXT.md)
- 配置完整样例 → [examples/config.sample.json](examples/config.sample.json)
- 公开主仓：`https://github.com/G0-0000/pi-codemode-review`

## 文档边界（防膨胀）

- **`.agents/rules/`** 管工程红线与运行时硬约束（短、硬、跨任务生效）。
- **`CONTEXT.md`** 管领域术语与文档职责分工。
- **`README.md`** 管用户侧功能说明与配置 schema。
- **源码** 管最终现状；本文件仅作入口与导航，不重复抄录长字段表或实现细节。
