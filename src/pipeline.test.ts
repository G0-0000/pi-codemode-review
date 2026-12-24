import test from "node:test";
import assert from "node:assert/strict";
import { createCallReplaySession } from "./call-replay.ts";
import {
  executeCodemodeWithReview,
  MCP_STARTUP_TOOL_CALL_ID,
  ReceiptStore,
  reviewCodemodeScript,
  type CodemodeExecResultLike,
} from "./pipeline.ts";
import { DEFAULT_READ_ONLY_TOOLS } from "./config.ts";
import type {
  CallableToolSummary,
  NormalizedUsage,
  ReviewConfig,
} from "./types.ts";
import type { ClassifyFn } from "./judge.ts";
import type { CompleteRepairFn } from "./repair.ts";

const CALLABLE_TOOLS: CallableToolSummary[] = [
  { name: "bash", description: "Run shell command", paramKeys: ["command"] },
  { name: "read", description: "Read file", paramKeys: ["path"] },
];

function makeConfig(overrides: Partial<ReviewConfig> = {}): ReviewConfig {
  return {
    enabled: true,
    staticCheck: true,
    skipJudgeOnStaticError: true,
    contextMode: "referenced",
    judge: {
      enabled: true,
      transport: "builtin",
      chain: [{ provider: "typesafe", model: "jev-latest" }],
      threshold: 0.65,
      timeoutMs: 5000,
      maxCodeChars: 24000,
    },
    repairers: [
      {
        provider: "magpie",
        model: "repair-1",
        reasoning: "low",
        timeoutMs: 5000,
        maxTokens: 2048,
      },
      {
        provider: "magpie",
        model: "repair-2",
        reasoning: "low",
        timeoutMs: 5000,
        maxTokens: 2048,
      },
    ],
    retryPolicy: {
      enabled: true,
      allowReadOnlyRetry: true,
      maxTotalLlmRepairs: 2,
      readOnlyTools: [...DEFAULT_READ_ONLY_TOOLS],
    },
    appendNoticeToResult: true,
    auditLog: "/tmp/pi-codemode-review-test-audit.jsonl",
    ...overrides,
  };
}

function makeUsage(input: number, output: number, costTotal: number): NormalizedUsage {
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    cost: { input: costTotal / 2, output: costTotal / 2, cacheRead: 0, cacheWrite: 0, total: costTotal },
  };
}

test("1. healthy script -> static clean -> JEV clean -> pass (0 repair calls)", async () => {
  let judgeCalls = 0;
  let repairCalls = 0;
  const code = `const res = await tools.bash({ command: "echo ok" });\nreturn res.output;`;

  const classifyFn: ClassifyFn = async () => {
    judgeCalls += 1;
    return {
      stopReason: "stop",
      model: "typesafe/jev-latest",
      answers: {
        defect_route: {
          choice: "clean",
          confidence: 0.95,
          probabilities: { clean: 0.95, program_fixable: 0.02, llm_repairable: 0.02, unclear_intent: 0.01 },
        },
      },
      usage: makeUsage(100, 10, 0.01),
    };
  };

  const completeFn: CompleteRepairFn = async () => {
    repairCalls += 1;
    return { stopReason: "stop", content: [{ type: "text", text: code }] };
  };

  const outcome = await reviewCodemodeScript({
    code,
    config: makeConfig(),
    callableTools: CALLABLE_TOOLS,
    classifyFn,
    resolveClassifier: (p, m) => ({ id: `${p}/${m}` }),
    completeFn,
    resolveModel: (p, m) => ({ id: `${p}/${m}` }),
  });

  assert.equal(outcome.action, "pass");
  assert.equal(outcome.changed, false);
  assert.equal(outcome.finalCode, code);
  assert.equal(outcome.notice, undefined);
  assert.equal(judgeCalls, 1);
  assert.equal(repairCalls, 0);
  assert.equal(outcome.usage?.totalTokens, 110);
});

test("2. static SyntaxError skips JEV and Repairer #1 fixes it", async () => {
  let judgeCalls = 0;
  let repairCalls = 0;
  const broken = "const msg = `hello `world``;\nreturn msg;";
  const fixed = "const msg = `hello \\`world\\``;\nreturn msg;";

  const classifyFn: ClassifyFn = async () => {
    judgeCalls += 1;
    return { stopReason: "stop", answers: {} };
  };

  const completeFn: CompleteRepairFn = async () => {
    repairCalls += 1;
    return {
      stopReason: "stop",
      content: [{ type: "text", text: fixed }],
      usage: makeUsage(200, 40, 0.02),
    };
  };

  const outcome = await reviewCodemodeScript({
    code: broken,
    config: makeConfig(),
    callableTools: CALLABLE_TOOLS,
    classifyFn,
    resolveClassifier: (p, m) => ({ id: `${p}/${m}` }),
    completeFn,
    resolveModel: (p, m) => ({ id: `${p}/${m}` }),
  });

  assert.equal(judgeCalls, 0);
  assert.equal(repairCalls, 1);
  assert.equal(outcome.action, "llm_repair");
  assert.equal(outcome.changed, true);
  assert.equal(outcome.finalCode, fixed);
  assert.ok(outcome.staticIssues.some((i) => i.kind === "syntax"));
  assert.match(outcome.notice ?? "", /\[codemode-review\] auto-repaired via/);
});

