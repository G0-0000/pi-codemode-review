import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_READ_ONLY_TOOLS } from "./config.ts";
import {
  evaluateRetryGuard,
  extractPartialOutput,
  extractResultErrorText,
} from "./retry-guard.ts";
import type { CallableToolSummary, RetryPolicyConfig } from "./types.ts";

function makePolicy(overrides: Partial<RetryPolicyConfig> = {}): RetryPolicyConfig {
  return {
    enabled: true,
    allowReadOnlyRetry: true,
    maxTotalLlmRepairs: 2,
    readOnlyTools: [...DEFAULT_READ_ONLY_TOOLS],
    ...overrides,
  };
}

function textContent(text: string): Array<{ type: string; text: string }> {
  return [{ type: "text", text }];
}

function baseParams(
  overrides: Partial<Parameters<typeof evaluateRetryGuard>[0]> = {},
): Parameters<typeof evaluateRetryGuard>[0] {
  return {
    isError: true,
    content: textContent("Script error:\nTypeError: x is not a function"),
    details: { calls: [] },
    callableTools: [],
    retryPolicy: makePolicy(),
    llmRepairsUsed: 0,
    hasAvailableRepairer: true,
    ...overrides,
  };
}

test("extractResultErrorText joins text blocks and strips prefix before Script error", () => {
  const content = [
    { type: "image", data: "ignored" },
    { type: "text", text: "stdout line" },
    { type: "text", text: "Script error:\nReferenceError: foo is not defined" },
  ];
  assert.equal(extractResultErrorText(content), "ReferenceError: foo is not defined");

  const plain = [{ type: "text", text: "alpha" }, { type: "text", text: "beta" }];
  assert.equal(extractResultErrorText(plain), "alpha\nbeta");

  assert.equal(extractResultErrorText(null), "");
});

test("blocks when retry_disabled", () => {
  const decision = evaluateRetryGuard(
    baseParams({ retryPolicy: makePolicy({ enabled: false }) }),
  );
  assert.deepEqual(decision, { allowed: false, reason: "retry_disabled" });
});

test("blocks when not_error", () => {
  const decision = evaluateRetryGuard(baseParams({ isError: false }));
  assert.deepEqual(decision, { allowed: false, reason: "not_error" });
});

test("blocks when signal_aborted", () => {
  const controller = new AbortController();
  controller.abort();
  const decision = evaluateRetryGuard(baseParams({ signal: controller.signal }));
  assert.deepEqual(decision, { allowed: false, reason: "signal_aborted" });
});

test("blocks when budget_exhausted or no repairer is available", () => {
  assert.deepEqual(
    evaluateRetryGuard(baseParams({ llmRepairsUsed: 2 })),
    { allowed: false, reason: "budget_exhausted" },
  );
  assert.deepEqual(
    evaluateRetryGuard(baseParams({ hasAvailableRepairer: false })),
    { allowed: false, reason: "budget_exhausted" },
  );
});

test("blocks non-retryable runtime errors in error text", () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["Script aborted: user cancelled", "script_aborted"],
    ["No codemode worker became free in time", "worker_exhausted"],
    ["Script timed out: exceeded 30000ms", "script_timeout"],
    ["InternalError: out of memory", "out_of_memory"],
    ["Script sandbox failed: worker crashed", "sandbox_failed"],
  ];

  for (const [message, expectedReason] of cases) {
    const decision = evaluateRetryGuard(
      baseParams({
        content: [
          { type: "text", text: "Script failed\nOutput:\npartial stdout" },
          { type: "text", text: `Script error:\n${message}` },
        ],
      }),
    );
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason, expectedReason);
    assert.equal(decision.errorText, message);
  }
});

test("does not block when stdout mentions Script timed out before a retryable error", () => {
  const decision = evaluateRetryGuard(
    baseParams({
      content: [
        { type: "text", text: "Script failed\nOutput:\nold log: Script timed out: 5000ms" },
        { type: "text", text: "Script error:\nTypeError: x is not a function" },
      ],
    }),
  );
  assert.equal(decision.allowed, true);
  assert.equal(decision.reason, "zero_calls");
});

test("blocks business_error before code error matching and anchors error classes to first line", () => {
  const mixedBusiness = evaluateRetryGuard(
    baseParams({
      content: textContent("Script error:\nError: TypeError while reading ENOENT file"),
      details: { calls: [{ name: "read", status: "error" }] },
    }),
  );
  assert.equal(mixedBusiness.allowed, false);
  assert.equal(mixedBusiness.reason, "business_error");

  const buriedTypeError = evaluateRetryGuard(
    baseParams({
      content: textContent("Script error:\nupstream returned empty body\n\nTool calls made before the failure:\n- read: TypeError note"),
      details: { calls: [{ name: "read", status: "error" }] },
    }),
  );
  assert.equal(buriedTypeError.allowed, false);
  assert.equal(buriedTypeError.reason, "tool_call_error");
});

test("blocks when missing_calls_metadata", () => {
  for (const details of [undefined, null, [], {}, { calls: "bad" }]) {
    const decision = evaluateRetryGuard(baseParams({ details }));
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason, "missing_calls_metadata");
  }
});

