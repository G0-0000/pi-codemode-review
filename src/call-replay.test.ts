import assert from "node:assert/strict";
import test from "node:test";
import {
  canonicalizeArgs,
  createCallReplaySession,
  ReplayPrefixMismatchError,
} from "./call-replay.ts";

test("canonicalizeArgs sorts object keys, preserves array order, and rejects unserializable values", () => {
  const a = canonicalizeArgs({ b: 2, a: [1, { y: true, x: undefined, z: "hi" }] });
  const b = canonicalizeArgs({ a: [1, { z: "hi", y: true }], b: 2 });
  assert.deepEqual(a, { ok: true, json: '{"a":[1,{"y":true,"z":"hi"}],"b":2}' });
  assert.deepEqual(b, a);

  assert.deepEqual(canonicalizeArgs(undefined), { ok: true, json: "undefined" });

  const arrA = canonicalizeArgs([1, 2]);
  const arrB = canonicalizeArgs([2, 1]);
  assert.notDeepEqual(arrA, arrB);

  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.deepEqual(canonicalizeArgs(cyclic), { ok: false });
  assert.deepEqual(canonicalizeArgs({ n: 1n }), { ok: false });
  assert.deepEqual(canonicalizeArgs({ fn: () => {} }), { ok: false });
  assert.deepEqual(canonicalizeArgs({ s: Symbol("x") }), { ok: false });
});

test("FIFO replay returns cached succeeded outcomes without re-executing base tool", async () => {
  let execCount = 0;
  const session = createCallReplaySession(async (name, args) => {
    execCount += 1;
    return {
      toolCall: { id: `call-${execCount}` },
      result: { content: [{ type: "text", text: `${name}:${execCount}:${JSON.stringify(args)}` }] },
      isError: false,
    };
  });

  const r1 = await session.executeTool("write", { path: "a.txt", content: "v1" });
  const r2 = await session.executeTool("write", { content: "v1", path: "a.txt" });
  assert.equal(execCount, 2);
  assert.equal(session.canReplayCalls([{ name: "write", status: "ok" }, { name: "write", status: "ok" }]), true);

  session.beginReplay((name) => name === "read");

  const p1 = await session.executeTool("write", { content: "v1", path: "a.txt" });
  const p2 = await session.executeTool("write", { path: "a.txt", content: "v1" });
  assert.deepEqual(p1, r1);
  assert.deepEqual(p2, r2);
  assert.equal(execCount, 2); // Zero re-executions!

  // After all non-read-only calls are consumed, new calls execute live.
  const live = await session.executeTool("read", { path: "b.txt" });
  assert.equal(execCount, 3);
  assert.equal((live.toolCall as { id: string }).id, "call-3");

  const stats = session.getStats();
  assert.equal(stats.recordedSucceeded, 2);
  assert.equal(stats.replayHits, 2);
  assert.equal(stats.liveExecutions, 1);
  assert.equal(stats.unconsumedNonReadOnly, 0);
  assert.equal(stats.prefixViolation, undefined);
});

test("read-only cache miss is allowed when no non-read-only calls remain unconsumed", async () => {
  let execCount = 0;
  const session = createCallReplaySession(async (name) => {
    execCount += 1;
    return { toolCall: { id: `${name}-${execCount}` }, isError: false };
  });

  await session.executeTool("read", { path: "a.txt" });
  session.beginReplay((name) => name === "read");

  // Cache miss on read with 0 unconsumed non-read-only calls runs live cleanly.
  const live = await session.executeTool("read", { path: "other.txt" });
  assert.equal(execCount, 2);
  assert.equal((live.toolCall as { id: string }).id, "read-2");
  assert.equal(session.getStats().prefixViolation, undefined);
});

test("sticky Prefix Lock blocks uncached call and all subsequent calls even if caught", async () => {
  let execCount = 0;
  const session = createCallReplaySession(async (name) => {
    execCount += 1;
    return { toolCall: { id: `${name}-${execCount}` }, isError: false };
  });

  await session.executeTool("write", { path: "a.txt", content: "hello" });
  session.beginReplay((name) => name === "read");

  await assert.rejects(
    () => session.executeTool("write", { path: "a.txt", content: "CHANGED" }),
    (err: unknown) => err instanceof ReplayPrefixMismatchError && err.toolName === "write",
  );
  // Even after the caller catches the error, a subsequent read-only or matching call is still blocked.
  await assert.rejects(
    () => session.executeTool("read", { path: "a.txt" }),
    ReplayPrefixMismatchError,
  );
  await assert.rejects(
    () => session.executeTool("write", { path: "a.txt", content: "hello" }),
    ReplayPrefixMismatchError,
  );

  assert.equal(execCount, 1);
  const stats = session.getStats();
  assert.deepEqual(stats.prefixViolation, { name: "write", reason: "replay_prefix_mismatch" });
  assert.equal(stats.unconsumedNonReadOnly, 1);
});

test("canReplayCalls returns false on unserializable args or count mismatch and ignores models.*", async () => {
  const session = createCallReplaySession(async () => ({ isError: false }));

  await session.executeTool("write", { path: "a.txt", content: "x" });
  assert.equal(
    session.canReplayCalls([
      { name: "write", status: "ok" },
      { name: "models.classify", status: "ok" },
    ]),
    true,
  );
  assert.equal(
    session.canReplayCalls([
      { name: "write", status: "ok" },
      { name: "read", status: "ok" },
    ]),
    false,
  );

  // Recording an unserializable succeeded call disables replay fail-closed.
  await session.executeTool("write", { big: 1n });
  assert.equal(
    session.canReplayCalls([
      { name: "write", status: "ok" },
      { name: "write", status: "ok" },
    ]),
    false,
  );
});