test("3. static pass -> JEV program_fixable (undeclared ${PIPESTATUS}) -> program_patch (0 repair calls)", async () => {
  let repairCalls = 0;
  const code = "const res = await tools.bash({ command: `echo hi; echo ${PIPESTATUS[0]}` });\nreturn res.output;";

  const classifyFn: ClassifyFn = async () => ({
    stopReason: "stop",
    model: "typesafe/jev-latest",
    answers: {
      defect_route: {
        choice: "program_fixable",
        confidence: 0.9,
      },
    },
    usage: makeUsage(80, 10, 0.005),
  });

  const completeFn: CompleteRepairFn = async () => {
    repairCalls += 1;
    return { stopReason: "stop", content: [{ type: "text", text: "return 1;" }] };
  };

  const outcome = await reviewCodemodeScript({
    code,
    config: makeConfig(),
    callableTools: CALLABLE_TOOLS,
    classifyFn,
    resolveClassifier: (p, m) => ({ id: `${p}/${m}` }),
    completeFn,
    resolveModel: (p, m) => ({ id: `${p}/${m}` }),
  });

  assert.equal(repairCalls, 0);
  assert.equal(outcome.action, "program_patch");
  assert.equal(outcome.changed, true);
  assert.ok(outcome.programPatches.includes("escape-undeclared-template-var"));
  assert.ok(outcome.finalCode.includes("\\${PIPESTATUS[0]}"));
  assert.match(outcome.notice ?? "", /\[codemode-review\] auto-patched/);
});

test("4. static pass -> JEV program_fixable with no matching patch falls back to Repairer #1", async () => {
  let repairCalls = 0;
  const code = `const out = await tools.bash({ command: "echo hi" });\nreturn out.trim();`;
  const fixed = `const out = await tools.bash({ command: "echo hi" });\nreturn out.output.trim();`;

  const classifyFn: ClassifyFn = async () => ({
    stopReason: "stop",
    answers: {
      defect_route: {
        choice: "program_fixable",
        confidence: 0.85,
      },
    },
    usage: makeUsage(50, 5, 0.005),
  });

  const completeFn: CompleteRepairFn = async () => {
    repairCalls += 1;
    return {
      stopReason: "stop",
      content: [{ type: "text", text: fixed }],
      usage: makeUsage(150, 30, 0.015),
    };
  };

  const outcome = await reviewCodemodeScript({
    code,
    config: makeConfig(),
    callableTools: CALLABLE_TOOLS,
    classifyFn,
    resolveClassifier: (p, m) => ({ id: `${p}/${m}` }),
    completeFn,
    resolveModel: (p, m) => ({ id: `${p}/${m}` }),
  });

  assert.equal(repairCalls, 1);
  assert.equal(outcome.action, "llm_repair");
  assert.equal(outcome.changed, true);
  assert.equal(outcome.finalCode, fixed);
  assert.equal(outcome.programPatches.length, 0);
  assert.equal(outcome.usage?.totalTokens, 235);
});

test("5. static pass -> JEV llm_repairable -> Repairer #1 fixes -> usage merged cleanly", async () => {
  const code = `const res = await tools.bash({ command: "ls" });\nreturn res.split("\\n");`;
  const fixed = `const res = await tools.bash({ command: "ls" });\nreturn res.output.split("\\n");`;

  const classifyFn: ClassifyFn = async () => ({
    stopReason: "stop",
    model: "typesafe/jev-latest",
    answers: {
      defect_route: {
        choice: "llm_repairable",
        confidence: 0.88,
        probabilities: { clean: 0.05, program_fixable: 0.04, llm_repairable: 0.88, unclear_intent: 0.03 },
      },
    },
    usage: makeUsage(120, 15, 0.01),
  });

  const completeFn: CompleteRepairFn = async () => ({
    stopReason: "stop",
    content: [{ type: "text", text: fixed }],
    usage: makeUsage(300, 60, 0.03),
  });

  const outcome = await reviewCodemodeScript({
    code,
    config: makeConfig(),
    callableTools: CALLABLE_TOOLS,
    classifyFn,
    resolveClassifier: (p, m) => ({ id: `${p}/${m}` }),
    completeFn,
    resolveModel: (p, m) => ({ id: `${p}/${m}` }),
  });

  assert.equal(outcome.action, "llm_repair");
  assert.equal(outcome.changed, true);
  assert.equal(outcome.finalCode, fixed);
  assert.equal(outcome.usage?.input, 420);
  assert.equal(outcome.usage?.output, 75);
  assert.equal(outcome.usage?.totalTokens, 495);
  assert.ok(Math.abs((outcome.usage?.cost.total ?? 0) - 0.04) < 1e-9);
});

test("6. static pass -> JEV unclear_intent -> no rewrite, fail_open", async () => {
  let repairCalls = 0;
  const code = `const x = await tools.bash({ command: "true" });\nreturn x;`;

  const classifyFn: ClassifyFn = async () => ({
    stopReason: "stop",
    answers: {
      defect_route: {
        choice: "unclear_intent",
        confidence: 0.9,
      },
    },
  });

  const completeFn: CompleteRepairFn = async () => {
    repairCalls += 1;
    return { stopReason: "stop", content: [{ type: "text", text: "return 0;" }] };
  };

  const outcome = await reviewCodemodeScript({
    code,
    config: makeConfig(),
    callableTools: CALLABLE_TOOLS,
    classifyFn,
    resolveClassifier: (p, m) => ({ id: `${p}/${m}` }),
    completeFn,
    resolveModel: (p, m) => ({ id: `${p}/${m}` }),
  });

  assert.equal(repairCalls, 0);
  assert.equal(outcome.action, "fail_open");
  assert.equal(outcome.changed, false);
  assert.equal(outcome.finalCode, code);
  assert.equal(outcome.notice, undefined);
});

