# CONTEXT.md — 术语表与文档分工

## 核心术语

- **五阶段流水线（Five-Stage Pipeline）** — 单次 `codemode` 调用的完整执行链：静态直修 Pass → 静态诊断 → JEV 判定 → 程序直修 / Tier-1 执行前修复 → Run #1 与受保护的失败后重试（Tier-2 + 调用重放）。
- **静态直修 Pass（Static Passes）** — 5 个零依赖、确定性的脚本规范化直修：`strip-code-fence`（去外层 Markdown 代码块）、`normalize-options-line`（规范并置顶顶层 `// @options:`）、`unwrap-iife`（解包顶层 async IIFE）、`repair-multiline-string`（仅语法失败时转义多行裸换行）、`fix-tools-api`（将 `tools.api(` 修正为 `api(`）。
- **静态诊断（Static Diagnosis）** — 不执行脚本的纯静态校验：`// @options:` 头校验、`vm.Script` 语法解析与词法作用域感知的 QuickJS 禁用 API 扫描（`require`/`import`/`Buffer`/`process`/`setTimeout`/`setInterval`/`__dirname`/`__filename`）。
- **JEV 四分类路由（Judge Route）** — `clean`（放行）、`program_fixable`（走程序补丁）、`llm_repairable`（走 Tier-1 LLM 修复）、`unclear_intent`（意图不明，fail-open 原样放行）；置信度门槛由 `judge.threshold`（默认 `0.65`）控制。
- **传输双路（Judge Transport）** — `judge.transport`：`"auto"`（默认，优先 `selfhost`，不可用或失败时回退 `builtin`）、`"builtin"`（直接经 Pi 内建 `ctx.modelRegistry.classify` 按 `judge.chain` 顺序求值；凭据与端点由 Pi 原生代管，不读取/加载 `selfhost` 路径）、`"selfhost"`（仅复用 `pi-subagent-jev` 的 `client.ts` curl + `upstreams.json` failover，不回退 `builtin`）。`judge.chain` 为 `{ provider, model }` 有序数组（默认 `[{ provider: "typesafe", model: "jev-latest" }]`），用于 `"builtin"` 直连与 `"auto"` 回退顺序。
- **程序直修补丁（Program Patcher）** — 命中 `program_fixable` 时的确定性补丁：`escape-undeclared-template-var`（转义模板字面量中未声明的 `${UPPER_SNAKE}`）与 `add-missing-output`（补全尾部 `return <var>;`），补丁后须经静态复验无新错才采纳。
- **分级修复模型（Tier-1 / Tier-2 Repairers）** — `repairers[0]` 为 Tier-1（执行前静态错或 `llm_repairable` 触发）；`repairers[1]` 为 Tier-2（Run #1 失败且通过重试守卫后触发，携带运行时错误、调用记录、`partialOutput` 与 `agentIntent`）。
- **上下文裁剪模式（`contextMode`）** — `"referenced"`（默认，仅截取脚本实际引用到的工具声明注入修复提示）与 `"full"`（注入完整 `<codemode>` 提示段）。
- **运行时诊断上下文（`agentIntent` / `partialOutput`）** — 从会话分支提取的调用前 agent 意图说明（截断至尾部 4,000 字符）与 Run #1 报错前的局部标准输出（头 1,200 + 尾 2,800 字符），仅供给 Tier-2 修复使用。
- **可调用工具集（Callable Tools）** — `codemode` 脚本内 `tools.<name>()` 实际可调的工具清单，以 Pi 1.11.0 `ctx.tools` 为权威并合并 `pi.getAllTools()` 元数据（含只读与可写工具，排除 `codemode`、`hidden`、`model-only` 与未激活 `direct`）。
- **Run #1 / Run #2** — 首次沙箱执行（Run #1，录制成功工具调用）与失败后经守卫放行的唯一一次重试执行（Run #2，启用调用重放与前缀锁）。
- **调用重放缓存（Call Replay Memoization）** — `src/call-replay.ts` 维护的 `(toolName, canonicalArgs)` FIFO 队列：Run #1 录制所有 `!isError` 的 `ctx.executeTool()` 返回值，Run #2 精确命中时直接返回缓存结果而不重复执行真实工具。
- **粘性前缀锁（Sticky Prefix Lock）** — Run #2 尚有未消费的 Run #1 非只读成功调用时，一旦出现未命中缓存的调用即永久置位 `prefixViolation`，拒绝该调用及后续全部调用（即使被 `try/catch` 捕获），并在结束后强制丢弃 Run #2、恢复 Run #1 原始错误。
- **只读白名单（`retryPolicy.readOnlyTools`）** — fail-closed 只读工具白名单（非写工具黑名单）；决定无重放能力时的只读重试放行与 `models.*` 显式授权，默认清单严禁包含 `ctx_memory`。
- **审计日志（Audit Log）** — `~/.pi/agent/codemode-review/audit.jsonl`，单行 JSONL 记录每次调用的 `action`、静态 pass、JEV 路由、修复模型、重试守卫、重放命中数与前缀锁违规等。

## 文档分工

- **[README.md](README.md)** — 面向开源用户的入口文档：架构概览、扩展集成、配置说明、`/codemode-review-status` 与测试运行方式。
- **[AGENTS.md](AGENTS.md)** — 面向 AI agent 与协作者的项目导航：模块地图、开发闭环与文档边界指针。
- **[.agents/rules/engineering.md](.agents/rules/engineering.md) / [.agents/rules/runtime.md](.agents/rules/runtime.md)** — 跨任务生效的硬红线、测试纪律与 Pi 1.11.0 运行时不变量。
- **[CONTEXT.md](CONTEXT.md)** — 本文件：领域术语统一口径与文档职责分工。
- **[examples/config.sample.json](examples/config.sample.json)** — 完整配置 schema 样例（便携路径，非生产配置源）。
- **源码（`extensions/`、`src/`）** — 行为与类型的最终权威。
