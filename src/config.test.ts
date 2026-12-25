import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DEFAULT_AUDIT_LOG,
  DEFAULT_CONFIG,
  DEFAULT_CONFIG_PATH,
  DEFAULT_READ_ONLY_TOOLS,
  DEFAULT_SELFHOST_CLIENT_PATH,
  DEFAULT_SELFHOST_UPSTREAMS_PATH,
  loadConfig,
  resolveConfigPath,
} from "./config.ts";

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "pi-cmr-cfg-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("default config matches expected Step 1 contract", () => {
  assert.equal(DEFAULT_CONFIG.enabled, true);
  assert.equal(DEFAULT_CONFIG.staticCheck, true);
  assert.equal(DEFAULT_CONFIG.skipJudgeOnStaticError, true);
  assert.equal(DEFAULT_CONFIG.contextMode, "referenced");
  assert.deepEqual(DEFAULT_CONFIG.judge, {
    enabled: true,
    transport: "auto",
    chain: [{ provider: "typesafe", model: "jev-latest" }],
    selfhostClientPath: DEFAULT_SELFHOST_CLIENT_PATH,
    selfhostUpstreamsPath: DEFAULT_SELFHOST_UPSTREAMS_PATH,
    threshold: 0.65,
    timeoutMs: 8000,
    maxCodeChars: 24000,
  });
  assert.equal(DEFAULT_CONFIG.repairers.length, 2);
  assert.equal(DEFAULT_CONFIG.repairers[0].provider, "magpie");
  assert.equal(DEFAULT_CONFIG.repairers[0].model, "cn-aliyuncs/deepseek-v4.1-flash-1214");
  assert.equal(DEFAULT_CONFIG.repairers[0].reasoning, "low");
  assert.equal(DEFAULT_CONFIG.repairers[1].model, "kimi-coding/k3.2-flash");
  assert.deepEqual(DEFAULT_CONFIG.retryPolicy, {
    enabled: true,
    allowReadOnlyRetry: true,
    maxTotalLlmRepairs: 2,
    readOnlyTools: [...DEFAULT_READ_ONLY_TOOLS],
  });
  assert.equal(DEFAULT_CONFIG.auditLog, DEFAULT_AUDIT_LOG);
  assert.equal(DEFAULT_READ_ONLY_TOOLS.includes("ctx_memory"), false);
});

test("resolveConfigPath respects env precedence", () => {
  const prevConfig = process.env.PI_CODEMODE_REVIEW_CONFIG;
  const prevDir = process.env.PI_CODEMODE_REVIEW_DIR;
  try {
    delete process.env.PI_CODEMODE_REVIEW_CONFIG;
    delete process.env.PI_CODEMODE_REVIEW_DIR;
    assert.equal(resolveConfigPath(), DEFAULT_CONFIG_PATH);

    process.env.PI_CODEMODE_REVIEW_DIR = "~/custom-cmr";
    assert.equal(resolveConfigPath(), join(homedir(), "custom-cmr", "config.json"));

    process.env.PI_CODEMODE_REVIEW_CONFIG = "~/explicit-cmr.json";
    assert.equal(resolveConfigPath(), join(homedir(), "explicit-cmr.json"));
  } finally {
    if (prevConfig === undefined) delete process.env.PI_CODEMODE_REVIEW_CONFIG;
    else process.env.PI_CODEMODE_REVIEW_CONFIG = prevConfig;
    if (prevDir === undefined) delete process.env.PI_CODEMODE_REVIEW_DIR;
    else process.env.PI_CODEMODE_REVIEW_DIR = prevDir;
  }
});

test("loadConfig fails open on missing or corrupt JSON", () => {
  withTempDir((dir) => {
    const missing = join(dir, "missing.json");
    const cfgMissing = loadConfig(missing);
    assert.equal(cfgMissing.enabled, true);
    assert.equal(cfgMissing.configPath, missing);
    assert.equal(cfgMissing.judge.threshold, 0.65);

    const corrupt = join(dir, "corrupt.json");
    writeFileSync(corrupt, "{not valid json", "utf8");
    const cfgCorrupt = loadConfig(corrupt);
    assert.equal(cfgCorrupt.enabled, true);
    assert.equal(cfgCorrupt.configPath, corrupt);
    assert.deepEqual(cfgCorrupt.judge.chain, DEFAULT_CONFIG.judge.chain);
  });
});

