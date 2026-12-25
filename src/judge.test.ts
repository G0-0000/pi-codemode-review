import assert from "node:assert/strict";
import { test } from "node:test";
import type { JudgeConfig } from "./types.ts";
import {
  combineNormalizedUsage,
  judgeScript,
  normalizeUsage,
  type ClassifyResultLike,
} from "./judge.ts";

const BASE_CONFIG: JudgeConfig = {
  enabled: true,
  transport: "builtin",
  chain: [
    { provider: "typesafe", model: "jev-primary" },
    { provider: "typesafe", model: "jev-fallback" },
  ],
  threshold: 0.65,
  timeoutMs: 5000,
  maxCodeChars: 50,
};

test("normalizeUsage handles full Pi shape, partial shape, and invalid inputs", () => {
  const full = normalizeUsage({
    input: 100,
    output: 20,
    cacheRead: 10,
    cacheWrite: 5,
    totalTokens: 135,
    cost: { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0.02, total: 0.33 },
  });
  assert.deepEqual(full, {
    input: 100,
    output: 20,
    cacheRead: 10,
    cacheWrite: 5,
    totalTokens: 135,
    cost: { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0.02, total: 0.33 },
  });

  const partial = normalizeUsage({ input: 42, cost: { output: 0.5 } });
  assert.deepEqual(partial, {
    input: 42,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 42,
    cost: { input: 0, output: 0.5, cacheRead: 0, cacheWrite: 0, total: 0.5 },
  });

  const selfhostShape = normalizeUsage({ input_tokens: 77, output_tokens: 3 });
  assert.deepEqual(selfhostShape, {
    input: 77,
    output: 3,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 80,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });

  assert.equal(normalizeUsage(undefined), undefined);
  assert.equal(normalizeUsage(null), undefined);
  assert.equal(normalizeUsage({}), undefined);
  assert.equal(normalizeUsage({ input: Number.NaN, output: "12" }), undefined);
  assert.equal(normalizeUsage([1, 2, 3]), undefined);
});

test("combineNormalizedUsage sums fields without mutating inputs", () => {
  const a = normalizeUsage({ input: 10, output: 5, cost: { input: 1, output: 2 } })!;
  const b = normalizeUsage({ input: 3, cacheRead: 4, cost: { cacheRead: 0.5 } })!;
  const combined = combineNormalizedUsage(a, b);
  assert.deepEqual(combined, {
    input: 13,
    output: 5,
    cacheRead: 4,
    cacheWrite: 0,
    totalTokens: 22,
    cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0, total: 3.5 },
  });
  assert.equal(a.input, 10);
  assert.equal(b.input, 3);
  assert.equal(combineNormalizedUsage(undefined, undefined), undefined);
  const cloned = combineNormalizedUsage(a, undefined)!;
  cloned.cost.input = 999;
  assert.equal(a.cost.input, 1);
});

test("judgeScript sends truncated state, maxRetries: 0, and triggers by threshold", async () => {
  let capturedState: Record<string, unknown> | undefined;
  let capturedOptions: { maxRetries?: number; signal?: AbortSignal } | undefined;

  const res = await judgeScript({
    code: "x".repeat(80),
    callableTools: [{ name: "bash" }, { name: "read" }],
    referencedToolDecls: ["declare const tools: { read(args: { path: string }): Promise<string>; };"],
    config: BASE_CONFIG,
    resolveClassifier: (provider, model) => ({ provider, model }),
    classifyFn: async (_model, context, options): Promise<ClassifyResultLike> => {
      capturedState = context.state;
      capturedOptions = options;
      return {
        stopReason: "stop",
        answers: {
          defect_route: {
            type: "choice",
            choice: "llm_repairable",
            confidence: 0.82,
            probabilities: {
              clean: 0.05,
              program_fixable: 0.1,
              llm_repairable: 0.82,
              unclear_intent: 0.03,
            },
          },
        },
        usage: { input: 50, output: 5 },
      };
    },
  });

  assert.equal((capturedState?.code as string).length, 50);
  assert.deepEqual(capturedState?.callable_tools, ["bash", "read"]);
  assert.ok(Array.isArray(capturedState?.sandbox_globals));
  assert.ok((capturedState?.sandbox_globals as string[]).includes("searchTools"));
  assert.deepEqual(capturedState?.referenced_tool_decls, [
    "declare const tools: { read(args: { path: string }): Promise<string>; };",
  ]);
  assert.equal(capturedOptions?.maxRetries, 0);
  assert.ok(capturedOptions?.signal);
  assert.equal(res.route, "llm_repairable");
  assert.equal(res.confidence, 0.82);
  assert.equal(res.triggered, true);
  assert.equal(res.modelUsed, "typesafe/jev-primary");
  assert.equal(res.usage?.totalTokens, 55);
  assert.equal(res.error, undefined);
});

