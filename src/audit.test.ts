import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AuditRecord } from "./types.ts";
import { appendAuditRecord, readRecentAuditRecords } from "./audit.ts";

function makeRecord(id: number): AuditRecord {
  return {
    ts: `2026-12-25T00:00:0${id}Z`,
    toolCallId: `call-${id}`,
    action: "pass",
    changed: false,
    staticPasses: [],
    staticIssueCount: 0,
    programPatches: [],
    latencyMs: id,
  };
}

test("appendAuditRecord creates parent dirs and readRecentAuditRecords returns tail", () => {
  const dir = mkdtempSync(join(tmpdir(), "codemode-audit-test-"));
  try {
    const auditPath = join(dir, "nested", "audit.jsonl");
    assert.deepEqual(readRecentAuditRecords(auditPath), []);

    for (let i = 1; i <= 7; i += 1) {
      appendAuditRecord(auditPath, makeRecord(i));
    }
    const recent = readRecentAuditRecords(auditPath, 3);
    assert.deepEqual(
      recent.map((r) => r.toolCallId),
      ["call-5", "call-6", "call-7"]
    );
    assert.deepEqual(readRecentAuditRecords(auditPath, 0), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readRecentAuditRecords skips malformed lines and appendAuditRecord swallows errors", () => {
  const dir = mkdtempSync(join(tmpdir(), "codemode-audit-test-"));
  try {
    const auditPath = join(dir, "audit.jsonl");
    appendAuditRecord(auditPath, makeRecord(1));
    appendFileSync(auditPath, "{bad json\n", "utf8");
    appendAuditRecord(auditPath, makeRecord(2));
    appendFileSync(auditPath, '{"not":"an-audit-record"}\n', "utf8");

    const recent = readRecentAuditRecords(auditPath, 5);
    assert.deepEqual(
      recent.map((r) => r.toolCallId),
      ["call-1", "call-2"]
    );

    // Passing a regular file as a parent directory forces mkdirSync/appendFileSync to fail.
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "x", "utf8");
    assert.doesNotThrow(() => appendAuditRecord(join(blocker, "sub", "audit.jsonl"), makeRecord(3)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("appendAuditRecord uses 0o600 mode and readRecentAuditRecords tail-reads files >256KB", () => {
  const dir = mkdtempSync(join(tmpdir(), "codemode-audit-tail-"));
  try {
    const auditPath = join(dir, "secure", "audit.jsonl");
    const pad = "x".repeat(1200);
    for (let i = 1; i <= 260; i += 1) {
      const rec: AuditRecord = {
        ...makeRecord(1),
        ts: `2026-12-25T00:00:00Z`,
        toolCallId: `call-${i}`,
        execErrorPreview: pad,
      };
      appendAuditRecord(auditPath, rec);
    }

    assert.equal(statSync(auditPath).mode & 0o777, 0o600);
    assert.ok(statSync(auditPath).size > 300 * 1024);

    const recent = readRecentAuditRecords(auditPath, 3);
    assert.deepEqual(
      recent.map((r) => r.toolCallId),
      ["call-258", "call-259", "call-260"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