test("loadConfig expands ~/, validates fields defensively, and caches by mtime", () => {
  withTempDir((dir) => {
    const cfgPath = join(dir, "config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        enabled: false,
        staticCheck: "yes",
        contextMode: "full",
        judge: {
          enabled: true,
          transport: "selfhost",
          chain: [{ provider: "bad" }, { provider: "typesafe", model: "jev-alt" }],
          selfhostClientPath: "~/custom-jev/client.ts",
          selfhostUpstreamsPath: "~/custom-jev/upstreams.json",
          threshold: 1.5,
          timeoutMs: -10,
          maxCodeChars: 12000,
        },
        repairers: [
          {
            provider: "magpie",
            model: "test/model",
            reasoning: "invalid",
            timeoutMs: 15000,
            maxTokens: 4096,
          },
        ],
        auditLog: "~/logs/cmr-audit.jsonl",
      }),
      "utf8",
    );

    const loaded = loadConfig(cfgPath);
    assert.equal(loaded.enabled, false);
    assert.equal(loaded.staticCheck, true); // fallback on invalid type
    assert.equal(loaded.contextMode, "full");
    assert.equal(loaded.judge.transport, "selfhost");
    assert.deepEqual(loaded.judge.chain, [{ provider: "typesafe", model: "jev-alt" }]);
    assert.equal(loaded.judge.selfhostClientPath, join(homedir(), "custom-jev", "client.ts"));
    assert.equal(loaded.judge.selfhostUpstreamsPath, join(homedir(), "custom-jev", "upstreams.json"));
    assert.equal(loaded.judge.threshold, 0.65); // out-of-range fallback
    assert.equal(loaded.judge.timeoutMs, 8000); // negative fallback
    assert.equal(loaded.judge.maxCodeChars, 12000);
    assert.equal(loaded.repairers.length, 1);
    assert.equal(loaded.repairers[0].reasoning, undefined);
    assert.equal(loaded.auditLog, join(homedir(), "logs", "cmr-audit.jsonl"));

    // Mutating returned object must not pollute cache.
    loaded.judge.chain[0].model = "mutated";
    loaded.retryPolicy.readOnlyTools.push("mutated");
    const loadedAgain = loadConfig(cfgPath);
    assert.equal(loadedAgain.judge.chain[0].model, "jev-alt");
    assert.deepEqual(loadedAgain.retryPolicy.readOnlyTools, [...DEFAULT_READ_ONLY_TOOLS]);
  });
});

test("loadConfig supports retryPolicy overrides including empty readOnlyTools and zero budget", () => {
  withTempDir((dir) => {
    const cfgPath = join(dir, "config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        retryPolicy: {
          enabled: false,
          allowReadOnlyRetry: false,
          maxTotalLlmRepairs: 0,
          readOnlyTools: [],
        },
      }),
      "utf8",
    );

    const loaded = loadConfig(cfgPath);
    assert.deepEqual(loaded.retryPolicy, {
      enabled: false,
      allowReadOnlyRetry: false,
      maxTotalLlmRepairs: 0,
      readOnlyTools: [],
    });
  });
});

test("loadConfig trims retryPolicy.readOnlyTools and falls back on invalid retryPolicy fields", () => {
  withTempDir((dir) => {
    const cfgPath = join(dir, "config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        retryPolicy: {
          enabled: "yes",
          allowReadOnlyRetry: 1,
          maxTotalLlmRepairs: -1,
          readOnlyTools: [" read ", "", "   ", 42, "grep"],
        },
      }),
      "utf8",
    );

    const loaded = loadConfig(cfgPath);
    assert.deepEqual(loaded.retryPolicy, {
      enabled: true,
      allowReadOnlyRetry: true,
      maxTotalLlmRepairs: 2,
      readOnlyTools: ["read", "grep"],
    });

    const cfgInvalidArray = join(dir, "invalid-array.json");
    writeFileSync(
      cfgInvalidArray,
      JSON.stringify({
        retryPolicy: {
          maxTotalLlmRepairs: 1.5,
          readOnlyTools: "read",
        },
      }),
      "utf8",
    );

    const loadedInvalid = loadConfig(cfgInvalidArray);
    assert.equal(loadedInvalid.retryPolicy.maxTotalLlmRepairs, 2);
    assert.deepEqual(loadedInvalid.retryPolicy.readOnlyTools, [...DEFAULT_READ_ONLY_TOOLS]);

    const cfgOverCap = join(dir, "over-cap.json");
    writeFileSync(cfgOverCap, JSON.stringify({ retryPolicy: { maxTotalLlmRepairs: 10 } }), "utf8");
    assert.equal(loadConfig(cfgOverCap).retryPolicy.maxTotalLlmRepairs, 2);
  });
});

test("loadConfig parses judge.transport builtin and falls back to auto on invalid value", () => {
  withTempDir((dir) => {
    const builtinPath = join(dir, "builtin.json");
    writeFileSync(
      builtinPath,
      JSON.stringify({
        judge: {
          transport: "builtin",
          chain: [{ provider: "typesafe", model: "jev-1.16.0" }],
        },
      }),
      "utf8",
    );

    const loadedBuiltin = loadConfig(builtinPath);
    assert.equal(loadedBuiltin.judge.transport, "builtin");
    assert.deepEqual(loadedBuiltin.judge.chain, [
      { provider: "typesafe", model: "jev-1.16.0" },
    ]);

    const invalidPath = join(dir, "invalid-transport.json");
    writeFileSync(
      invalidPath,
      JSON.stringify({
        judge: {
          transport: "invalid",
        },
      }),
      "utf8",
    );

    const loadedInvalid = loadConfig(invalidPath);
    assert.equal(loadedInvalid.judge.transport, "auto");
  });
});
