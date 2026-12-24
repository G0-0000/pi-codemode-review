import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MCP_STARTUP_TOOL_CALL_ID } from "./pipeline.ts";
import {
  registerCodemodeReview,
  type ExtensionApiLike,
  type ExtensionContextLike,
  type ExtensionToolLike,
} from "./extension-wrapper.ts";

function withTempConfig(config: Record<string, unknown>, fn: () => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pi-cmr-ext-"));
  const cfgPath = join(dir, "config.json");
  writeFileSync(cfgPath, JSON.stringify(config), "utf8");
  const prev = process.env.PI_CODEMODE_REVIEW_CONFIG;
  process.env.PI_CODEMODE_REVIEW_CONFIG = cfgPath;
  return fn().finally(() => {
    if (prev === undefined) delete process.env.PI_CODEMODE_REVIEW_CONFIG;
    else process.env.PI_CODEMODE_REVIEW_CONFIG = prev;
    rmSync(dir, { recursive: true, force: true });
  });
}

function makeMockHarness(opts: {
  codemodeExecute: ExtensionToolLike["execute"];
  extraToolProps?: Record<string, unknown>;
  contextOverrides?: Partial<ExtensionContextLike>;
}) {
  const registeredTools = new Map<string, ExtensionToolLike>();
  const registeredCommands = new Map<string, { description: string; handler: (args: string, ctx: ExtensionContextLike) => Promise<void> }>();
  const events: string[] = [];

  const api: ExtensionApiLike = {
    marker: "api-marker",
    getAllTools() {
      return [
        {
          name: "read",
          description: "Read a file",
          parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
          execute: async () => ({ content: [] }),
        },
      ];
    },
    registerTool(tool) {
      registeredTools.set(tool.name, tool);
      return tool;
    },
    registerCommand(name, spec) {
      registeredCommands.set(name, spec);
      return spec;
    },
    on(this: ExtensionApiLike, event: string) {
      assert.equal(this.marker, "api-marker");
      events.push(event);
    },
  };

  registerCodemodeReview(api, () => (wrappedPi) => {
    wrappedPi.registerTool({
      name: "codemode",
      description: "Codemode runner",
      exposure: "model-only",
      prepareLoadout: () => ({ ok: true }),
      ...(opts.extraToolProps ?? {}),
      execute: opts.codemodeExecute,
    });
    wrappedPi.registerTool({
      name: "other_tool",
      description: "Untouched tool",
      execute: async () => ({ content: [{ type: "text", text: "other" }] }),
    });
    (wrappedPi.on as (event: string) => void)("before_agent_start");
  });

  const ctx: ExtensionContextLike = {
    modelRegistry: {
      classify: async () => ({ stopReason: "stop", answers: {} }),
      findOfType: () => undefined,
      find: () => undefined,
      streamSimple: () => ({ result: async () => ({ stopReason: "stop", content: [] }) }),
    },
    sessionManager: {
      getSessionId: () => "sess-1",
      getBranch: () => [],
    },
    ...(opts.contextOverrides ?? {}),
  };

  return { registeredTools, registeredCommands, events, ctx };
}

test("Proxy wraps only codemode, preserves tool properties and this binding, and forwards commands/events", async () => {
  const otherExecute = async () => ({ content: [{ type: "text", text: "other" }] });
  const sentinel = { tag: "custom-prop" };
  let capturedThis: unknown;

  const harness = makeMockHarness({
    extraToolProps: { customSentinel: sentinel },
    codemodeExecute: async function (this: unknown, _id, _params) {
      capturedThis = this;
      return { content: [{ type: "text", text: "ok" }], details: { calls: [] } };
    },
  });

  // Confirm non-codemode tool execute is forwarded untouched.
  const other = harness.registeredTools.get("other_tool");
  assert.ok(other);
  assert.notEqual(other.execute, otherExecute);
  const cm = harness.registeredTools.get("codemode");
  assert.ok(cm);
  assert.equal(cm.exposure, "model-only");
  assert.equal(cm.customSentinel, sentinel);
  assert.deepEqual((cm.prepareLoadout as () => unknown)(), { ok: true });
  assert.deepEqual(harness.events, ["before_agent_start"]);
  assert.ok(harness.registeredCommands.has("codemode-review-status"));

  await withTempConfig({ enabled: false }, async () => {
    const res = await cm.execute("tc-1", { code: "return 1;" }, undefined, undefined, harness.ctx);
    assert.deepEqual(res, { content: [{ type: "text", text: "ok" }], details: { calls: [] } });
    assert.equal((capturedThis as { name?: string })?.name, "codemode");
  });
});

