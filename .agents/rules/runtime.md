# 运行时与跨模块约束

以下仅列出改动时必须守住的运行时不变量；完整配置说明见 [README.md](../../README.md)，术语定义见 [CONTEXT.md](../../CONTEXT.md)，实现细节以源码为准。

## Pi 1.11.0 宿主与上下文契约

- `extensions/codemode-review.ts` 通过 `Proxy` 包装 `ExtensionAPI`，**仅拦截** `registerTool` 中 `tool.name === "codemode"` 的注册，完整保留原工具所有字段（`parameters`、`exposure`、`defaultActive`、`prepareLoadout`、`directCallError`、`reachesTools`、`constrainedSampling`、renderer 等），其余 API 原样转发。
- **严禁用 `Proxy` 覆写 `ctx.executeTool`** — Pi 1.11.0 `runner.createToolContext` 通过 `Object.defineProperties` 将 `executeTool` 定义为不可写、不可配置（`writable: false, configurable: false`）的数据属性，Proxy `get` 陷阱返回新函数会触发 ECMAScript `TypeError` 不变量违规，导致所有含工具调用的脚本必败。必须用 `Object.create(Object.getPrototypeOf(ctx), descriptors)` 拷贝描述符并仅把 `descriptors.executeTool` 覆写为 `writable: true, configurable: true`，确保 `tools`、`signal` 等 getter 保持惰性。
- `toolCallId === MCP_STARTUP_TOOL_CALL_ID` 或 `params.code` 非字符串时直接透传 `originalExecute`，不走审查流水线。

## 配置解析与生效

- 解析顺序：`PI_CODEMODE_REVIEW_CONFIG` > `$PI_CODEMODE_REVIEW_DIR/config.json` > `~/.pi/agent/codemode-review/config.json`。
- 配置按 `mtimeMs` + `size` 缓存，展开 `auditLog`、`selfhostClientPath`、`selfhostUpstreamsPath` 中的 `~/`；缺档或坏 JSON 静默回退默认配置。
- `retryPolicy.maxTotalLlmRepairs` 强制钳制在 `0–2`；显式配置 `retryPolicy.readOnlyTools: []` 时必须保留空数组，不得被默认值覆盖。

## 静态预检与程序补丁不变量

- 语法校验仅使用 `new vm.Script("(async () => {\n" + body + "\n})")` 解析，**绝不执行**脚本正文。
- `normalizeOptionsLine` 须跳过字符串、模板字面量与正则内的 `@options:`；`repairMultilineStrings` 须识别并跳过正则字面量。
- `scanSandboxApis` 必须使用词法作用域感知的 `collectScopedDeclarations`：块级 `const`/`let`、函数/箭头参数与 `for` 头声明不得豁免外层同名禁用全局（如 `process`、`Buffer`、`setTimeout`），`var` 按函数作用域提升。
- `program-patcher` 补丁产出后必须经 `runStaticCheck(..., { runPasses: false })` 复验，引入任何新问题一律拒绝补丁。

## 工具可见性、JEV 与修复提示边界

- `collectCallableTools` 优先使用 Pi 权威集合 `ctx.tools`（排除 `codemode`）并合并 `pi.getAllTools()` 元数据（`annotations`、`parameters`、`outputSchema`、`promptGuidelines`）；缺失 `ctx.tools` 时回退镜像 Pi `_getCallableTools()` 的 exposure 过滤规则。只读与可写可调用工具均向 JEV 与修复模型可见。
- `formatCallableToolForJudge` 在 `parameters` 存在但省略 `required` 数组时，按 JSON Schema 语义将全部参数标为可选（`?`）；无 `parameters` 元数据时输出裸参数名。
- `src/repair.ts` 的 `SYSTEM_PROMPT` 严禁修复模型新增工具调用（尤其是写文件/编辑/Shell 等副作用工具）或改动用户原本指定的路径、命令、过滤条件与意图。
- `selfhost` curl 传输限制：上游 `client.ask()` 不支持 `AbortSignal`，超时后本仓立即放弃等待并用 `askPromise.catch(() => {})` 吞掉迟到 rejection，底层 curl 在其 `--max-time` 内自行结束。

## 失败重试守卫与调用重放（Plan A）

- 单次 `codemode` 调用至多 1 次执行前 Tier-1 修复 + 1 次失败后 Tier-2 修复，且**至多执行 1 次重试（Run #2）**。
- `NON_RETRYABLE_PATTERNS` 仅匹配 `errorText`（不匹配 stdout）；`BUSINESS_ERROR_RE` 优先于代码/契约错误判定，先剥离 `\n\nTool calls made before the failure...` 页脚，JS 错误类名锚定首个非空错误行。
- `src/call-replay.ts` 仅缓存 Run #1 中成功返回（`!isError`）且参数可规范化的 `ctx.executeTool()` 结果，按 `(toolName, canonicalArgs)` FIFO 队列在 Run #2 精确命中重放、不重复调用底层工具。
- **粘性前缀锁（Sticky Prefix Lock）**：只要 Run #1 仍有未消费的非只读成功调用，Run #2 一旦发出未命中缓存的调用即永久置位 `prefixViolation`，拦截后续全部调用（即使被脚本 `try/catch` 吞错），且 `src/pipeline.ts` 必须丢弃 Run #2 结果、还原 Run #1 原错误并记录 `retryReplayPrefixViolation`。
- 失败的非只读调用（预执行参数校验拒绝除外）与未显式加白的 `models.*` 调用一律拦截重试。
- `ctx_memory` 具有写能力，**严禁加入** `DEFAULT_READ_ONLY_TOOLS`（`src/config.ts`、`examples/config.sample.json` 须保持一致）。

## 审计日志边界

- `src/audit.ts` 新建目录使用 `0o700`、新建文件使用 `0o600`；`readRecentAuditRecords` 仅执行有界 256 KB 尾读，禁止整文件同步读入内存。