test("judgeScript does not trigger for clean route or below threshold", async () => {
  const cleanRes = await judgeScript({
    code: "return 1;",
    callableTools: [],
    config: BASE_CONFIG,
    resolveClassifier: () => ({}),
    classifyFn: async () => ({
      stopReason: "stop",
      answers: {
        defect_route: { type: "choice", choice: "clean", confidence: 0.99 },
      },
    }),
  });
  assert.equal(cleanRes.route, "clean");
  assert.equal(cleanRes.triggered, false);

  const lowConfRes = await judgeScript({
    code: "return 1;",
    callableTools: [],
    config: BASE_CONFIG,
    resolveClassifier: () => ({}),
    classifyFn: async () => ({
      stopReason: "stop",
      answers: {
        defect_route: { type: "choice", choice: "program_fixable", confidence: 0.4 },
      },
    }),
  });
  assert.equal(lowConfRes.route, "program_fixable");
  assert.equal(lowConfRes.triggered, false);
});

test("judgeScript fails over sequentially and fail-opens on exhaustion", async () => {
  const calls: string[] = [];

  const failoverRes = await judgeScript({
    code: "const a = 1;",
    callableTools: [],
    config: {
      ...BASE_CONFIG,
      chain: [
        { provider: "p1", model: "missing" },
        { provider: "p2", model: "throws" },
        { provider: "p3", model: "bad-answer" },
        { provider: "p4", model: "winner" },
      ],
    },
    resolveClassifier: (_p, m) => (m === "missing" ? undefined : { id: m }),
    classifyFn: async (model) => {
      const id = (model as { id: string }).id;
      calls.push(id);
      if (id === "throws") throw new Error("network down");
      if (id === "bad-answer") {
        return {
          stopReason: "stop",
          answers: { defect_route: { type: "choice", choice: "bogus", confidence: 0.9 } },
        };
      }
      return {
        stopReason: "stop",
        answers: {
          defect_route: { type: "choice", choice: "program_fixable", confidence: 0.9 },
        },
      };
    },
  });

  assert.deepEqual(calls, ["throws", "bad-answer", "winner"]);
  assert.equal(failoverRes.route, "program_fixable");
  assert.equal(failoverRes.triggered, true);
  assert.equal(failoverRes.modelUsed, "p4/winner");

  const exhaustedRes = await judgeScript({
    code: "return 1;",
    callableTools: [],
    config: BASE_CONFIG,
    resolveClassifier: () => ({}),
    classifyFn: async () => ({ stopReason: "error", errorMessage: "upstream 503" }),
  });
  assert.equal(exhaustedRes.route, "clean");
  assert.equal(exhaustedRes.confidence, 0);
  assert.equal(exhaustedRes.triggered, false);
  assert.match(exhaustedRes.error ?? "", /upstream 503/);
});

test("judgeScript handles empty chain and caller abort without throwing", async () => {
  const emptyRes = await judgeScript({
    code: "return 1;",
    callableTools: [],
    config: { ...BASE_CONFIG, chain: [] },
    resolveClassifier: () => ({}),
    classifyFn: async () => ({ stopReason: "stop" }),
  });
  assert.equal(emptyRes.route, "clean");
  assert.equal(emptyRes.triggered, false);
  assert.match(emptyRes.error ?? "", /empty/);

  const controller = new AbortController();
  controller.abort();
  let called = false;
  const abortedRes = await judgeScript({
    code: "return 1;",
    callableTools: [],
    config: BASE_CONFIG,
    signal: controller.signal,
    resolveClassifier: () => ({}),
    classifyFn: async () => {
      called = true;
      return { stopReason: "stop" };
    },
  });
  assert.equal(called, false);
  assert.equal(abortedRes.route, "clean");
  assert.match(abortedRes.error ?? "", /aborted/);
});