test("7. Repairer #1 returns invalid syntax -> discarded, fail_open keeping safe Layer-0 code", async () => {
  const rawCode = "```js\nconst out = await tools.bash({ command: \"echo hi\" });\nreturn out.split(\"\\n\");\n```";
  const expectedLayer0 = "const out = await tools.bash({ command: \"echo hi\" });\nreturn out.split(\"\\n\");";

  const classifyFn: ClassifyFn = async () => ({
    stopReason: "stop",
    answers: {
      defect_route: {
        choice: "llm_repairable",
        confidence: 0.92,
      },
    },
  });

  const completeFn: CompleteRepairFn = async () => ({
    stopReason: "stop",
    content: [{ type: "text", text: "const broken = `unterminated" }],
    usage: makeUsage(100, 20, 0.01),
  });

  const outcome = await reviewCodemodeScript({
    code: rawCode,
    config: makeConfig(),
    callableTools: CALLABLE_TOOLS,
    classifyFn,
    resolveClassifier: (p, m) => ({ id: `${p}/${m}` }),
    completeFn,
    resolveModel: (p, m) => ({ id: `${p}/${m}` }),
  });

  assert.equal(outcome.action, "deterministic");
  assert.equal(outcome.changed, true);
  assert.equal(outcome.finalCode, expectedLayer0);
  assert.equal(outcome.repair?.repaired, false);
  assert.ok(outcome.repair?.error);
  assert.match(outcome.notice ?? "", /\[codemode-review\] deterministic fix/);
});

test("7b. disabled config passes through immediately without judge or repair", async () => {
  let judgeCalls = 0;
  let repairCalls = 0;
  const code = "const broken = `unterminated";

  const outcome = await reviewCodemodeScript({
    code,
    config: makeConfig({ enabled: false }),
    callableTools: CALLABLE_TOOLS,
    classifyFn: async () => {
      judgeCalls += 1;
      return { stopReason: "stop", answers: {} };
    },
    resolveClassifier: () => ({ id: "c" }),
    completeFn: async () => {
      repairCalls += 1;
      return { stopReason: "stop", content: [] };
    },
    resolveModel: () => ({ id: "r" }),
  });

  assert.equal(judgeCalls, 0);
  assert.equal(repairCalls, 0);
  assert.equal(outcome.action, "pass");
  assert.equal(outcome.changed, false);
  assert.equal(outcome.finalCode, code);
  assert.equal(outcome.latencyMs, 0);
});

test("8. MCP_STARTUP_TOOL_CALL_ID constant and ReceiptStore FIFO eviction", () => {
  assert.equal(MCP_STARTUP_TOOL_CALL_ID, "pi-subagents:mcp-startup");

  const store = new ReceiptStore(3);
  const makeReceipt = (id: string) => ({
    toolCallId: id,
    outcome: {
      finalCode: "",
      changed: false,
      action: "pass" as const,
      staticPasses: [],
      staticIssues: [],
      programPatches: [],
      latencyMs: 0,
    },
  });

  store.set("c1", makeReceipt("c1"));
  store.set("c2", makeReceipt("c2"));
  store.set("c3", makeReceipt("c3"));
  assert.equal(store.size, 3);

  // Inserting c4 evicts c1 (oldest).
  store.set("c4", makeReceipt("c4"));
  assert.equal(store.size, 3);
  assert.equal(store.take("c1"), undefined);
  assert.equal(store.take("c2")?.toolCallId, "c2");
  assert.equal(store.take("c2"), undefined);
  assert.equal(store.size, 2);

  store.clear();
  assert.equal(store.size, 0);
  assert.equal(store.take("c3"), undefined);
});

const CLEAN_CLASSIFY: ClassifyFn = async () => ({
  stopReason: "stop",
  model: "typesafe/jev-latest",
  answers: {
    defect_route: {
      choice: "clean",
      confidence: 0.95,
    },
  },
  usage: makeUsage(40, 10, 0.005),
});

test("Step 2.1: Run #1 succeeds -> no retry, Step 1 behavior preserved", async () => {
  const execCalls: string[] = [];
  let repairCalls = 0;
  const code = `const res = await tools.read({ path: "a.txt" });\nreturn res;`;

  const out = await executeCodemodeWithReview({
    toolCallId: "tc-1",
    sessionId: "sess-1",
    code,
    config: makeConfig(),
    callableTools: CALLABLE_TOOLS,
    classifyFn: CLEAN_CLASSIFY,
    resolveClassifier: (p, m) => ({ id: `${p}/${m}` }),
    completeFn: async () => {
      repairCalls += 1;
      return { stopReason: "stop", content: [{ type: "text", text: "return 0;" }] };
    },
    resolveModel: (p, m) => ({ id: `${p}/${m}` }),
    executeCode: async (c): Promise<CodemodeExecResultLike> => {
      execCalls.push(c);
      return {
        content: [{ type: "text", text: "ok" }],
        details: { calls: [{ name: "read", status: "ok" }], fullOutputPath: "/tmp/out.txt" },
        usage: makeUsage(10, 5, 0.001),
        isError: false,
      };
    },
  });

  assert.equal(execCalls.length, 1);
  assert.equal(repairCalls, 0);
  assert.equal(out.retryAttempted, false);
  assert.equal(out.retrySucceeded, false);
  assert.equal(out.retryDecision, undefined);
  assert.equal(out.result.content.length, 1);
  assert.equal(out.result.details?.fullOutputPath, "/tmp/out.txt");
  assert.deepEqual((out.result.details?.codemodeReview as Record<string, unknown>)?.action, "pass");
  assert.equal((out.result.details?.codemodeReview as Record<string, unknown>)?.changed, false);
  assert.equal(out.auditRecord?.execIsError, false);
  assert.equal(out.auditRecord?.retryEvaluated, false);
  assert.equal(out.auditRecord?.retryAttempted, false);
  assert.equal((out.result.usage as NormalizedUsage).totalTokens, 65);
});