test("MCP_STARTUP_TOOL_CALL_ID and enabled=false bypass review and invoke originalExecute once", async () => {
  const calls: string[] = [];
  const harness = makeMockHarness({
    codemodeExecute: async (toolCallId) => {
      calls.push(toolCallId);
      return { content: [{ type: "text", text: "ok" }], details: { calls: [] } };
    },
  });
  const cm = harness.registeredTools.get("codemode")!;

  await withTempConfig({ enabled: true, staticCheck: true, judge: { enabled: true } }, async () => {
    await cm.execute(MCP_STARTUP_TOOL_CALL_ID, { code: "return 1;" }, undefined, undefined, harness.ctx);
  });
  await withTempConfig({ enabled: false }, async () => {
    await cm.execute("tc-disabled", { code: "return 2;" }, undefined, undefined, harness.ctx);
  });

  assert.deepEqual(calls, [MCP_STARTUP_TOOL_CALL_ID, "tc-disabled"]);
});

test("originalExecuteCalled prevents double execution when originalExecute throws", async () => {
  let execCount = 0;
  const harness = makeMockHarness({
    codemodeExecute: async () => {
      execCount += 1;
      throw new Error("boom inside codemode");
    },
  });
  const cm = harness.registeredTools.get("codemode")!;

  await withTempConfig(
    {
      enabled: true,
      staticCheck: true,
      judge: { enabled: false },
      retryPolicy: { enabled: false },
      auditLog: join(tmpdir(), "pi-cmr-nonexistent-audit-dir", "audit.jsonl"),
    },
    async () => {
      await assert.rejects(
        () => cm.execute("tc-err", { code: "return 1;" }, undefined, undefined, harness.ctx),
        /boom inside codemode/,
      );
    },
  );
  assert.equal(execCount, 1);
});

test("/codemode-review-status notifies status report cleanly", async () => {
  const notices: Array<{ message: string; level: string }> = [];
  const harness = makeMockHarness({
    codemodeExecute: async () => ({ content: [], details: { calls: [] } }),
    contextOverrides: {
      ui: {
        notify(message, level) {
          notices.push({ message, level });
        },
      },
    },
  });

  const auditDir = mkdtempSync(join(tmpdir(), "pi-cmr-status-"));
  try {
    await withTempConfig(
      {
        enabled: true,
        auditLog: join(auditDir, "audit.jsonl"),
      },
      async () => {
        const cmd = harness.registeredCommands.get("codemode-review-status")!;
        await cmd.handler("", harness.ctx);
      },
    );
  } finally {
    rmSync(auditDir, { recursive: true, force: true });
  }

  assert.equal(notices.length, 1);
  assert.equal(notices[0].level, "info");
  assert.match(notices[0].message, /codemode-review status/);
  assert.match(notices[0].message, /retryPolicy:/);
});