test("allows zero_calls", () => {
  const decision = evaluateRetryGuard(baseParams({ details: { calls: [] } }));
  assert.deepEqual(decision, {
    allowed: true,
    reason: "zero_calls",
    sideEffectMode: "zero_calls",
    errorText: "TypeError: x is not a function",
    calls: [],
  });
});

test("blocks calls_already_made when allowReadOnlyRetry is false", () => {
  const decision = evaluateRetryGuard(
    baseParams({
      details: { calls: [{ name: "read", status: "ok" }] },
      retryPolicy: makePolicy({ allowReadOnlyRetry: false }),
    }),
  );
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, "calls_already_made");
});

test("blocks non-readonly calls including bash, write, unknown, and models.classify", () => {
  const callableTools: CallableToolSummary[] = [
    { name: "models.classify", readOnlyHint: true },
  ];

  for (const call of [
    { name: "bash", status: "ok" },
    { name: "write", status: "ok" },
    { name: "models.classify", status: "ok" },
    { status: "ok" },
  ]) {
    const expectedName = typeof call.name === "string" ? call.name : "unknown";
    const decision = evaluateRetryGuard(
      baseParams({
        details: { calls: [call] },
        callableTools,
      }),
    );
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason, `non_readonly_call:${expectedName}`);
  }
});

test("allows models.* only when explicitly listed in readOnlyTools", () => {
  const decision = evaluateRetryGuard(
    baseParams({
      details: { calls: [{ name: "models.classify", status: "ok" }] },
      retryPolicy: makePolicy({ readOnlyTools: ["models.classify"] }),
    }),
  );
  assert.equal(decision.allowed, true);
  assert.equal(decision.reason, "readonly_code_error");
  assert.equal(decision.sideEffectMode, "readonly_calls");
});

test("allows tool with readOnlyHint true on readonly_code_error", () => {
  const decision = evaluateRetryGuard(
    baseParams({
      content: textContent("Script error:\nValidation failed: must have required property 'path'"),
      details: { calls: [{ name: "custom_inspect", status: "error" }] },
      callableTools: [{ name: "custom_inspect", readOnlyHint: true }],
    }),
  );
  assert.equal(decision.allowed, true);
  assert.equal(decision.reason, "readonly_code_error");
  assert.equal(decision.sideEffectMode, "readonly_calls");
});

test("blocks business_error on readonly calls when not a code/contract error", () => {
  const decision = evaluateRetryGuard(
    baseParams({
      content: textContent("Script error:\nENOENT: no such file or directory"),
      details: { calls: [{ name: "read", status: "error" }] },
    }),
  );
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, "business_error");
});

test("blocks tool_call_error on readonly calls with error status and unclassified message", () => {
  const decision = evaluateRetryGuard(
    baseParams({
      content: textContent("Script error:\nupstream returned empty body"),
      details: { calls: [{ name: "grep", status: "error" }] },
    }),
  );
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, "tool_call_error");
});

test("allows readonly_script_error when all readonly calls succeeded and error is not business", () => {
  const decision = evaluateRetryGuard(
    baseParams({
      content: textContent("Script error:\nCustom assertion failed on parsed summary"),
      details: { calls: [{ name: "read", status: "ok" }, { name: "grep", status: "ok" }] },
    }),
  );
  assert.equal(decision.allowed, true);
  assert.equal(decision.reason, "readonly_script_error");
  assert.equal(decision.sideEffectMode, "readonly_calls");
});

test("allows single bash call rejected by pre-exec schema validation even when allowReadOnlyRetry is false", () => {
  const decision = evaluateRetryGuard(
    baseParams({
      content: textContent('Script error:\nError: Validation failed for tool "bash":\n  - description: missing'),
      details: {
        calls: [
          {
            name: "bash",
            status: "error",
            error: 'Validation failed for tool "bash":\n  - description: missing',
          },
        ],
      },
      retryPolicy: makePolicy({ allowReadOnlyRetry: false }),
    }),
  );
  assert.equal(decision.allowed, true);
  assert.equal(decision.reason, "validation_rejected");
  assert.equal(decision.sideEffectMode, "zero_calls");
});

test("allows read ok followed by bash pre-exec validation rejection", () => {
  const decision = evaluateRetryGuard(
    baseParams({
      content: textContent('Script error:\nError: Validation failed for tool "bash":\n  - description: missing'),
      details: {
        calls: [
          { name: "read", status: "ok" },
          {
            name: "bash",
            status: "error",
            error: 'Validation failed for tool "bash":\n  - description: missing',
          },
        ],
      },
    }),
  );
  assert.equal(decision.allowed, true);
  assert.equal(decision.reason, "readonly_code_error");
  assert.equal(decision.sideEffectMode, "readonly_calls");
});

test("blocks bash ok followed by bash validation rejection", () => {
  const decision = evaluateRetryGuard(
    baseParams({
      content: textContent('Script error:\nError: Validation failed for tool "bash":\n  - description: missing'),
      details: {
        calls: [
          { name: "bash", status: "ok" },
          {
            name: "bash",
            status: "error",
            error: 'Validation failed for tool "bash":\n  - description: missing',
          },
        ],
      },
    }),
  );
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, "non_readonly_call:bash");
});