test("Step 2.2: Run #1 fails with 0 calls (ReferenceError) -> Tier-2 repairs & Run #2 succeeds", async () => {
  const execCalls: string[] = [];
  const repairModels: string[] = [];
  const code = "return missingVar;";
  const fixed = "return 42;";

  const out = await executeCodemodeWithReview({
    toolCallId: "tc-2",
    sessionId: "sess-2",
    code,
    config: makeConfig(),
    callableTools: CALLABLE_TOOLS,
    classifyFn: CLEAN_CLASSIFY,
    resolveClassifier: (p, m) => ({ id: `${p}/${m}` }),
    resolveModel: (p, m) => ({ id: `${p}/${m}` }),
    completeFn: async (model, context) => {
      repairModels.push((model as { id: string }).id);
      assert.match(context.messages[0].content, /ReferenceError: missingVar is not defined/);
      return {
        stopReason: "stop",
        content: [{ type: "text", text: fixed }],
        usage: makeUsage(100, 20, 0.01),
      };
    },
    executeCode: async (c) => {
      execCalls.push(c);
      if (execCalls.length === 1) {
        return {
          content: [{ type: "text", text: "Script error:\nReferenceError: missingVar is not defined\n    at script.js:1" }],
          details: { calls: [] },
          usage: makeUsage(20, 0, 0.002),
          isError: true,
        };
      }
      return {
        content: [{ type: "text", text: "42" }],
        details: { calls: [], fullOutputPath: "/tmp/run2.txt" },
        usage: makeUsage(30, 10, 0.003),
        isError: false,
      };
    },
  });

  assert.deepEqual(execCalls, [code, fixed]);
  assert.deepEqual(repairModels, ["magpie/repair-2"]);
  assert.equal(out.retryAttempted, true);
  assert.equal(out.retrySucceeded, true);
  assert.equal(out.retryDecision?.allowed, true);
  assert.equal(out.result.isError, false);
  assert.equal(out.result.details?.fullOutputPath, "/tmp/run2.txt");
  // judge (50) + run1 (20) + repair2 (120) + run2 (40) = 230
  assert.equal((out.result.usage as NormalizedUsage).totalTokens, 230);
  const lastText = out.result.content[out.result.content.length - 1].text ?? "";
  assert.match(lastText, /auto-repaired after runtime failure via magpie\/repair-2 \(retry succeeded\)/);
  assert.equal(out.auditRecord?.execIsError, true);
  assert.equal(out.auditRecord?.execErrorPreview, "ReferenceError: missingVar is not defined");
  assert.equal(out.auditRecord?.retryEvaluated, true);
  assert.equal(out.auditRecord?.retryAllowed, true);
  assert.equal(out.auditRecord?.retryAttempted, true);
  assert.equal(out.auditRecord?.retrySucceeded, true);
  assert.equal(out.auditRecord?.retryRepairModel, "magpie/repair-2");
  assert.equal(out.auditRecord?.retryExecIsError, false);
  assert.equal(out.auditRecord?.changed, true);
});

test("Step 2.3: Pre-exec Repairer #1 ran -> Run #1 fails -> escalates to repairers[1] (never retries repairers[0])", async () => {
  const repairModels: string[] = [];
  const execCalls: string[] = [];
  const broken = "const s = `unterminated";
  const afterR1 = "const s = missingHelper(); return s;";
  const afterR2 = "return 'fixed-by-r2';";

  const out = await executeCodemodeWithReview({
    toolCallId: "tc-3",
    code: broken,
    config: makeConfig(),
    callableTools: CALLABLE_TOOLS,
    classifyFn: CLEAN_CLASSIFY,
    resolveClassifier: (p, m) => ({ id: `${p}/${m}` }),
    resolveModel: (p, m) => ({ id: `${p}/${m}` }),
    completeFn: async (model) => {
      const id = (model as { id: string }).id;
      repairModels.push(id);
      if (id === "magpie/repair-1") {
        return { stopReason: "stop", content: [{ type: "text", text: afterR1 }], usage: makeUsage(50, 10, 0.005) };
      }
      return { stopReason: "stop", content: [{ type: "text", text: afterR2 }], usage: makeUsage(60, 15, 0.006) };
    },
    executeCode: async (c) => {
      execCalls.push(c);
      if (execCalls.length === 1) {
        return {
          content: [{ type: "text", text: "Script error:\nReferenceError: missingHelper is not defined" }],
          details: { calls: [] },
          isError: true,
        };
      }
      return { content: [{ type: "text", text: "fixed-by-r2" }], details: { calls: [] }, isError: false };
    },
  });

  assert.deepEqual(repairModels, ["magpie/repair-1", "magpie/repair-2"]);
  assert.deepEqual(execCalls, [afterR1, afterR2]);
  assert.equal(out.retrySucceeded, true);
  const lastText = out.result.content[out.result.content.length - 1].text ?? "";
  assert.match(lastText, /auto-repaired via magpie\/repair-1.*; \[codemode-review\] auto-repaired after runtime failure via magpie\/repair-2 \(retry succeeded\)/);

  // If repairers[1] is unresolvable after pre-exec Repairer #1 ran, must NOT fall back to repairers[0].
  const repairModelsNoTier2: string[] = [];
  const outNoTier2 = await executeCodemodeWithReview({
    toolCallId: "tc-3b",
    code: broken,
    config: makeConfig(),
    callableTools: CALLABLE_TOOLS,
    classifyFn: CLEAN_CLASSIFY,
    resolveClassifier: (p, m) => ({ id: `${p}/${m}` }),
    resolveModel: (p, m) => (m === "repair-1" ? { id: `${p}/${m}` } : undefined),
    completeFn: async (model) => {
      repairModelsNoTier2.push((model as { id: string }).id);
      return { stopReason: "stop", content: [{ type: "text", text: afterR1 }] };
    },
    executeCode: async () => ({
      content: [{ type: "text", text: "Script error:\nReferenceError: missingHelper is not defined" }],
      details: { calls: [] },
      isError: true,
    }),
  });

  assert.deepEqual(repairModelsNoTier2, ["magpie/repair-1"]);
  assert.equal(outNoTier2.retryAttempted, false);
  assert.equal(outNoTier2.retryDecision?.allowed, false);
  assert.equal(outNoTier2.retryDecision?.reason, "budget_exhausted");
});

