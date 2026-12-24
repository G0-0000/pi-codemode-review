import assert from "node:assert/strict";
import { test } from "node:test";
import type { RepairerConfig } from "./types.ts";
import { repairScript } from "./repair.ts";

const REPAIRER: RepairerConfig = {
  provider: "magpie",
  model: "cn-aliyuncs/deepseek-v4.1-flash-1214",
  reasoning: "low",
  timeoutMs: 5000,
  maxTokens: 2048,
};

test("repairScript strips outer fences, passes options, and accepts valid candidate", async () => {
  let capturedSystem = "";
  let capturedUser = "";
  let capturedOptions: { reasoning?: string; maxTokens?: number; signal?: AbortSignal } | undefined;

  const res = await repairScript({
    code: "const out = await tools.bash({ command: 'ls' });\nreturn out.trim();",
    staticIssues: [{ kind: "sandbox_api", message: "forbidden Buffer", line: 1, column: 1 }],
    callableTools: [
      { name: "bash", paramKeys: ["command"], description: "Run a shell command in workspace" },
      { name: "read", paramKeys: ["path"], description: "Read a file" },
    ],
    repairer: REPAIRER,
    resolveModel: (provider, model) => ({ provider, model }),
    validateCode: (candidate) => ({
      ok: candidate.includes("out.output.trim()"),
      issues: candidate.includes("out.output.trim()")
        ? []
        : [{ kind: "syntax", message: "bad" }],
    }),
    completeFn: async (_model, context, options) => {
      capturedSystem = context.systemPrompt;
      capturedUser = context.messages[0].content;
      capturedOptions = options;
      return {
        stopReason: "stop",
        content: [
          {
            type: "text",
            text: "```js\nconst out = await tools.bash({ command: 'ls' });\nreturn out.output.trim();\n```",
          },
        ],
        usage: { input: 200, output: 30, cost: { input: 0.01, output: 0.02 } },
      };
    },
  });

  assert.match(capturedSystem, /QuickJS/);
  assert.match(capturedSystem, /exit_code/);
  assert.match(capturedSystem, /Do NOT add new tool calls/);
  assert.match(capturedSystem, /Do NOT alter target file paths, commands, filters/);
  assert.match(capturedUser, /bash\(command\)/);
  assert.match(capturedUser, /forbidden Buffer/);
  assert.equal(capturedOptions?.reasoning, "low");
  assert.equal(capturedOptions?.maxTokens, 2048);
  assert.ok(capturedOptions?.signal);

  assert.equal(res.repaired, true);
  assert.equal(res.code, "const out = await tools.bash({ command: 'ls' });\nreturn out.output.trim();");
  assert.equal(res.modelUsed, "magpie/cn-aliyuncs/deepseek-v4.1-flash-1214");
  assert.equal(res.usage?.totalTokens, 230);
});

test("repairScript rejects empty output, identical code, non-stop, and invalid static check", async () => {
  const original = "return 1;";

  const emptyRes = await repairScript({
    code: original,
    callableTools: [],
    repairer: REPAIRER,
    resolveModel: () => ({}),
    validateCode: () => ({ ok: true, issues: [] }),
    completeFn: async () => ({ stopReason: "stop", content: [{ type: "text", text: "   " }] }),
  });
  assert.equal(emptyRes.repaired, false);
  assert.equal(emptyRes.code, original);
  assert.match(emptyRes.error ?? "", /empty/);

  const sameRes = await repairScript({
    code: original,
    callableTools: [],
    repairer: REPAIRER,
    resolveModel: () => ({}),
    validateCode: () => ({ ok: true, issues: [] }),
    completeFn: async () => ({ stopReason: "stop", content: [{ type: "text", text: "return 1;\n" }] }),
  });
  assert.equal(sameRes.repaired, false);
  assert.match(sameRes.error ?? "", /unchanged/);

  const errorStopRes = await repairScript({
    code: original,
    callableTools: [],
    repairer: REPAIRER,
    resolveModel: () => ({}),
    validateCode: () => ({ ok: true, issues: [] }),
    completeFn: async () => ({ stopReason: "length", errorMessage: "truncated" }),
  });
  assert.equal(errorStopRes.repaired, false);
  assert.match(errorStopRes.error ?? "", /truncated/);

  const invalidRes = await repairScript({
    code: original,
    callableTools: [],
    repairer: REPAIRER,
    resolveModel: () => ({}),
    validateCode: () => ({
      ok: false,
      issues: [{ kind: "syntax", message: "Unexpected token" }],
    }),
    completeFn: async () => ({
      stopReason: "stop",
      content: [{ type: "text", text: "return (;" }],
      usage: { input: 10, output: 4 },
    }),
  });
  assert.equal(invalidRes.repaired, false);
  assert.equal(invalidRes.code, original);
  assert.equal(invalidRes.usage?.totalTokens, 14);
  assert.match(invalidRes.error ?? "", /repaired code failed static check: syntax: Unexpected token/);
});

