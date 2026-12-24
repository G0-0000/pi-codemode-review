import assert from "node:assert/strict";
import test from "node:test";
import { tryProgramPatch } from "./program-patcher.ts";
import { runStaticCheck } from "./static-check.ts";

test("Patch A escapes undeclared shell template vars like ${PIPESTATUS}", () => {
  const code = [
    "const cmd = `set -o pipefail",
    "echo hi | cat",
    "echo status=${PIPESTATUS[0]} user=${UNDECLARED_USER}`;",
    "return await tools.bash({ cmd });",
  ].join("\n");

  const patched = tryProgramPatch(code);
  assert.equal(patched.patched, true);
  assert.ok(patched.patches.includes("escape-undeclared-template-var"));
  assert.ok(patched.code.includes("\\${PIPESTATUS[0]}"));
  assert.ok(patched.code.includes("\\${UNDECLARED_USER}"));
  assert.equal(runStaticCheck(patched.code, { runPasses: false }).ok, true);
});

test("Patch A does not escape declared identifiers, known globals, or lowercase vars", () => {
  const code = [
    'const API_HOST = "localhost";',
    "const port = 8080;",
    "const url = `http://${API_HOST}:${port}/${JSON.stringify({ ok: true })}`;",
    "return url;",
  ].join("\n");

  const patched = tryProgramPatch(code);
  assert.equal(patched.patched, false);
  assert.equal(patched.code, code);
  assert.deepEqual(patched.patches, []);
});

test("Patch B appends return for trailing top-level const/let without output", () => {
  const code = [
    "const raw = await tools.bash({ cmd: 'uname -a' });",
    "const summary = raw.output.trim();",
  ].join("\n");

  const patched = tryProgramPatch(code);
  assert.equal(patched.patched, true);
  assert.deepEqual(patched.patches, ["add-missing-output"]);
  assert.ok(patched.code.endsWith("\nreturn summary;"));
  assert.equal(runStaticCheck(patched.code, { runPasses: false }).ok, true);
});

test("Patch B skips scripts that already emit output or are ambiguous", () => {
  const withText = "const summary = 'ok';\ntext(summary);";
  assert.equal(tryProgramPatch(withText).patched, false);

  const withConsole = "const summary = 'ok';\nconsole.log(summary);";
  assert.equal(tryProgramPatch(withConsole).patched, false);

  const withExit = "const summary = 'ok';\nexit(0);";
  assert.equal(tryProgramPatch(withExit).patched, false);

  const withMulti = "const a = 1, b = 2;";
  assert.equal(tryProgramPatch(withMulti).patched, false);

  const withBlock = "if (true) {\n  const inner = 1;\n}";
  assert.equal(tryProgramPatch(withBlock).patched, false);
});

test("combines Patch A and Patch B cleanly", () => {
  const code = [
    "const cmd = `echo ${PIPESTATUS}`;",
    "const out = await tools.bash({ cmd });",
  ].join("\n");

  const patched = tryProgramPatch(code);
  assert.equal(patched.patched, true);
  assert.deepEqual(patched.patches, ["escape-undeclared-template-var", "add-missing-output"]);
  assert.ok(patched.code.includes("\\${PIPESTATUS}"));
  assert.ok(patched.code.endsWith("\nreturn out;"));
  assert.equal(runStaticCheck(patched.code, { runPasses: false }).ok, true);
});

test("Patch A is not desynced by a regex literal containing a backtick", () => {
  const code = "const re = /`/;\nconst cmd = `echo ${PIPESTATUS[0]}`;\nreturn [re, cmd];";
  const patched = tryProgramPatch(code);
  assert.equal(patched.patched, true);
  assert.deepEqual(patched.patches, ["escape-undeclared-template-var"]);
  assert.equal(patched.code, "const re = /`/;\nconst cmd = `echo \\${PIPESTATUS[0]}`;\nreturn [re, cmd];");
  assert.equal(runStaticCheck(patched.code, { runPasses: false }).ok, true);
});