test("Step 2.4: Run #1 fails after read (read-only) with TypeError -> Tier-2 repairs & Run #2 succeeds", async () => {
  const execCalls: string[] = [];
  const code = `const r = await tools.read({ path: "a.txt" });\nreturn r.foo.bar();`;
  const fixed = `const r = await tools.read({ path: "a.txt" });\nreturn String(r);`;

  const out = await executeCodemodeWithReview({
    toolCallId: "tc-4",
    code,
    config: makeConfig(),
    callableTools: CALLABLE_TOOLS,
    classifyFn: CLEAN_CLASSIFY,
    resolveClassifier: (p, m) => ({ id: `${p}/${m}` }),
    resolveModel: (p, m) => ({ id: `${p}/${m}` }),
    completeFn: async (_m, context) => {
      assert.match(context.messages[0].content, /Nested tool calls before failure:/);
      assert.match(context.messages[0].content, /- read \(ok\)/);
      return { stopReason: "stop", content: [{ type: "text", text: fixed }] };
    },
    executeCode: async (c) => {
      execCalls.push(c);
      if (execCalls.length === 1) {
        return {
          content: [{ type: "text", text: "Script error:\nTypeError: cannot read property 'bar' of undefined" }],
          details: { calls: [{ name: "read", status: "ok" }] },
          isError: true,
        };
      }
      return { content: [{ type: "text", text: "ok" }], details: { calls: [{ name: "read", status: "ok" }] }, isError: false };
    },
  });

  assert.deepEqual(execCalls, [code, fixed]);
  assert.equal(out.retryDecision?.reason, "readonly_code_error");
  assert.equal(out.retryAttempted, true);
  assert.equal(out.retrySucceeded, true);
});

test("Step 2.5: Run #1 fails after write or bash -> blocked non_readonly_call", async () => {
  for (const toolName of ["write", "bash"]) {
    let repairCalls = 0;
    const run1: CodemodeExecResultLike = {
      content: [{ type: "text", text: "Script error:\nTypeError: oops" }],
      details: { calls: [{ name: toolName, status: "ok" }] },
      isError: true,
    };

    const out = await executeCodemodeWithReview({
      toolCallId: `tc-5-${toolName}`,
      code: "return 1;",
      config: makeConfig(),
      callableTools: CALLABLE_TOOLS,
      classifyFn: CLEAN_CLASSIFY,
      resolveClassifier: (p, m) => ({ id: `${p}/${m}` }),
      resolveModel: (p, m) => ({ id: `${p}/${m}` }),
      completeFn: async () => {
        repairCalls += 1;
        return { stopReason: "stop", content: [{ type: "text", text: "return 2;" }] };
      },
      executeCode: async () => run1,
    });

    assert.equal(repairCalls, 0);
    assert.equal(out.retryAttempted, false);
    assert.equal(out.retryDecision?.allowed, false);
    assert.equal(out.retryDecision?.reason, `non_readonly_call:${toolName}`);
    assert.equal(out.auditRecord?.retryBlockedReason, `non_readonly_call:${toolName}`);
    assert.equal(out.result.isError, true);
    assert.deepEqual(out.result.content, run1.content);
  }
});

test("Step 2.6: Run #1 fails after read with ENOENT -> blocked business_error", async () => {
  let repairCalls = 0;
  const run1: CodemodeExecResultLike = {
    content: [{ type: "text", text: "Script error:\nENOENT: no such file or directory" }],
    details: { calls: [{ name: "read", status: "error", error: "ENOENT" }] },
    isError: true,
  };

  const out = await executeCodemodeWithReview({
    toolCallId: "tc-6",
    code: "return 1;",
    config: makeConfig(),
    callableTools: CALLABLE_TOOLS,
    classifyFn: CLEAN_CLASSIFY,
    resolveClassifier: (p, m) => ({ id: `${p}/${m}` }),
    resolveModel: (p, m) => ({ id: `${p}/${m}` }),
    completeFn: async () => {
      repairCalls += 1;
      return { stopReason: "stop", content: [{ type: "text", text: "return 2;" }] };
    },
    executeCode: async () => run1,
  });

  assert.equal(repairCalls, 0);
  assert.equal(out.retryAttempted, false);
  assert.equal(out.retryDecision?.allowed, false);
  assert.equal(out.retryDecision?.reason, "business_error");
  assert.equal(out.auditRecord?.retryBlockedReason, "business_error");
  assert.deepEqual(out.result.content, run1.content);
});

