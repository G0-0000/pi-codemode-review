import assert from "node:assert/strict";
import test from "node:test";
import { parseOptionsLine, runStaticCheck } from "./static-check.ts";

test("parseOptionsLine validates header contract", () => {
  const empty = parseOptionsLine("   \n");
  assert.equal(empty.optionsError?.kind, "options");

  const valid = parseOptionsLine('// @options: {"max_output_tokens": 0, "timeout_ms": 60000}\nreturn 1;');
  assert.equal(valid.optionsError, undefined);
  assert.equal(valid.bodyStartLine, 2);
  assert.equal(valid.body, "return 1;");

  const badKey = parseOptionsLine('// @options: {"unknown": 1}\nreturn 1;');
  assert.equal(badKey.optionsError?.kind, "options");
  assert.match(badKey.optionsError?.message ?? "", /Unknown/);

  const badTimeout = parseOptionsLine('// @options: {"timeout_ms": 2147483648}\nreturn 1;');
  assert.equal(badTimeout.optionsError?.kind, "options");

  const emptyBody = parseOptionsLine('// @options: {"timeout_ms": 5000}\n   ');
  assert.equal(emptyBody.optionsError?.kind, "options");
});

test("deterministic passes: markdown fence, options line, IIFE, multiline string, tools.api", () => {
  const fenced = [
    "```js",
    '// @options: {"timeout_ms": 30000}',
    "const x = 1;",
    "return x;",
    "```",
  ].join("\n");
  const r1 = runStaticCheck(fenced);
  assert.equal(r1.ok, true);
  assert.ok(r1.passes.includes("strip-code-fence"));
  assert.ok(r1.code.startsWith('// @options: {"timeout_ms": 30000}'));
  // Idempotent on second run
  const r1b = runStaticCheck(r1.code);
  assert.equal(r1b.changed, false);
  assert.deepEqual(r1b.passes, []);

  const misplaced = [
    "const x = 1;",
    "/* @options: { 'timeout_ms': 10000 } */",
    '// @options: {"timeout_ms": 99999}',
    "return x;",
  ].join("\n");
  const r2 = runStaticCheck(misplaced);
  assert.equal(r2.ok, true);
  assert.ok(r2.passes.includes("normalize-options-line"));
  assert.ok(r2.code.startsWith('// @options: {"timeout_ms":10000}\n'));
  assert.equal((r2.code.match(/@options:/g) ?? []).length, 1);

  const iife = [
    '// @options: {"timeout_ms": 5000}',
    "(async () => {",
    "  const out = await tools.bash({ cmd: 'echo ok' });",
    "  return out;",
    "})();",
  ].join("\n");
  const r3 = runStaticCheck(iife);
  assert.equal(r3.ok, true);
  assert.ok(r3.passes.includes("unwrap-iife"));
  assert.ok(r3.code.startsWith('// @options: {"timeout_ms": 5000}\n'));
  assert.ok(!r3.code.includes("(async () =>"));

  // IIFE with trailing statement must NOT be unwrapped.
  const iifeTrailing = "(async () => { return 1; })();\nconst after = 2;\nreturn after;";
  const r3b = runStaticCheck(iifeTrailing);
  assert.ok(!r3b.passes.includes("unwrap-iife"));

  const multilineDouble = 'const s = "line1\nline2";\nreturn s;';
  const r4 = runStaticCheck(multilineDouble);
  assert.equal(r4.ok, true);
  assert.ok(r4.passes.includes("repair-multiline-string"));
  assert.equal(r4.code, 'const s = "line1\\nline2";\nreturn s;');

  const multilineSingle = "const s = 'a\nb';\nreturn s;";
  const r4b = runStaticCheck(multilineSingle);
  assert.equal(r4b.ok, true);
  assert.ok(r4b.passes.includes("repair-multiline-string"));

  const toolsApi = 'const res = await tools.api("GET", "/status");\nreturn res;';
  const r5 = runStaticCheck(toolsApi);
  assert.equal(r5.ok, true);
  assert.ok(r5.passes.includes("fix-tools-api"));
  assert.equal(r5.code, 'const res = await api("GET", "/status");\nreturn res;');
});

test("detects unescaped markdown backticks inside template literal without mangling", () => {
  const broken = [
    "const doc = `Header",
    "```bash",
    "echo hi",
    "```",
    "Footer`;",
    "return doc;",
  ].join("\n");

  const result = runStaticCheck(broken);
  assert.equal(result.ok, false);
  assert.equal(result.changed, false);
  assert.ok(result.issues.some((i) => i.kind === "syntax"));
  assert.equal(result.code, broken);
});

test("detects QuickJS sandbox_api violations including inside template expressions", () => {
  const cases = [
    { name: "require", code: "const fs = require('fs');\nreturn fs;" },
    { name: "dynamic import", code: 'const fs = await import("node:fs");\nreturn fs;' },
    { name: "static import", code: 'import fs from "node:fs";\nreturn fs;' },
    { name: "Buffer", code: 'return Buffer.from("hi");' },
    { name: "setTimeout", code: "setTimeout(() => {}, 10);\nreturn 1;" },
    { name: "setInterval", code: "setInterval(() => {}, 10);\nreturn 1;" },
    { name: "process", code: "return process.env.HOME;" },
    { name: "__dirname", code: "return __dirname;" },
    { name: "__filename", code: "return __filename;" },
    { name: "template interpolation", code: "return `dir=${process.cwd()}`;" },
  ];

  for (const tc of cases) {
    const res = runStaticCheck(tc.code);
    assert.equal(res.ok, false, `expected failure for ${tc.name}`);
    assert.ok(
      res.issues.some((i) => i.kind === "sandbox_api"),
      `expected sandbox_api issue for ${tc.name}, got ${JSON.stringify(res.issues)}`,
    );
  }
});