test("collectCallableTools uses ctx.tools primarily and falls back to getActiveTools exposure filter", async () => {
  let capturedState: Record<string, unknown> | undefined;
  let capturedWriteHint = false;

  const registeredTools = new Map<string, ExtensionToolLike>();
  const api: ExtensionApiLike = {
    getAllTools: () => [
      {
        name: "read",
        description: "Read file",
        exposure: "direct",
        annotations: { readOnlyHint: true },
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        execute: async () => ({}),
      },
      {
        name: "write",
        description: "Write file",
        exposure: "codemode",
        parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
        execute: async () => ({}),
      },
      {
        name: "model_only_tool",
        description: "Should be excluded",
        exposure: "model-only",
        execute: async () => ({}),
      },
      {
        name: "inactive_direct_tool",
        description: "Should be excluded when inactive",
        exposure: "direct",
        execute: async () => ({}),
      },
      {
        name: "deferred_tool",
        description: "Deferred callable tool",
        exposure: "deferred",
        execute: async () => ({}),
      },
    ],
    getActiveTools: () => ["read"],
    registerTool: (tool) => {
      registeredTools.set(tool.name, tool);
      return tool;
    },
    registerCommand: () => undefined,
  };

  registerCodemodeReview(api, () => (wrappedPi) => {
    wrappedPi.registerTool({
      name: "codemode",
      execute: async () => ({ content: [{ type: "text", text: "ok" }], details: { calls: [] } }),
    });
  });

  const cm = registeredTools.get("codemode")!;
  const makeCtx = (tools?: ExtensionToolLike[]): ExtensionContextLike => ({
    ...(tools ? { tools } : {}),
    modelRegistry: {
      findOfType: () => ({ id: "clf" }),
      find: () => undefined,
      classify: async (_m, context) => {
        capturedState = (context as { state: Record<string, unknown> }).state;
        return {
          stopReason: "stop",
          answers: { defect_route: { type: "choice", choice: "clean", confidence: 0.99 } },
        };
      },
      streamSimple: () => ({ result: async () => ({ stopReason: "stop", content: [] }) }),
    },
    sessionManager: { getBranch: () => [] },
  });

  const auditDir = mkdtempSync(join(tmpdir(), "pi-cmr-callable-"));
  try {
    await withTempConfig(
      {
        enabled: true,
        staticCheck: true,
        judge: { enabled: true, transport: "builtin", chain: [{ provider: "p", model: "m" }] },
        retryPolicy: { enabled: false },
        auditLog: join(auditDir, "audit.jsonl"),
      },
      async () => {
        // Primary path: ctx.tools (contains only read + write).
        await cm.execute("tc-ctx-tools", { code: "return 1;" }, undefined, undefined, makeCtx([
          { name: "read", execute: async () => ({}) },
          { name: "write", execute: async () => ({}) },
          { name: "codemode", execute: async () => ({}) },
        ]));
        assert.deepEqual(capturedState?.callable_tools, [
          "read(path)",
          "write(path,content)",
        ]);
        capturedWriteHint = Array.isArray(capturedState?.callable_tools)
          && capturedState.callable_tools.some((x) => String(x).startsWith("write("));

        // Fallback path: no ctx.tools -> filter getAllTools using getActiveTools.
        await cm.execute("tc-fallback", { code: "return 1;" }, undefined, undefined, makeCtx(undefined));
        assert.deepEqual(capturedState?.callable_tools, [
          "read(path)",
          "write(path,content)",
          "deferred_tool",
        ]);
      },
    );
  } finally {
    rmSync(auditDir, { recursive: true, force: true });
  }
  assert.equal(capturedWriteHint, true);
});