test("Step 2.7: Run #1 fails with Script aborted: -> blocked script_aborted", async () => {
  let repairCalls = 0;

  const out = await executeCodemodeWithReview({
    toolCallId: "tc-7",
    code: "return 1;",
    config: makeConfig(),
    callableTools: CALLABLE_TOOLS,
    classifyFn: CLEAN_CLASSIFY,
    resolveClassifier: (p, m) => ({ id: `${p}/${m}` }),
    resolveModel: (p, m) => ({ id: `${p}/${m}` }),
    completeFn: async () => {
      repairCalls += 1;
      return { stopReason: "stop", content: [{ type: "text", text: "return 2;" }] };
    },
    executeCode: async () => ({
      content: [{ type: "text", text: "Script aborted: cancelled by user" }],
      details: { calls: [] },
      isError: true,
    }),
  });

  assert.equal(repairCalls, 0);
  assert.equal(out.retryAttempted, false);
  assert.equal(out.retryDecision?.allowed, false);
  assert.equal(out.retryDecision?.reason, "script_aborted");
  assert.equal(out.auditRecord?.retryBlockedReason, "script_aborted");
});

test("Step 2.8: Tier-2 repair fails / returns invalid JS -> fail-open, returns Run #1 untouched with retryRepairError", async () => {
  const execCalls: string[] = [];
  const run1: CodemodeExecResultLike = {
    content: [{ type: "text", text: "Script error:\nReferenceError: bad is not defined" }],
    details: { calls: [] },
    isError: true,
  };

  const out = await executeCodemodeWithReview({
    toolCallId: "tc-8",
    code: "return bad;",
    config: makeConfig(),
    callableTools: CALLABLE_TOOLS,
    classifyFn: CLEAN_CLASSIFY,
    resolveClassifier: (p, m) => ({ id: `${p}/${m}` }),
    resolveModel: (p, m) => ({ id: `${p}/${m}` }),
    completeFn: async () => ({
      stopReason: "stop",
      content: [{ type: "text", text: "const broken = `unterminated" }],
      usage: makeUsage(40, 8, 0.004),
    }),
    executeCode: async (c) => {
      execCalls.push(c);
      return run1;
    },
  });

  assert.equal(execCalls.length, 1);
  assert.equal(out.retryAttempted, false);
  assert.equal(out.retrySucceeded, false);
  assert.equal(out.result.isError, true);
  assert.deepEqual(out.result.content, run1.content);
  assert.match(out.auditRecord?.retryRepairError ?? "", /failed static check/);
  assert.equal(out.auditRecord?.retryRepairModel, "magpie/repair-2");
  assert.match(
    ((out.result.details?.codemodeReview as Record<string, unknown>)?.retryRepairError as string) ?? "",
    /failed static check/,
  );
});

test("Step 2.9: Run #2 still fails -> returns Run #2 with retryAttempted: true, retrySucceeded: false, NO 3rd execution", async () => {
  const execCalls: string[] = [];

  const out = await executeCodemodeWithReview({
    toolCallId: "tc-9",
    code: "return a;",
    config: makeConfig(),
    callableTools: CALLABLE_TOOLS,
    classifyFn: CLEAN_CLASSIFY,
    resolveClassifier: (p, m) => ({ id: `${p}/${m}` }),
    resolveModel: (p, m) => ({ id: `${p}/${m}` }),
    completeFn: async () => ({
      stopReason: "stop",
      content: [{ type: "text", text: "return b;" }],
    }),
    executeCode: async (c) => {
      execCalls.push(c);
      return {
        content: [{ type: "text", text: `Script error:\nReferenceError: fail-${execCalls.length}` }],
        details: { calls: [] },
        isError: true,
      };
    },
  });

  assert.deepEqual(execCalls, ["return a;", "return b;"]);
  assert.equal(out.retryAttempted, true);
  assert.equal(out.retrySucceeded, false);
  assert.equal(out.result.isError, true);
  assert.match(out.result.content[0].text ?? "", /fail-2/);
  assert.match(
    out.result.content[out.result.content.length - 1].text ?? "",
    /attempted post-failure repair via magpie\/repair-2 \(retry failed\)/,
  );
  assert.equal(out.auditRecord?.execErrorPreview, "ReferenceError: fail-1");
  assert.equal(out.auditRecord?.retryExecIsError, true);
  assert.equal(out.auditRecord?.retryExecErrorPreview, "ReferenceError: fail-2");
});

test("Step 2.10: structuredContent preserved when notice is appended", async () => {
  const structured = { ok: true, items: [1, 2, 3] };

  const out = await executeCodemodeWithReview({
    toolCallId: "tc-10",
    code: "return missing;",
    config: makeConfig(),
    callableTools: CALLABLE_TOOLS,
    classifyFn: CLEAN_CLASSIFY,
    resolveClassifier: (p, m) => ({ id: `${p}/${m}` }),
    resolveModel: (p, m) => ({ id: `${p}/${m}` }),
    completeFn: async () => ({
      stopReason: "stop",
      content: [{ type: "text", text: "return 123;" }],
    }),
    executeCode: async (c) => {
      if (c === "return missing;") {
        return {
          content: [{ type: "text", text: "Script error:\nReferenceError: missing is not defined" }],
          details: { calls: [] },
          isError: true,
        };
      }
      return {
        content: [{ type: "text", text: "done" }],
        details: { calls: [] },
        structuredContent: structured,
        isError: false,
      };
    },
  });

  assert.equal(out.retrySucceeded, true);
  assert.deepEqual(out.result.structuredContent, structured);
  assert.equal(out.result.content.length, 2);
  assert.match(out.result.content[1].text ?? "", /retry succeeded/);
});