test("clean scripts have zero false positives", () => {
  const clean = [
    '// @options: {"timeout_ms": 15000}',
    "// require('fs') Buffer process setTimeout __dirname",
    "/* import('node:fs') setInterval __filename */",
    "const doc = 'Use require(\"fs\") and Buffer and process.env inside text';",
    'const callText = "tools.api() should stay inside string";',
    "const obj = { process: 'ok', require: () => 'ok' };",
    "const a = obj.process;",
    "const b = obj.require();",
    "const x = 42;",
    "const msg = `value=${x} literal=Buffer require('fs')`;",
    "const re = /Buffer|require/;",
    "return { doc, callText, a, b, msg, matched: re.test(doc) };",
  ].join("\n");

  const res = runStaticCheck(clean);
  assert.equal(res.ok, true, `unexpected issues: ${JSON.stringify(res.issues)}`);
  assert.equal(res.changed, false);
  assert.deepEqual(res.issues, []);
});

test("normalizeOptionsLine does not hoist @options lines inside template literals", () => {
  const withBlockOptions = [
    "const doc = `",
    '/* @options: {"timeout_ms": 1000} */',
    "`;",
    "text(doc);",
  ].join("\n");
  const r1 = runStaticCheck(withBlockOptions);
  assert.equal(r1.ok, true);
  assert.equal(r1.changed, false);
  assert.equal(r1.code, withBlockOptions);
  assert.ok(!r1.passes.includes("normalize-options-line"));

  const withLineOptions = [
    "const doc = `",
    '// @options: {"timeout_ms": 1000}',
    "`;",
    "text(doc);",
  ].join("\n");
  const r2 = runStaticCheck(withLineOptions);
  assert.equal(r2.ok, true);
  assert.equal(r2.changed, false);
  assert.equal(r2.code, withLineOptions);
});

test("scanSandboxApis allows locally shadowed forbidden names while flagging unshadowed uses", () => {
  const shadowed = [
    "const process = { ok: true };",
    "const { Buffer = 'fallback' } = {};",
    "function setTimeout() { return 1; }",
    "function require(x) { return x; }",
    "const mapped = [1, 2].map(process => process + 1);",
    "return { p: process.ok, b: Buffer, t: setTimeout(), r: require('a'), mapped };",
  ].join("\n");
  const okRes = runStaticCheck(shadowed);
  assert.equal(okRes.ok, true, `unexpected issues: ${JSON.stringify(okRes.issues)}`);
  assert.deepEqual(okRes.issues, []);

  const unshadowedInit = "const x = process.env;\nreturn x;";
  const badRes = runStaticCheck(unshadowedInit);
  assert.equal(badRes.ok, false);
  assert.ok(badRes.issues.some((i) => i.kind === "sandbox_api" && i.message.includes("process")));

  // Block-scoped inner declarations must NOT suppress outer forbidden identifiers.
  const blockLeak = "if (true) { const process = 1; }\nreturn process.env.HOME;";
  const blockLeakRes = runStaticCheck(blockLeak);
  assert.equal(blockLeakRes.ok, false);
  assert.ok(blockLeakRes.issues.some((i) => i.kind === "sandbox_api" && i.message.includes("process")));

  const fnParamLeak = "function f(process) { return process.x; }\nreturn process.env;";
  const fnParamLeakRes = runStaticCheck(fnParamLeak);
  assert.equal(fnParamLeakRes.ok, false);
  assert.ok(fnParamLeakRes.issues.some((i) => i.kind === "sandbox_api" && i.message.includes("process")));

  const arrowParamLeak = "const fn = (process) => process.x;\nreturn process.env;";
  const arrowParamLeakRes = runStaticCheck(arrowParamLeak);
  assert.equal(arrowParamLeakRes.ok, false);
  assert.ok(arrowParamLeakRes.issues.some((i) => i.kind === "sandbox_api" && i.message.includes("process")));

  const forLoopLeak = "for (const process of items) { console.log(process); }\nreturn process.env;";
  const forLoopLeakRes = runStaticCheck(forLoopLeak);
  assert.equal(forLoopLeakRes.ok, false);
  assert.ok(forLoopLeakRes.issues.some((i) => i.kind === "sandbox_api" && i.message.includes("process")));

  const varHoistOk = "if (true) { var process = 1; }\nreturn process.ok;";
  const varHoistRes = runStaticCheck(varHoistOk);
  assert.equal(varHoistRes.ok, true, `unexpected issues: ${JSON.stringify(varHoistRes.issues)}`);

  const varFnLeak = "function f() { var process = 1; return process; }\nreturn process.env;";
  const varFnLeakRes = runStaticCheck(varFnLeak);
  assert.equal(varFnLeakRes.ok, false);
  assert.ok(varFnLeakRes.issues.some((i) => i.kind === "sandbox_api" && i.message.includes("process")));
});

test("repairMultilineStrings ignores quotes inside regex literals", () => {
  const code = 'const re = /["\']/;\nconst s = "line1\nline2";\nreturn [re, s];';
  const res = runStaticCheck(code);
  assert.equal(res.ok, true, `unexpected issues: ${JSON.stringify(res.issues)}`);
  assert.ok(res.passes.includes("repair-multiline-string"));
  assert.equal(res.code, 'const re = /["\']/;\nconst s = "line1\\nline2";\nreturn [re, s];');
});