test("registerCodemodeReview replays succeeded ctx.executeTool write calls on Run #2 and runs new read live", async () => {
  const realExecCalls: Array<{ name: string; args: unknown }> = [];
  const registeredTools = new Map<string, ExtensionToolLike>();
  let runNum = 0;

  const api: ExtensionApiLike = {
    getAllTools: () => [
      { name: "write", description: "Write file", execute: async () => ({}) },
      { name: "read", description: "Read file", annotations: { readOnlyHint: true }, execute: async () => ({}) },
    ],
    registerTool: (tool) => {
      registeredTools.set(tool.name, tool);
      return tool;
    },
    registerCommand: () => undefined,
  };

  registerCodemodeReview(api, () => (wrappedPi) => {
    wrappedPi.registerTool({
      name: "codemode",
      execute: async (_id, _params, _sig, _onUpdate, ctx) => {
        runNum += 1;
        await ctx.executeTool!("write", { path: "out.txt", content: "data" });
        if (runNum === 1) {
          return {
            content: [{ type: "text", text: "Script error:\nTypeError: x is not a function" }],
            details: { calls: [{ name: "write", status: "ok" }] },
            isError: true,
          };
        }
        const readOut = await ctx.executeTool!("read", { path: "out.txt" });
        return {
          content: [{ type: "text", text: `ok:${JSON.stringify(readOut.result)}` }],
          details: { calls: [{ name: "write", status: "ok" }, { name: "read", status: "ok" }] },
          isError: false,
        };
      },
    });
  });

  const ctx: ExtensionContextLike = {
    tools: [
      { name: "write", execute: async () => ({}) },
      { name: "read", execute: async () => ({}) },
    ],
    executeTool: async (name, args) => {
      realExecCalls.push({ name, args });
      return {
        toolCall: { id: `${name}-${realExecCalls.length}` },
        result: { content: [{ type: "text", text: `live-${name}` }] },
        isError: false,
      };
    },
    modelRegistry: {
      findOfType: () => undefined,
      find: (provider, model) => ({ provider, model }),
      classify: async () => ({ stopReason: "stop", answers: {} }),
      streamSimple: () => ({
        result: async () => ({
          stopReason: "stop",
          content: [{ type: "text", text: "await tools.write({ path: 'out.txt', content: 'data' }); return await tools.read({ path: 'out.txt' });" }],
        }),
      }),
    },
    sessionManager: { getBranch: () => [] },
  };

  const auditDir = mkdtempSync(join(tmpdir(), "pi-cmr-ext-replay-"));
  try {
    await withTempConfig(
      {
        enabled: true,
        staticCheck: true,
        judge: { enabled: false },
        retryPolicy: { enabled: true, allowReadOnlyRetry: true, maxTotalLlmRepairs: 2, readOnlyTools: ["read"] },
        auditLog: join(auditDir, "audit.jsonl"),
      },
      async () => {
        const cm = registeredTools.get("codemode")!;
        const res = (await cm.execute("tc-ext-replay", { code: "return 1;" }, undefined, undefined, ctx)) as {
          isError?: boolean;
          details?: { codemodeReview?: Record<string, unknown> };
        };
        assert.equal(res.isError, false);
        assert.equal(res.details?.codemodeReview?.retrySucceeded, true);
        assert.equal(res.details?.codemodeReview?.retryReplayHits, 1);
      },
    );
  } finally {
    rmSync(auditDir, { recursive: true, force: true });
  }

  assert.equal(runNum, 2);
  assert.deepEqual(
    realExecCalls.map((c) => c.name),
    ["write", "read"],
  );
});