test("judgeScript supports selfhost transport and auto fallback to builtin", async () => {
  let builtinCalls = 0;
  const selfhostOnly = await judgeScript({
    code: "return 1;",
    callableTools: [],
    config: { ...BASE_CONFIG, transport: "selfhost" },
    resolveClassifier: () => ({ id: "builtin" }),
    classifyFn: async () => {
      builtinCalls += 1;
      return { stopReason: "stop" };
    },
    selfhostClassifyFn: async () => ({
      stopReason: "stop",
      model: "selfhost:typesafe/jev-1.16.0",
      answers: {
        defect_route: {
          type: "choice",
          choice: "llm_repairable",
          confidence: 0.91,
          probabilities: { clean: 0.03, llm_repairable: 0.91 },
        },
      },
      usage: { input_tokens: 60, output_tokens: 4 },
    }),
  });
  assert.equal(builtinCalls, 0);
  assert.equal(selfhostOnly.modelUsed, "selfhost:typesafe/jev-1.16.0");
  assert.equal(selfhostOnly.route, "llm_repairable");
  assert.equal(selfhostOnly.triggered, true);
  assert.equal(selfhostOnly.usage?.totalTokens, 64);

  const selfhostFailNoFallback = await judgeScript({
    code: "return 1;",
    callableTools: [],
    config: { ...BASE_CONFIG, transport: "selfhost" },
    resolveClassifier: () => ({ id: "builtin" }),
    classifyFn: async () => {
      builtinCalls += 1;
      return { stopReason: "stop" };
    },
    selfhostClassifyFn: async () => ({
      stopReason: "error",
      errorMessage: "proxy timeout",
    }),
  });
  assert.equal(builtinCalls, 0);
  assert.equal(selfhostFailNoFallback.route, "clean");
  assert.match(selfhostFailNoFallback.error ?? "", /proxy timeout/);

  const autoFallback = await judgeScript({
    code: "return 1;",
    callableTools: [],
    config: { ...BASE_CONFIG, transport: "auto" },
    resolveClassifier: () => ({ id: "builtin" }),
    selfhostClassifyFn: async () => ({
      stopReason: "error",
      errorMessage: "selfhost down",
    }),
    classifyFn: async () => {
      builtinCalls += 1;
      return {
        stopReason: "stop",
        answers: {
          defect_route: { type: "choice", choice: "program_fixable", confidence: 0.8 },
        },
      };
    },
  });
  assert.equal(builtinCalls, 1);
  assert.equal(autoFallback.modelUsed, "typesafe/jev-primary");
  assert.equal(autoFallback.route, "program_fixable");
  assert.equal(autoFallback.triggered, true);
});

test("judgeScript builtin transport uses Pi chain and skips selfhostClassifyFn", async () => {
  let selfhostCalls = 0;
  let builtinCalls = 0;

  const res = await judgeScript({
    code: "return 1;",
    callableTools: [],
    config: { ...BASE_CONFIG, transport: "builtin" },
    resolveClassifier: (_p, m) => ({ id: m }),
    selfhostClassifyFn: async () => {
      selfhostCalls += 1;
      return {
        stopReason: "stop",
        answers: {
          defect_route: { type: "choice", choice: "llm_repairable", confidence: 0.99 },
        },
      };
    },
    classifyFn: async () => {
      builtinCalls += 1;
      return {
        stopReason: "stop",
        answers: {
          defect_route: { type: "choice", choice: "clean", confidence: 0.95 },
        },
      };
    },
  });

  assert.equal(selfhostCalls, 0);
  assert.equal(builtinCalls, 1);
  assert.equal(res.modelUsed, "typesafe/jev-primary");
  assert.equal(res.route, "clean");
  assert.equal(res.triggered, false);
});

test("judgeScript formats callable_tools with '?' for optional params when schema required is known", async () => {
  let capturedState: Record<string, unknown> | undefined;

  await judgeScript({
    code: "return 1;",
    callableTools: [
      {
        name: "read",
        paramKeys: ["path", "offset", "limit"],
        parameters: { type: "object", properties: {}, required: ["path"] },
      },
      { name: "bash" },
      { name: "ls", paramKeys: ["path"] },
      {
        name: "tool",
        paramKeys: ["path", "limit"],
        parameters: {
          type: "object",
          properties: { path: { type: "string" }, limit: { type: "number" } },
        },
      },
    ],
    config: BASE_CONFIG,
    resolveClassifier: () => ({}),
    classifyFn: async (_model, context) => {
      capturedState = context.state;
      return {
        stopReason: "stop",
        answers: { defect_route: { type: "choice", choice: "clean", confidence: 0.99 } },
      };
    },
  });

  assert.deepEqual(capturedState?.callable_tools, [
    "read(path,offset?,limit?)",
    "bash",
    "ls(path)",
    "tool(path?,limit?)",
  ]);
});
