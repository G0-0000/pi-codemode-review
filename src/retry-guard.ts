import type {
  CallableToolSummary,
  CodemodeNestedCallLike,
  RetryGuardDecision,
  RetryPolicyConfig,
} from "./types.ts";

const SCRIPT_ERROR_MARKER = "Script error:\n";

const NON_RETRYABLE_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/Script aborted:/i, "script_aborted"],
  [/No codemode worker became free/i, "worker_exhausted"],
  [/Script timed out:/i, "script_timeout"],
  [/InternalError:\s*out of memory/i, "out_of_memory"],
  [/Script sandbox failed:/i, "sandbox_failed"],
];

const ERROR_CLASS_LINE_RE =
  /^(?:(?:Uncaught\s+)?(?:Error:\s*)?)?(?:SyntaxError|ReferenceError|TypeError|RangeError|URIError)\b/i;

const CONTRACT_ERROR_RE =
  /Validation failed|Invalid argument|must have required property|must NOT have additional properties|missing required param|invalid regex|regex parse error|is not a function|is not defined|Cannot read propert|is not iterable|Tool "[^"]+" is not available|Unknown tool|Unexpected token|JSON\.parse/i;

const TOOL_CALLS_FOOTER_RE = /\r?\n\r?\nTool calls made before the failure\b[\s\S]*$/;

function extractPrimaryErrorText(errorText: string): string {
  return errorText.replace(TOOL_CALLS_FOOTER_RE, "");
}

function extractFirstErrorLine(errorText: string): string {
  for (const line of errorText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return "";
}

function isPreExecValidationRejection(call: CodemodeNestedCallLike, name: string): boolean {
  if (!name || call?.status !== "error" || typeof call.error !== "string") {
    return false;
  }
  const prefix = `validation failed for tool "${name.toLowerCase()}":`;
  return call.error.trim().toLowerCase().startsWith(prefix);
}

const BUSINESS_ERROR_RE =
  /\b(ENOENT|EACCES|EPERM|EISDIR|ENOTDIR|EEXIST)\b|no such file or directory|permission denied|file not found|No change|exit code [1-9]/i;

function joinTextBlocks(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (
      block &&
      typeof block === "object" &&
      !Array.isArray(block) &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      parts.push((block as { text: string }).text);
    }
  }
  return parts.join("\n");
}

/** Extract the actionable error text from a codemode tool result's content blocks. */
export function extractResultErrorText(content: unknown): string {
  const fullText = joinTextBlocks(content);
  const idx = fullText.lastIndexOf(SCRIPT_ERROR_MARKER);
  return idx >= 0 ? fullText.slice(idx + SCRIPT_ERROR_MARKER.length) : fullText;
}