test("registerCodemodeReview supports Pi Object.defineProperties non-writable/non-configurable executeTool", async () => {
  const registeredTools = new Map<string, ExtensionToolLike>();
  const realExecCalls: Array<{ name: string; args: unknown }> = [];
  let toolsGetterCalls = 0;
  let runNum = 0;

  const api: ExtensionApiLike = {
    getAllTools: () => [
      { name: "write_probe", description: "Write probe", execute: async () => ({}) },
      { name: "read_probe", description: "Read probe", annotations: { readOnlyHint: true }, execute: async () => ({}) },
    ],
    registerTool: (tool) => {
      registeredTools.set(tool.name, tool);
      return tool;
    },
    registerCommand: () => undefined,
  };

  registerCodemodeReview(api, () => (wrappedPi) => {
    wrappedPi.registerTool({
      name: "codemode",
      execute: async (_id, _params, _sig, _onUpdate, ctx) => {
        runNum += 1;
        await ctx.executeTool!("write_probe", { k: 1 });
        if (runNum === 1) {
          return {
            content: [{ type: "text", text: "Script error:\nTypeError: missing prop" }],
            details: { calls: [{ name: "write_probe", status: "ok" }] },
            isError: true,
          };
        }
        return {
          content: [{ type: "text", text: "recovered" }],
          details: { calls: [{ name: "write_probe", status: "ok" }] },
          isError: false,
        };
      },
    });
  });

  const makePiShapedCtx = (onStreamResult: () => string): ExtensionContextLike => {
    const base = {
      modelRegistry: {
        findOfType: () => undefined,
        find: (provider: string, model: string) => ({ provider, model }),
        classify: async () => ({ stopReason: "stop", answers: {} }),
        streamSimple: () => ({
          result: async () => ({
            stopReason: "stop",
            content: [{ type: "text", text: onStreamResult() }],
          }),
        }),
      },
      sessionManager: { getBranch: () => [] },
    };
    return Object.defineProperties(base, {
      tools: {
        get() {
          toolsGetterCalls += 1;
          return [
            { name: "write_probe", execute: async () => ({}) },
            { name: "read_probe", execute: async () => ({}) },
          ];
        },
      },
      executeTool: {
        value: async (name: string, args: unknown) => {
          realExecCalls.push({ name, args });
          return {
            toolCall: { id: `${name}-${realExecCalls.length}` },
            result: { content: [{ type: "text", text: `live-${name}` }] },
            isError: false,
          };
        },
      },
    }) as ExtensionContextLike;
  };

  const auditDir = mkdtempSync(join(tmpdir(), "pi-cmr-ext-define-"));
  try {
    await withTempConfig(
      {
        enabled: true,
        staticCheck: true,
        judge: { enabled: false },
        retryPolicy: { enabled: true, allowReadOnlyRetry: true, maxTotalLlmRepairs: 2, readOnlyTools: ["read_probe"] },
        auditLog: join(auditDir, "audit.jsonl"),
      },
      async () => {
        const cm = registeredTools.get("codemode")!;
        const ctx = makePiShapedCtx(() => "await tools.write_probe({ k: 1 }); return 'ok';");
        const res = (await cm.execute("tc-pi-shape", { code: "return 1;" }, undefined, undefined, ctx)) as {
          isError?: boolean;
          details?: { codemodeReview?: Record<string, unknown> };
        };
        assert.equal(res.isError, false);
        assert.equal(res.details?.codemodeReview?.retrySucceeded, true);
        assert.equal(res.details?.codemodeReview?.retryReplayHits, 1);
        assert.equal(runNum, 2);
        assert.equal(realExecCalls.length, 1);
        assert.equal(toolsGetterCalls, 2); // lazy getter preserved (not evaluated by Object.create; read twice by collectCallableTools)

        // Verify descriptor stays lazy on execCtx and prefix violation restores Run #1 error.
        runNum = 0;
        realExecCalls.length = 0;
        let prefixRun = 0;
        const prefixApi: ExtensionApiLike = {
          getAllTools: api.getAllTools,
          registerTool: (tool) => {
            registeredTools.set(tool.name, tool);
            return tool;
          },
          registerCommand: () => undefined,
        };
        registerCodemodeReview(prefixApi, () => (wrappedPi) => {
          wrappedPi.registerTool({
            name: "codemode",
            execute: async (_id, _params, _sig, _onUpdate, ctx) => {
              prefixRun += 1;
              if (prefixRun === 1) {
                await ctx.executeTool!("write_probe", { k: 1 });
                return {
                  content: [{ type: "text", text: "Script error:\nTypeError: original failure" }],
                  details: { calls: [{ name: "write_probe", status: "ok" }] },
                  isError: true,
                };
              }
              try {
                await ctx.executeTool!("read_probe", { x: 1 });
              } catch {
                // swallowed
              }
              return { content: [{ type: "text", text: "fake ok" }], details: { calls: [] }, isError: false };
            },
          });
        });
        const cmPrefix = registeredTools.get("codemode")!;
        const prefixCtx = makePiShapedCtx(() => "await tools.read_probe({ x: 1 }); return 'bad';");
        const prefixRes = (await cmPrefix.execute("tc-pi-prefix", { code: "return 1;" }, undefined, undefined, prefixCtx)) as {
          isError?: boolean;
          content?: Array<{ text?: string }>;
          details?: { codemodeReview?: Record<string, unknown> };
        };
        assert.equal(prefixRes.isError, true);
        assert.match(prefixRes.content?.[0]?.text ?? "", /TypeError: original failure/);
        assert.equal(prefixRes.details?.codemodeReview?.retryReplayPrefixViolation, "read_probe");
        assert.equal(realExecCalls.length, 1);
      },
    );
  } finally {
    rmSync(auditDir, { recursive: true, force: true });
  }
});