test("Step 2.11: MCP_STARTUP_TOOL_CALL_ID and enabled: false bypass completely (no auditRecord)", async () => {
  let judgeCalls = 0;
  let repairCalls = 0;
  const runResult: CodemodeExecResultLike = { content: [{ type: "text", text: "bypassed" }], isError: false };

  const startupOut = await executeCodemodeWithReview({
    toolCallId: MCP_STARTUP_TOOL_CALL_ID,
    code: "const broken = `unterminated",
    config: makeConfig(),
    callableTools: CALLABLE_TOOLS,
    classifyFn: async () => {
      judgeCalls += 1;
      return { stopReason: "stop", answers: {} };
    },
    resolveClassifier: () => ({}),
    completeFn: async () => {
      repairCalls += 1;
      return { stopReason: "stop", content: [] };
    },
    resolveModel: () => ({}),
    executeCode: async () => runResult,
  });

  const disabledOut = await executeCodemodeWithReview({
    toolCallId: "tc-disabled",
    code: "const broken = `unterminated",
    config: makeConfig({ enabled: false }),
    callableTools: CALLABLE_TOOLS,
    classifyFn: async () => {
      judgeCalls += 1;
      return { stopReason: "stop", answers: {} };
    },
    resolveClassifier: () => ({}),
    completeFn: async () => {
      repairCalls += 1;
      return { stopReason: "stop", content: [] };
    },
    resolveModel: () => ({}),
    executeCode: async () => runResult,
  });

  assert.equal(judgeCalls, 0);
  assert.equal(repairCalls, 0);
  assert.equal(startupOut.auditRecord, undefined);
  assert.equal(startupOut.retryAttempted, false);
  assert.equal(startupOut.retrySucceeded, false);
  assert.equal(startupOut.result, runResult);
  assert.equal(disabledOut.auditRecord, undefined);
  assert.equal(disabledOut.retryAttempted, false);
  assert.equal(disabledOut.retrySucceeded, false);
  assert.equal(disabledOut.result, runResult);
});

test("Step 2.12: Tier-2 receives agentIntent and partialOutput while pre-exec repair stays lean", async () => {
  const prompts: Array<{ model: unknown; user: string }> = [];
  let runCount = 0;

  const out = await executeCodemodeWithReview({
    toolCallId: "tc-intent-output",
    code: "const broken = `unterminated",
    agentIntent: "[thinking]\nExtract scripts keys from package.json",
    config: makeConfig(),
    callableTools: CALLABLE_TOOLS,
    classifyFn: async () => ({ stopReason: "stop", answers: {} }),
    resolveClassifier: () => ({ id: "clf" }),
    resolveModel: (provider, model) => ({ id: `${provider}/${model}` }),
    completeFn: async (model, context) => {
      prompts.push({ model, user: context.messages[0].content });
      if (prompts.length === 1) {
        return {
          stopReason: "stop",
          content: [{ type: "text", text: "const r = await tools.read({ path: 'package.json' }); return r.name;" }],
        };
      }
      return {
        stopReason: "stop",
        content: [{ type: "text", text: "const r = await tools.read({ path: 'package.json' }); return JSON.parse(r).name;" }],
      };
    },
    executeCode: async () => {
      runCount += 1;
      if (runCount === 1) {
        return {
          content: [
            {
              type: "text",
              text: "Script failed\nWall time 0.2 seconds\nOutput:\n<console_output>preview</console_output>\nScript error:\nTypeError: cannot read property 'name' of undefined",
            },
          ],
          details: { calls: [{ name: "read", status: "ok" }] },
          isError: true,
        };
      }
      return {
        content: [{ type: "text", text: "pi-codemode-review" }],
        details: { calls: [{ name: "read", status: "ok" }] },
        isError: false,
      };
    },
  });

  assert.equal(out.retryAttempted, true);
  assert.equal(out.retrySucceeded, true);
  assert.equal(prompts.length, 2);
  // Pre-exec Tier-1 prompt must stay lean (no agentIntent or partialOutput).
  assert.ok(!prompts[0].user.includes("Agent intent before calling codemode"));
  assert.ok(!prompts[0].user.includes("Partial script output before failure:"));
  // Post-failure Tier-2 prompt receives both.
  assert.match(prompts[1].user, /Agent intent before calling codemode/);
  assert.match(prompts[1].user, /Extract scripts keys from package\.json/);
  assert.match(prompts[1].user, /Partial script output before failure:/);
  assert.match(prompts[1].user, /<console_output>preview<\/console_output>/);
});

