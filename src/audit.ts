import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { dirname } from "node:path";
import type { AuditRecord } from "./types.ts";

const MAX_TAIL_BYTES = 256 * 1024;

/**
 * Append a single JSONL audit record, creating parent directories as needed.
 * Swallows all filesystem errors so auditing never breaks tool execution.
 */
export function appendAuditRecord(auditPath: string, record: AuditRecord): void {
  try {
    mkdirSync(dirname(auditPath), { recursive: true, mode: 0o700 });
    appendFileSync(auditPath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {
    // Audit logging is best-effort and must never fail tool execution.
  }
}

function isAuditRecordLike(value: unknown): value is AuditRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.ts === "string" && typeof record.toolCallId === "string";
}

/**
 * Read the last `limit` valid JSONL audit records in chronological order.
 * Reads at most the trailing 256 KB so status queries stay bounded.
 * Returns [] if the file is missing, unreadable, or limit <= 0.
 */
export function readRecentAuditRecords(auditPath: string, limit = 5): AuditRecord[] {
  if (!(limit > 0)) return [];

  let content: string;
  let fd: number | undefined;
  try {
    fd = openSync(auditPath, "r");
    const size = fstatSync(fd).size;
    if (size === 0) return [];
    const bytesToRead = Math.min(size, MAX_TAIL_BYTES);
    const startOffset = size - bytesToRead;
    const buffer = Buffer.allocUnsafe(bytesToRead);
    let totalRead = 0;
    while (totalRead < bytesToRead) {
      const read = readSync(fd, buffer, totalRead, bytesToRead - totalRead, startOffset + totalRead);
      if (read === 0) break;
      totalRead += read;
    }
    content = buffer.subarray(0, totalRead).toString("utf8");
    if (startOffset > 0) {
      const firstNewline = content.indexOf("\n");
      content = firstNewline >= 0 ? content.slice(firstNewline + 1) : "";
    }
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }

  const lines = content.split(/\r?\n/);
  const collected: AuditRecord[] = [];

  for (let i = lines.length - 1; i >= 0 && collected.length < limit; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isAuditRecordLike(parsed)) {
        collected.push(parsed);
      }
    } catch {
      // Skip malformed JSONL lines.
    }
  }

  collected.reverse();
  return collected;
}
