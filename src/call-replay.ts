// Single-execution memoization & Prefix Lock for nested `ctx.executeTool()` calls.
// Run #1 records succeeded tool outcomes keyed by `(toolName, canonicalArgs)`.
// Run #2 replays exact hits without re-executing tools; if any uncached call arrives
// while prior non-read-only calls remain unconsumed, the sticky Prefix Lock rejects it
// and all subsequent real calls so side effects are never duplicated or reordered.
import type { CodemodeNestedCallLike } from "./types.ts";

export type NestedToolOutcomeLike = {
  toolCall?: { id?: string; [k: string]: unknown };
  result?: unknown;
  isError?: boolean;
  [k: string]: unknown;
};

export type ExecuteToolFn = (
  name: string,
  args: unknown,
  options?: { signal?: AbortSignal },
) => Promise<NestedToolOutcomeLike>;

export type CallReplayStats = {
  recordedSucceeded: number;
  replayHits: number;
  liveExecutions: number;
  unconsumedNonReadOnly: number;
  prefixViolation?: { name: string; reason: string };
};

export interface CallReplayController {
  canReplayCalls: (calls: readonly CodemodeNestedCallLike[]) => boolean;
  beginReplay: (isReadOnly: (toolName: string) => boolean) => void;
  getStats: () => CallReplayStats;
}

export class ReplayPrefixMismatchError extends Error {
  readonly toolName: string;

  constructor(toolName: string, message: string) {
    super(message);
    this.name = "ReplayPrefixMismatchError";
    this.toolName = toolName;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function encodeCanonical(value: unknown, seen: Set<object>): string | undefined {
  if (value === null) return "null";
  const t = typeof value;
  if (t === "boolean") return value ? "true" : "false";
  if (t === "string") return JSON.stringify(value);
  if (t === "number") {
    return Number.isFinite(value) ? JSON.stringify(value) : "null";
  }
  if (t === "bigint" || t === "function" || t === "symbol") {
    return undefined;
  }
  if (t === "undefined") {
    return "undefined";
  }

  if (typeof value !== "object" || value === null) return undefined;
  if (seen.has(value)) return undefined;
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      const parts: string[] = [];
      for (const item of value) {
        if (item === undefined) {
          parts.push("null");
          continue;
        }
        const encoded = encodeCanonical(item, seen);
        if (encoded === undefined) return undefined;
        parts.push(encoded);
      }
      return `[${parts.join(",")}]`;
    }

    if (!isPlainObject(value)) {
      return undefined;
    }

    const keys = Object.keys(value).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const propVal = value[key];
      if (propVal === undefined) continue;
      const encoded = encodeCanonical(propVal, seen);
      if (encoded === undefined) return undefined;
      parts.push(`${JSON.stringify(key)}:${encoded}`);
    }
    return `{${parts.join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

/** Deterministically serialize tool arguments for replay matching; rejects unserializable values. */
export function canonicalizeArgs(args: unknown): { ok: true; json: string } | { ok: false } {
  const encoded = encodeCanonical(args, new Set<object>());
  if (encoded === undefined) return { ok: false };
  return { ok: true, json: encoded };
}

type QueuedEntry = {
  name: string;
  outcome: NestedToolOutcomeLike;
};

/** Create a per-execution `ctx.executeTool` record/replay wrapper with a sticky Prefix Lock. */
export function createCallReplaySession(baseExecuteTool: ExecuteToolFn): CallReplayController & {
  executeTool: ExecuteToolFn;
} {
  let mode: "record" | "replay" = "record";
  const queues = new Map<string, QueuedEntry[]>();
  let recordedSucceeded = 0;
  let hasUncacheableSucceeded = false;
  let remainingNonReadOnly = 0;
  let replayIsReadOnly: (name: string) => boolean = () => false;
  let replayHits = 0;
  let liveExecutions = 0;
  let prefixViolation: { name: string; reason: string } | undefined;

  const executeTool: ExecuteToolFn = async (name, args, options) => {
    if (mode === "record") {
      const outcome = await baseExecuteTool(name, args, options);
      if (!outcome?.isError) {
        const canon = canonicalizeArgs(args);
        if (!canon.ok) {
          hasUncacheableSucceeded = true;
        } else {
          const key = `${name}\0${canon.json}`;
          let queue = queues.get(key);
          if (!queue) {
            queue = [];
            queues.set(key, queue);
          }
          queue.push({ name, outcome });
          recordedSucceeded += 1;
        }
      }
      return outcome;
    }

    // Sticky Prefix Lock: once violated, block every subsequent live tool call even if caught in try/catch.
    if (prefixViolation) {
      throw new ReplayPrefixMismatchError(
        name,
        `Replay aborted after earlier prefix mismatch on "${prefixViolation.name}"; blocking "${name}"`,
      );
    }

    const canon = canonicalizeArgs(args);
    const key = canon.ok ? `${name}\0${canon.json}` : undefined;
    const queue = key !== undefined ? queues.get(key) : undefined;
    if (queue && queue.length > 0) {
      const entry = queue.shift()!;
      replayHits += 1;
      if (!replayIsReadOnly(entry.name) && remainingNonReadOnly > 0) {
        remainingNonReadOnly -= 1;
      }
      return { ...entry.outcome };
    }

    if (remainingNonReadOnly > 0) {
      prefixViolation = { name, reason: "replay_prefix_mismatch" };
      throw new ReplayPrefixMismatchError(
        name,
        `Replay prefix mismatch: uncached call "${name}" before all prior non-read-only calls were replayed`,
      );
    }

    liveExecutions += 1;
    return await baseExecuteTool(name, args, options);
  };

  const canReplayCalls = (calls: readonly CodemodeNestedCallLike[]): boolean => {
    if (hasUncacheableSucceeded) return false;
    const expectedOk = calls.filter(
      (call) =>
        call &&
        call.status === "ok" &&
        typeof call.name === "string" &&
        !call.name.startsWith("models."),
    ).length;
    return recordedSucceeded === expectedOk;
  };

  const beginReplay = (isReadOnly: (toolName: string) => boolean): void => {
    mode = "replay";
    replayIsReadOnly = isReadOnly;
    let count = 0;
    for (const queue of queues.values()) {
      for (const entry of queue) {
        if (!isReadOnly(entry.name)) {
          count += 1;
        }
      }
    }
    remainingNonReadOnly = count;
  };

  const getStats = (): CallReplayStats => ({
    recordedSucceeded,
    replayHits,
    liveExecutions,
    unconsumedNonReadOnly: remainingNonReadOnly,
    ...(prefixViolation ? { prefixViolation: { ...prefixViolation } } : {}),
  });

  return {
    executeTool,
    canReplayCalls,
    beginReplay,
    getStats,
  };
}