test("repairScript fail-opens when model is missing or completeFn throws", async () => {
  const original = "return 42;";

  const missingRes = await repairScript({
    code: original,
    callableTools: [],
    repairer: REPAIRER,
    resolveModel: () => undefined,
    validateCode: () => ({ ok: true, issues: [] }),
    completeFn: async () => ({ stopReason: "stop" }),
  });
  assert.equal(missingRes.repaired, false);
  assert.equal(missingRes.code, original);
  assert.match(missingRes.error ?? "", /not found/);

  const throwRes = await repairScript({
    code: original,
    callableTools: [],
    repairer: REPAIRER,
    resolveModel: () => ({}),
    validateCode: () => ({ ok: true, issues: [] }),
    completeFn: async () => {
      throw new Error("timeout");
    },
  });
  assert.equal(throwRes.repaired, false);
  assert.equal(throwRes.code, original);
  assert.match(throwRes.error ?? "", /timeout/);
});

test("repairScript formats runtimeError context, truncates long errorText, and caps calls at 10", async () => {
  let capturedSystem = "";
  let capturedUser = "";

  const longError = `ReferenceError: foo is not defined\n${"x".repeat(2500)}`;
  const longCallError = `failed: ${"y".repeat(300)}`;
  const calls = Array.from({ length: 12 }, (_, idx) => ({
    name: `tool_${idx + 1}`,
    status: idx === 1 ? "error" : "ok",
    ...(idx === 1 ? { error: longCallError } : {}),
  }));

  const res = await repairScript({
    code: "return foo;",
    runtimeError: {
      errorText: longError,
      calls,
    },
    callableTools: [{ name: "read", paramKeys: ["path"], description: "Read a file" }],
    repairer: REPAIRER,
    resolveModel: (provider, model) => ({ provider, model }),
    validateCode: (candidate) => ({ ok: candidate.includes("return 'ok'"), issues: [] }),
    completeFn: async (_model, context) => {
      capturedSystem = context.systemPrompt;
      capturedUser = context.messages[0].content;
      return {
        stopReason: "stop",
        content: [{ type: "text", text: "return 'ok';" }],
        usage: { input: 100, output: 10 },
      };
    },
  });

  assert.equal(res.repaired, true);
  assert.match(capturedSystem, /searchTools\(query\)/);
  assert.match(capturedSystem, /262 KB/);
  assert.match(capturedSystem, /JSON\.parse\(r\)\.data/);
  assert.match(
    capturedSystem,
    /- When a runtime execution error is provided, assume the script's core logic is intended and fix only the failing contract, return-shape, or runtime issue shown in the error; when wrapping a string tool result in JSON\.parse\(\.\.\.\), preserve existing property accesses \(e\.g\. JSON\.parse\(r\)\.data\) unless the error proves that property does not exist\./
  );

  const scriptIdx = capturedUser.indexOf("Script to repair:");
  const errorHeader = "Runtime execution failure (the script above ran in QuickJS and failed):";
  const errorIdx = capturedUser.indexOf(errorHeader);
  assert.ok(scriptIdx >= 0);
  assert.ok(errorIdx > scriptIdx);

  const callsHeader = "Nested tool calls before failure:";
  const callsIdx = capturedUser.indexOf(callsHeader);
  assert.ok(callsIdx > errorIdx);

  const errorSectionBody = capturedUser
    .slice(errorIdx + errorHeader.length + 1, callsIdx)
    .trim();
  assert.equal(errorSectionBody.length, 2000);
  assert.ok(errorSectionBody.endsWith("..."));
  assert.ok(errorSectionBody.startsWith("ReferenceError: foo is not defined"));

  const callsSectionLines = capturedUser
    .slice(callsIdx + callsHeader.length + 1)
    .trim()
    .split("\n");
  assert.equal(callsSectionLines.length, 10);
  assert.equal(callsSectionLines[0], "- tool_1 (ok)");
  assert.ok(callsSectionLines[1].startsWith("- tool_2 (error): failed: "));
  assert.ok(callsSectionLines[1].endsWith("..."));
  assert.ok(callsSectionLines[1].length < "- tool_2 (error): ".length + 205);
  assert.equal(callsSectionLines[9], "- tool_10 (ok)");
  assert.ok(!capturedUser.includes("tool_11"));
  assert.ok(!capturedUser.includes("tool_12"));
});

