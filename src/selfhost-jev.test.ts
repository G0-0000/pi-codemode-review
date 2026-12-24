import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createSelfhostClassifyFn,
  isSelfhostAvailable,
  translateFromSelfhostResult,
  translateToSelfhostQuestions,
} from "./selfhost-jev.ts";

test("isSelfhostAvailable checks both files exist", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cmr-sh-"));
  try {
    const client = join(dir, "client.ts");
    const upstreams = join(dir, "upstreams.json");
    assert.equal(isSelfhostAvailable({ clientPath: client, upstreamsPath: upstreams }), false);
    writeFileSync(client, "export const x = 1;\n", "utf8");
    assert.equal(isSelfhostAvailable({ clientPath: client, upstreamsPath: upstreams }), false);
    writeFileSync(upstreams, "{}\n", "utf8");
    assert.equal(isSelfhostAvailable({ clientPath: client, upstreamsPath: upstreams }), true);
    assert.equal(isSelfhostAvailable({}), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("translateToSelfhostQuestions preserves choice criteria and maps bool to noul", () => {
  const translated = translateToSelfhostQuestions({
    defect_route: {
      type: "choice",
      instructions: "Pick route",
      criteria: {
        clean: "ok",
        llm_repairable: "needs repair",
      },
    },
    flag: {
      type: "bool",
      instructions: "Is bad?",
      criteria: { true: "yes", false: "no" },
    },
  });

  assert.deepEqual(translated, {
    defect_route: {
      type: "choice",
      instructions: "Pick route",
      criteria: {
        clean: "ok",
        llm_repairable: "needs repair",
      },
    },
    flag: {
      type: "noul",
      instructions: "Is bad?",
      criteria: { true: "yes", false: "no" },
    },
  });
});

test("translateFromSelfhostResult handles nested and flat choice shapes plus usage", () => {
  const nested = translateFromSelfhostResult(
    {
      model: "jev-1.16.0",
      answers: {
        defect_route: {
          choice: {
            value: "llm_repairable",
            confidence: 0.87,
            probabilities: { clean: 0.05, llm_repairable: 0.87 },
          },
        },
      },
      usage: { input_tokens: 120, output_tokens: 5 },
    },
    { upstream: "typesafe" },
  );

  assert.deepEqual(nested, {
    stopReason: "stop",
    model: "selfhost:typesafe/jev-1.16.0",
    answers: {
      defect_route: {
        type: "choice",
        choice: "llm_repairable",
        confidence: 0.87,
        probabilities: { clean: 0.05, llm_repairable: 0.87 },
      },
    },
    usage: { input: 120, output: 5, totalTokens: 125 },
  });

  const flat = translateFromSelfhostResult({
    model: "jev-1.16.0",
    answers: {
      defect_route: {
        type: "choice",
        choice: "clean",
        confidence: 0.91,
        probabilities: { clean: 0.91 },
      },
    },
  });
  assert.equal(flat.stopReason, "stop");
  assert.equal(flat.model, "selfhost:jev-1.16.0");
  assert.deepEqual(flat.answers?.defect_route, {
    type: "choice",
    choice: "clean",
    confidence: 0.91,
    probabilities: { clean: 0.91 },
  });

  const missing = translateFromSelfhostResult({});
  assert.equal(missing.stopReason, "error");
  assert.match(missing.errorMessage ?? "", /missing answers/);
});

test("createSelfhostClassifyFn fails open on missing client or unavailable upstreams", async () => {
  const fn = createSelfhostClassifyFn({
    clientPath: "/nonexistent/pi-subagent-jev/jev/client.ts",
    upstreamsPath: "/nonexistent/upstreams.json",
  });

  const res = await fn(null, { state: { code: "return 1;" }, questions: {} });
  assert.equal(res.stopReason, "error");
  assert.ok(res.errorMessage && res.errorMessage.length > 0);
});

test("createSelfhostClassifyFn translates through mocked client and failover modules", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cmr-sh-mock-"));
  try {
    const clientPath = join(dir, "client.ts");
    const failoverPath = join(dir, "failover.ts");
    const upstreamsPath = join(dir, "upstreams.json");
    writeFileSync(upstreamsPath, "{}", "utf8");
    writeFileSync(
      failoverPath,
      `export function loadFailoverConfig() { return { timeoutMs: 3000, cooldownMs: 1000, upstreams: [{ name: "mock-up" }] }; }\n`,
      "utf8",
    );
    writeFileSync(
      clientPath,
      `const META = Symbol("meta");
export function getAskMeta(res) { return res[META]; }
export async function ask(params) {
  const q = params.questions.defect_route;
  if (!q || !q.criteria || q.options) throw new Error("expected choice criteria preserved");
  const out = {
    model: "jev-mock",
    answers: {
      defect_route: {
        choice: {
          value: "program_fixable",
          confidence: 0.88,
          probabilities: { clean: 0.04, program_fixable: 0.88 },
        },
      },
    },
    usage: { input_tokens: 40, output_tokens: 2 },
  };
  out[META] = { upstream: "mock-up" };
  return out;
}\n`,
      "utf8",
    );

    const fn = createSelfhostClassifyFn({ clientPath, upstreamsPath });
    const res = await fn(null, {
      state: { code: "return 1;" },
      questions: {
        defect_route: {
          type: "choice",
          instructions: "Classify",
          criteria: { clean: "ok", program_fixable: "patch" },
        },
      },
    });
    assert.equal(res.stopReason, "stop");
    assert.equal(res.model, "selfhost:mock-up/jev-mock");
    assert.deepEqual(res.usage, { input: 40, output: 2, totalTokens: 42 });
    assert.deepEqual(res.answers?.defect_route, {
      type: "choice",
      choice: "program_fixable",
      confidence: 0.88,
      probabilities: { clean: 0.04, program_fixable: 0.88 },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createSelfhostClassifyFn returns error immediately on abort and swallows late rejection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cmr-sh-abort-"));
  try {
    const clientPath = join(dir, "client.ts");
    const failoverPath = join(dir, "failover.ts");
    const upstreamsPath = join(dir, "upstreams.json");
    writeFileSync(upstreamsPath, "{}", "utf8");
    writeFileSync(
      failoverPath,
      `export function loadFailoverConfig() { return { timeoutMs: 3000, cooldownMs: 1000, upstreams: [{ name: "mock-up" }] }; }\n`,
      "utf8",
    );
    writeFileSync(
      clientPath,
      `export async function ask() {
  await new Promise((r) => setTimeout(r, 80));
  throw new Error("late rejection after abort");
}\n`,
      "utf8",
    );

    const controller = new AbortController();
    const fn = createSelfhostClassifyFn({ clientPath, upstreamsPath });
    const promise = fn(null, { state: { code: "return 1;" }, questions: {} }, { signal: controller.signal });
    setTimeout(() => controller.abort(new Error("aborted by test")), 15);
    const res = await promise;
    assert.equal(res.stopReason, "error");
    assert.match(res.errorMessage ?? "", /aborted by test/);
    // Allow the late rejection timer to settle to verify no unhandledRejection occurs.
    await new Promise((r) => setTimeout(r, 100));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