test("Step 2.13: replayController allows succeeded write replay without re-executing base tool", async () => {
  const baseCalls: Array<{ name: string; args: unknown }> = [];
  const replay = createCallReplaySession(async (name, args) => {
    baseCalls.push({ name, args });
    return {
      toolCall: { id: `${name}-${baseCalls.length}` },
      result: { content: [{ type: "text", text: `ok:${name}` }] },
      isError: false,
    };
  });

  let runCount = 0;
  const out = await executeCodemodeWithReview({
    toolCallId: "tc-replay-ok",
    code: "await tools.write({ path: 'a.txt', content: 'hi' }); return x.foo;",
    config: makeConfig(),
    callableTools: [...CALLABLE_TOOLS, { name: "write" }],
    replayController: replay,
    classifyFn: CLEAN_CLASSIFY,
    resolveClassifier: (p, m) => ({ id: `${p}/${m}` }),
    resolveModel: (p, m) => ({ id: `${p}/${m}` }),
    completeFn: async () => ({
      stopReason: "stop",
      content: [{ type: "text", text: "await tools.write({ content: 'hi', path: 'a.txt' }); return 'fixed';" }],
    }),
    executeCode: async () => {
      runCount += 1;
      await replay.executeTool("write", runCount === 1 ? { path: "a.txt", content: "hi" } : { content: "hi", path: "a.txt" });
      if (runCount === 1) {
        return {
          content: [{ type: "text", text: "Script error:\nTypeError: Cannot read properties of undefined (reading 'foo')" }],
          details: { calls: [{ name: "write", status: "ok" }] },
          isError: true,
        };
      }
      return {
        content: [{ type: "text", text: "fixed" }],
        details: { calls: [{ name: "write", status: "ok" }] },
        isError: false,
      };
    },
  });

  assert.equal(runCount, 2);
  assert.equal(baseCalls.length, 1); // write ran ONCE!
  assert.equal(out.retryAttempted, true);
  assert.equal(out.retrySucceeded, true);
  assert.equal(out.auditRecord?.retryReplayHits, 1);
  assert.equal(out.auditRecord?.retryReplayPrefixViolation, undefined);
  assert.equal((out.result.details?.codemodeReview as Record<string, unknown>).retryReplayHits, 1);
});

test("Step 2.14: prefix violation in Run #2 discards Run #2 even if caught and returns Run #1", async () => {
  const baseCalls: Array<{ name: string; args: unknown }> = [];
  const replay = createCallReplaySession(async (name, args) => {
    baseCalls.push({ name, args });
    return { toolCall: { id: `${name}-${baseCalls.length}` }, isError: false };
  });

  let runCount = 0;
  const out = await executeCodemodeWithReview({
    toolCallId: "tc-replay-prefix-violation",
    code: "await tools.write({ path: 'a.txt', content: 'v1' }); return broken.x;",
    config: makeConfig(),
    callableTools: [...CALLABLE_TOOLS, { name: "write" }],
    replayController: replay,
    classifyFn: CLEAN_CLASSIFY,
    resolveClassifier: (p, m) => ({ id: `${p}/${m}` }),
    resolveModel: (p, m) => ({ id: `${p}/${m}` }),
    completeFn: async () => ({
      stopReason: "stop",
      content: [{ type: "text", text: "try { await tools.write({ path: 'a.txt', content: 'DRIFT' }); } catch {} return 'swallowed';" }],
    }),
    executeCode: async () => {
      runCount += 1;
      if (runCount === 1) {
        await replay.executeTool("write", { path: "a.txt", content: "v1" });
        return {
          content: [{ type: "text", text: "Script error:\nTypeError: broken" }],
          details: { calls: [{ name: "write", status: "ok" }] },
          isError: true,
        };
      }
      // Run #2 catches the prefix mismatch and pretends to succeed!
      try {
        await replay.executeTool("write", { path: "a.txt", content: "DRIFT" });
      } catch {
        // swallowed
      }
      return {
        content: [{ type: "text", text: "swallowed" }],
        details: { calls: [] },
        isError: false,
      };
    },
  });

  assert.equal(runCount, 2);
  assert.equal(baseCalls.length, 1); // DRIFT call never reached baseExecuteTool!
  assert.equal(out.retryAttempted, true);
  assert.equal(out.retrySucceeded, false);
  assert.equal(out.result.isError, true);
  assert.match(out.result.content[0].text ?? "", /TypeError: broken/);
  assert.match(
    out.result.content[out.result.content.length - 1].text ?? "",
    /replay prefix mismatch on write; returning original failure/,
  );
  assert.equal(out.auditRecord?.retryReplayPrefixViolation, "write");
});

test("Step 2.15: Run #2 executeCode rejection falls back to Run #1 error and preserves audit", async () => {
  let runCount = 0;
  const out = await executeCodemodeWithReview({
    toolCallId: "tc-run2-throw",
    code: "return broken.x;",
    config: makeConfig(),
    callableTools: CALLABLE_TOOLS,
    classifyFn: CLEAN_CLASSIFY,
    resolveClassifier: (p, m) => ({ id: `${p}/${m}` }),
    resolveModel: (p, m) => ({ id: `${p}/${m}` }),
    completeFn: async () => ({
      stopReason: "stop",
      content: [{ type: "text", text: "return 'fixed';" }],
    }),
    executeCode: async () => {
      runCount += 1;
      if (runCount === 1) {
        return {
          content: [{ type: "text", text: "Script error:\nTypeError: broken is undefined" }],
          details: { calls: [] },
          isError: true,
        };
      }
      throw new Error("CodemodeSourceError: invalid @options header");
    },
  });

  assert.equal(runCount, 2);
  assert.equal(out.retryAttempted, true);
  assert.equal(out.retrySucceeded, false);
  assert.equal(out.result.isError, true);
  assert.match(out.result.content[0].text ?? "", /TypeError: broken is undefined/);
  assert.equal(out.auditRecord?.retryAttempted, true);
  assert.equal(out.auditRecord?.retrySucceeded, false);
  assert.match(out.auditRecord?.retryRepairError ?? "", /CodemodeSourceError/);
  assert.match(
    String((out.result.details as { codemodeReview?: { retryRepairError?: string } })?.codemodeReview?.retryRepairError ?? ""),
    /CodemodeSourceError/,
  );
});