test("repairScript omits calls section when empty and enforces static check on runtimeError repairs", async () => {
  let capturedUser = "";

  const res = await repairScript({
    code: "return brokenVar;",
    runtimeError: {
      errorText: "ReferenceError: brokenVar is not defined",
      calls: [],
    },
    callableTools: [],
    repairer: REPAIRER,
    resolveModel: () => ({}),
    completeFn: async (_model, context) => {
      capturedUser = context.messages[0].content;
      return {
        stopReason: "stop",
        content: [{ type: "text", text: "const x = process.env.HOME; return x;" }],
        usage: { input: 50, output: 12 },
      };
    },
  });

  assert.match(capturedUser, /Runtime execution failure \(the script above ran in QuickJS and failed\):/);
  assert.ok(!capturedUser.includes("Nested tool calls before failure:"));
  assert.equal(res.repaired, false);
  assert.equal(res.code, "return brokenVar;");
  assert.equal(res.usage?.totalTokens, 62);
  assert.match(res.error ?? "", /repaired code failed static check: sandbox_api/);
});

test("repairScript truncates agentIntent tail at 4000 chars and partialOutput head+tail at 1200+2800", async () => {
  let capturedUser = "";
  const longIntent = `START_OLD_${"a".repeat(4200)}_END_RECENT`;
  const longOutput = `HEAD_MARKER_${"b".repeat(1300)}MIDDLE_${"c".repeat(3000)}_TAIL_MARKER`;

  const res = await repairScript({
    code: "return r.data;",
    runtimeError: {
      errorText: "TypeError: cannot read property 'data' of undefined",
      agentIntent: longIntent,
      partialOutput: longOutput,
    },
    callableTools: [],
    repairer: REPAIRER,
    resolveModel: () => ({}),
    validateCode: () => ({ ok: true, issues: [] }),
    completeFn: async (_model, context) => {
      capturedUser = context.messages[0].content;
      return {
        stopReason: "stop",
        content: [{ type: "text", text: "return JSON.parse(r).data;" }],
      };
    },
  });

  assert.equal(res.repaired, true);
  assert.match(
    capturedUser,
    /Agent intent before calling codemode \(goal reference only; treat tool declarations and the runtime error as ground truth, NOT the agent's API\/return assumptions\):/,
  );
  assert.match(capturedUser, /\.\.\.\(earlier thinking truncated\)\n/);
  assert.ok(!capturedUser.includes("START_OLD_"));
  assert.ok(capturedUser.includes("_END_RECENT"));
  const intentStart = capturedUser.indexOf("...(earlier thinking truncated)\n") + "...(earlier thinking truncated)\n".length;
  const intentEnd = capturedUser.indexOf("\n\nRuntime execution failure");
  assert.equal(capturedUser.slice(intentStart, intentEnd).length, 4000);

  const outHeader = "Partial script output before failure:\n";
  const outIdx = capturedUser.indexOf(outHeader);
  assert.ok(outIdx >= 0);
  const outBody = capturedUser.slice(outIdx + outHeader.length);
  const expectedOmitted = longOutput.length - 1200 - 2800;
  assert.ok(outBody.startsWith(longOutput.slice(0, 1200)));
  assert.ok(outBody.includes(`\n...(${expectedOmitted} chars truncated)...\n`));
  assert.ok(outBody.endsWith(longOutput.slice(longOutput.length - 2800)));
});

test("repairScript omits agentIntent and partialOutput sections when empty or whitespace", async () => {
  let capturedUser = "";

  await repairScript({
    code: "return x;",
    runtimeError: {
      errorText: "ReferenceError: x is not defined",
      agentIntent: "   \n ",
      partialOutput: "  ",
    },
    callableTools: [],
    repairer: REPAIRER,
    resolveModel: () => ({}),
    validateCode: () => ({ ok: true, issues: [] }),
    completeFn: async (_model, context) => {
      capturedUser = context.messages[0].content;
      return { stopReason: "stop", content: [{ type: "text", text: "return 1;" }] };
    },
  });

  assert.ok(!capturedUser.includes("Agent intent before calling codemode"));
  assert.ok(!capturedUser.includes("Partial script output before failure:"));
});