/** Extract non-empty partial script output emitted before `Script error:`. */
export function extractPartialOutput(content: unknown): string | undefined {
  const fullText = joinTextBlocks(content);
  const errIdx = fullText.lastIndexOf(SCRIPT_ERROR_MARKER);
  if (errIdx < 0) return undefined;

  const beforeError = fullText.slice(0, errIdx);
  const outMarker = "Output:\n";
  const outIdx = beforeError.indexOf(outMarker);
  const raw =
    outIdx >= 0
      ? beforeError.slice(outIdx + outMarker.length)
      : beforeError.trimStart().startsWith("Script failed")
        ? ""
        : beforeError;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Check whether a nested tool is treated as read-only for retry and replay accounting. */
export function isToolReadOnly(
  name: string,
  allowSet: ReadonlySet<string>,
  readOnlyAnnotated: ReadonlySet<string>,
): boolean {
  if (!name) return false;
  if (allowSet.has(name)) return true;
  if (name.startsWith("models.")) return false;
  return readOnlyAnnotated.has(name);
}

/** Fail-closed guard deciding whether a failed codemode execution may be LLM-repaired and retried. */
export function evaluateRetryGuard(params: {
  signal?: AbortSignal;
  isError?: boolean;
  content?: unknown;
  details?: unknown;
  callableTools: readonly CallableToolSummary[];
  retryPolicy: RetryPolicyConfig;
  llmRepairsUsed: number;
  hasAvailableRepairer: boolean;
  replayCapability?: { available: boolean; canReplaySucceededCalls: boolean };
}): RetryGuardDecision {
  const {
    signal,
    isError,
    content,
    details,
    callableTools,
    retryPolicy,
    llmRepairsUsed,
    hasAvailableRepairer,
    replayCapability,
  } = params;

  if (!retryPolicy.enabled) {
    return { allowed: false, reason: "retry_disabled" };
  }
  if (!isError) {
    return { allowed: false, reason: "not_error" };
  }
  if (signal?.aborted) {
    return { allowed: false, reason: "signal_aborted" };
  }
  if (llmRepairsUsed >= retryPolicy.maxTotalLlmRepairs || !hasAvailableRepairer) {
    return { allowed: false, reason: "budget_exhausted" };
  }

  const errorText = extractResultErrorText(content);
  for (const [pattern, reason] of NON_RETRYABLE_PATTERNS) {
    if (pattern.test(errorText)) {
      return { allowed: false, reason, errorText };
    }
  }

  const rawCalls =
    details && typeof details === "object" && !Array.isArray(details)
      ? (details as { calls?: unknown }).calls
      : undefined;
  if (!Array.isArray(rawCalls)) {
    return { allowed: false, reason: "missing_calls_metadata", errorText };
  }

  const calls = rawCalls as CodemodeNestedCallLike[];
  if (calls.length === 0) {
    return { allowed: true, reason: "zero_calls", sideEffectMode: "zero_calls", errorText, calls: [] };
  }

  const allowSet = new Set(retryPolicy.readOnlyTools);
  const readOnlyAnnotated = new Set(
    callableTools.filter((tool) => tool.readOnlyHint === true).map((tool) => tool.name),
  );

  let allValidationRejected = true;
  let hasReplayedNonReadOnly = false;
  for (const call of calls) {
    const name =
      call && typeof call === "object" && !Array.isArray(call) && typeof call.name === "string"
        ? call.name
        : "";
    if (isPreExecValidationRejection(call, name)) {
      continue;
    }
    allValidationRejected = false;
    const isModelsTool = name.startsWith("models.");
    const isReadOnly = isToolReadOnly(name, allowSet, readOnlyAnnotated);
    if (!name || (isModelsTool && !allowSet.has(name))) {
      return { allowed: false, reason: `non_readonly_call:${name || "unknown"}`, errorText, calls };
    }
    if (!isReadOnly) {
      if (call.status !== "ok") {
        return { allowed: false, reason: `non_readonly_call:${name}`, errorText, calls };
      }
      if (!(replayCapability?.available && replayCapability.canReplaySucceededCalls)) {
        return { allowed: false, reason: `non_readonly_call:${name}`, errorText, calls };
      }
      hasReplayedNonReadOnly = true;
    }
  }

  if (allValidationRejected) {
    return {
      allowed: true,
      reason: "validation_rejected",
      sideEffectMode: "zero_calls",
      errorText,
      calls,
    };
  }

  if (!retryPolicy.allowReadOnlyRetry) {
    return { allowed: false, reason: "calls_already_made", errorText, calls };
  }

  const primaryErrorText = extractPrimaryErrorText(errorText);
  const firstErrorLine = extractFirstErrorLine(primaryErrorText);
  if (BUSINESS_ERROR_RE.test(primaryErrorText)) {
    return { allowed: false, reason: "business_error", errorText, calls };
  }
  if (ERROR_CLASS_LINE_RE.test(firstErrorLine) || CONTRACT_ERROR_RE.test(primaryErrorText)) {
    return hasReplayedNonReadOnly
      ? {
          allowed: true,
          reason: "replay_code_error",
          sideEffectMode: "replayed_calls",
          errorText,
          calls,
        }
      : {
          allowed: true,
          reason: "readonly_code_error",
          sideEffectMode: "readonly_calls",
          errorText,
          calls,
        };
  }
  if (calls.some((call) => call?.status === "error")) {
    return { allowed: false, reason: "tool_call_error", errorText, calls };
  }

  return hasReplayedNonReadOnly
    ? {
        allowed: true,
        reason: "replay_script_error",
        sideEffectMode: "replayed_calls",
        errorText,
        calls,
      }
    : {
        allowed: true,
        reason: "readonly_script_error",
        sideEffectMode: "readonly_calls",
        errorText,
        calls,
      };
}