test("blocks bash validation error when tool name in message does not match call name", () => {
  const decision = evaluateRetryGuard(
    baseParams({
      content: textContent('Script error:\nError: Validation failed for tool "other":\n  - description: missing'),
      details: {
        calls: [
          {
            name: "bash",
            status: "error",
            error: 'Validation failed for tool "other":\n  - description: missing',
          },
        ],
      },
    }),
  );
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, "non_readonly_call:bash");
});

test("allows grep missing required param and invalid regex errors as readonly_code_error", () => {
  for (const errText of [
    "Script error:\nError: grep: missing required param 'pattern'",
    "Script error:\nError: invalid regex: regex parse error: unclosed group",
  ]) {
    const decision = evaluateRetryGuard(
      baseParams({
        content: textContent(errText),
        details: { calls: [{ name: "grep", status: "error", error: errText }] },
      }),
    );
    assert.equal(decision.allowed, true);
    assert.equal(decision.reason, "readonly_code_error");
    assert.equal(decision.sideEffectMode, "readonly_calls");
  }
});

test("extractPartialOutput extracts output before Script error across single and multi-block results", () => {
  assert.equal(
    extractPartialOutput(
      textContent("Script failed\nWall time 0.3 seconds\nOutput:\nhello\n<console_output>dbg</console_output>\nScript error:\nTypeError: boom"),
    ),
    "hello\n<console_output>dbg</console_output>",
  );
  assert.equal(
    extractPartialOutput([
      { type: "text", text: "Script failed\nWall time 0.2 seconds\nOutput:\n" },
      { type: "text", text: "<console_output>step 1 ok</console_output>" },
      { type: "text", text: "Script error:\nTypeError: boom" },
    ]),
    "<console_output>step 1 ok</console_output>",
  );
  assert.equal(
    extractPartialOutput(
      textContent("Script failed\nWall time 0.1 seconds\nOutput:\n\nScript error:\nTypeError: boom"),
    ),
    undefined,
  );
  assert.equal(
    extractPartialOutput(textContent("Script completed\nOutput:\nall good")),
    undefined,
  );
});

test("blocks ctx_memory by default without replay capability", () => {
  const decision = evaluateRetryGuard(
    baseParams({
      details: { calls: [{ name: "ctx_memory", status: "ok" }] },
    }),
  );
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, "non_readonly_call:ctx_memory");
});

test("allows succeeded non-readonly and brand-new tools when replayCapability is available", () => {
  const replayOk = { available: true, canReplaySucceededCalls: true };

  for (const name of ["ctx_memory", "write", "brand_new_future_tool"]) {
    const codeErr = evaluateRetryGuard(
      baseParams({
        details: { calls: [{ name, status: "ok" }] },
        replayCapability: replayOk,
      }),
    );
    assert.deepEqual(codeErr, {
      allowed: true,
      reason: "replay_code_error",
      sideEffectMode: "replayed_calls",
      errorText: "TypeError: x is not a function",
      calls: [{ name, status: "ok" }],
    });

    const scriptErr = evaluateRetryGuard(
      baseParams({
        content: textContent("Script error:\nCustom assertion failed"),
        details: { calls: [{ name, status: "ok" }] },
        replayCapability: replayOk,
      }),
    );
    assert.equal(scriptErr.allowed, true);
    assert.equal(scriptErr.reason, "replay_script_error");
    assert.equal(scriptErr.sideEffectMode, "replayed_calls");
  }

  // Succeeded write + pre-exec validation-rejected bash is also allowed with replay.
  const mixed = evaluateRetryGuard(
    baseParams({
      content: textContent('Script error:\nError: Validation failed for tool "bash":\n  - description: missing'),
      details: {
        calls: [
          { name: "write", status: "ok" },
          {
            name: "bash",
            status: "error",
            error: 'Validation failed for tool "bash":\n  - description: missing',
          },
        ],
      },
      replayCapability: replayOk,
    }),
  );
  assert.equal(mixed.allowed, true);
  assert.equal(mixed.reason, "replay_code_error");
  assert.equal(mixed.sideEffectMode, "replayed_calls");
});

test("still blocks failed non-readonly calls and models.* even when replayCapability is available", () => {
  const replayOk = { available: true, canReplaySucceededCalls: true };

  const failedBash = evaluateRetryGuard(
    baseParams({
      details: { calls: [{ name: "bash", status: "error", error: "partial failure" }] },
      replayCapability: replayOk,
    }),
  );
  assert.equal(failedBash.allowed, false);
  assert.equal(failedBash.reason, "non_readonly_call:bash");

  const modelsCall = evaluateRetryGuard(
    baseParams({
      details: { calls: [{ name: "models.classify", status: "ok" }] },
      replayCapability: replayOk,
    }),
  );
  assert.equal(modelsCall.allowed, false);
  assert.equal(modelsCall.reason, "non_readonly_call:models.classify");
});
