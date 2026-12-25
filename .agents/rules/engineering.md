# 工程红线与协作纪律

## 红线三条（贯穿一切改动）

1. **Key 与本机隐私绝不入仓、入日志、入错误文本** — 不得读取、复制、打印、记录或提交 `TYPESAFE_API_KEY`、`auth.json`、`upstreams.json` 等凭据值；运行时配置（`~/.pi/agent/codemode-review/config.json`）与审计日志（`audit.jsonl`，目录 `0o700`、文件 `0o600`）一律留于仓外；仓内样例与文档仅使用 `~/` 便携路径，不得硬编码个人家目录绝对路径。
2. **零运行时依赖与 Node 原生 TypeScript** — `src/*.ts` 必须保持零外部运行时依赖，直接由 Node.js 22+ 原生执行（`node --test`）；仅 `extensions/codemode-review.ts` 允许导入 `@earendil-works/pi-coding-agent`。统一使用 `import type` 与显式 `.ts` 扩展名；禁止使用 TypeScript `enum`、`namespace` 与构造函数参数属性（parameter properties）。
3. **执行前 Fail-Open，失败重试 Fail-Closed** — 配置解析、静态预检、JEV 判定、程序补丁、LLM 修复或审计写入中的任何意外异常都必须 fail-open，绝不阻断 `codemode` 执行（调用 `originalExecute` 前异常须回退未包装的 `originalExecute`；Run #2 抛错须回退 Run #1 结果并保留审计）。反之，Run #1 失败后的二次执行（Run #2）必须 fail-closed 经由 `evaluateRetryGuard` 与粘性 Prefix Lock 放行，绝不静默重放副作用工具。

## 测试纪律

- `npm test`（`node --test --test-reporter=dot src/*.test.ts`）**全绿方可提交**。
- 单元测试严禁向真实 JEV 或 LLM 端点发请求：
  - 通过注入 `classifyFn`、`completeFn`、`executeCode`、`executeTool` 与临时目录完成隔离；
  - `src/extension-wrapper.test.ts` 必须持续覆盖 Pi 1.11.0 同形的 `Object.defineProperties`（`writable: false, configurable: false` 的 `executeTool` + 惰性 `tools` getter）；
  - 真实模型校准与端到端评估仅限独立脚本 `eval/run-calib.ts`（使用 `node:worker_threads` 硬超时终止，不进 `npm test`）。

## 修改与语言纪律

- 改动前先读相关源码与 `git diff`，保护工作区内既有未提交改动，不回退或顺手修改无关逻辑。
- 修改仓外运行时配置（`~/.pi/agent/codemode-review/config.json`、`~/.agents/*.md`）前必须先备份。
- 运行时配置、`audit.jsonl`、评估报告与临时脚本均不入库；仓内仅保留源码、测试、校准框架与便携样例。
- 代码注释、测试描述与 Git commit message 使用英文；本仓中文项目文档（`AGENTS.md`、`.agents/rules/*.md`、`CONTEXT.md`）使用简体中文，代码标识符、配置键名、路径与错误类型保持原文。
