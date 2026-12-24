import type {
  AuditRecord,
  CallableToolSummary,
  CodemodeNestedCallLike,
  JudgeResult,
  NormalizedUsage,
  RepairerConfig,
  RepairResult,
  RetryGuardDecision,
  ReviewConfig,
  ReviewOutcome,
  ReviewReceipt,
  StaticIssue,
} from "./types.ts";
import type { CallReplayController } from "./call-replay.ts";
import { runStaticCheck } from "./static-check.ts";
import { tryProgramPatch } from "./program-patcher.ts";
import { selectToolContext } from "./codemode-context.ts";
import {
  combineNormalizedUsage,
  judgeScript,
  normalizeUsage,
  type ClassifyFn,
  type ResolveClassifierFn,
} from "./judge.ts";
import {
  repairScript,
  type CompleteRepairFn,
  type ResolveChatModelFn,
} from "./repair.ts";
import {
  evaluateRetryGuard,
  extractPartialOutput,
  extractResultErrorText,
  isToolReadOnly,
} from "./retry-guard.ts";

/** Tool call id emitted by pi-subagents during MCP startup probes; always bypass review. */
export const MCP_STARTUP_TOOL_CALL_ID = "pi-subagents:mcp-startup";

/** Default maximum number of pending receipts retained between tool_call and tool_result. */
const DEFAULT_MAX_RECEIPTS = 100;

/** Bounded FIFO receipt store keyed by toolCallId. */
export class ReceiptStore {
  readonly #maxEntries: number;
  readonly #entries = new Map<string, ReviewReceipt>();

  constructor(maxEntries = DEFAULT_MAX_RECEIPTS) {
    this.#maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  set(toolCallId: string, receipt: ReviewReceipt): void {
    if (this.#entries.has(toolCallId)) {
      this.#entries.delete(toolCallId);
    }
    this.#entries.set(toolCallId, receipt);
    while (this.#entries.size > this.#maxEntries) {
      const oldestKey = this.#entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.#entries.delete(oldestKey);
    }
  }

  take(toolCallId: string): ReviewReceipt | undefined {
    const receipt = this.#entries.get(toolCallId);
    if (receipt !== undefined) {
      this.#entries.delete(toolCallId);
    }
    return receipt;
  }

  clear(): void {
    this.#entries.clear();
  }

  get size(): number {
    return this.#entries.size;
  }
}

export interface ReviewCodemodeParams {
  code: string;
  config: ReviewConfig;
  callableTools: readonly CallableToolSummary[];
  codemodeSection?: string;
  classifyFn: ClassifyFn;
  resolveClassifier: ResolveClassifierFn;
  selfhostClassifyFn?: ClassifyFn;
  completeFn: CompleteRepairFn;
  resolveModel: ResolveChatModelFn;
  signal?: AbortSignal;
}

function formatNotice(params: {
  action: ReviewOutcome["action"];
  staticPasses: readonly string[];
  programPatches: readonly string[];
  repairModel?: string;
  repairReason?: string;
}): string | undefined {
  switch (params.action) {
    case "deterministic":
      return `[codemode-review] deterministic fix (${params.staticPasses.join(", ")})`;
    case "program_patch":
      return `[codemode-review] auto-patched (${params.programPatches.join(", ")})`;
    case "llm_repair":
      return `[codemode-review] auto-repaired via ${params.repairModel ?? "unknown"} (${params.repairReason ?? "repair"})`;
    default:
      return undefined;
  }
}

function buildRepairReason(
  staticIssues: readonly StaticIssue[],
  judgeRes: JudgeResult | undefined,
): string {
  if (judgeRes?.triggered) return judgeRes.route;
  if (staticIssues.length > 0) return staticIssues[0].kind;
  return "repair";
}

/**
 * Run the Step 1 codemode review pipeline:
 * Layer 0 deterministic static check -> optional JEV judge -> program patch or single repairer.
 */
export async function reviewCodemodeScript(
  params: ReviewCodemodeParams,
): Promise<ReviewOutcome> {
  const {
    code,
    config,
    callableTools,
    codemodeSection,
    classifyFn,
    resolveClassifier,
    selfhostClassifyFn,
    completeFn,
    resolveModel,
    signal,
  } = params;

  if (!config.enabled) {
    return {
      finalCode: code,
      changed: false,
      action: "pass",
      staticPasses: [],
      staticIssues: [],
      programPatches: [],
      latencyMs: 0,
    };
  }

  const startedAt = Date.now();

  // Layer 0: deterministic passes + static diagnosis.
  let currentCode = code;
  let staticPasses: string[] = [];
  let staticIssues: StaticIssue[] = [];
  let staticOk = true;
  let staticChanged = false;

  if (config.staticCheck) {
    const staticRes = runStaticCheck(code, { runPasses: true });
    currentCode = staticRes.code;
    staticPasses = staticRes.passes;
    staticIssues = staticRes.issues;
    staticOk = staticRes.ok;
    staticChanged = staticRes.changed;
  }

  const toolContext = selectToolContext({
    code: currentCode,
    callableTools,
    codemodeSection,
    contextMode: config.contextMode,
  });

  let action: ReviewOutcome["action"] = staticChanged ? "deterministic" : "pass";
  let finalCode = currentCode;
  let judgeRes: JudgeResult | undefined;
  let programPatches: string[] = [];
  let repairRes: RepairResult | undefined;

  const attemptRepair = async (): Promise<void> => {
    const repairer = config.repairers[0];
    if (!repairer) {
      action = staticChanged ? "deterministic" : "fail_open";
      finalCode = currentCode;
      return;
    }
    repairRes = await repairScript({
      code: currentCode,
      originalCode: code,
      ...(staticIssues.length > 0 ? { staticIssues } : {}),
      ...(judgeRes ? { judge: judgeRes } : {}),
      callableTools,
      repairToolContext: toolContext.repairToolContext,
      repairer,
      completeFn,
      resolveModel,
      ...(signal ? { signal } : {}),
    });
    if (repairRes.repaired) {
      action = "llm_repair";
      finalCode = repairRes.code;
    } else {
      action = staticChanged ? "deterministic" : "fail_open";
      finalCode = currentCode;
    }
  };

  if (!staticOk && config.skipJudgeOnStaticError) {
    // Skip JEV on deterministic static errors; send straight to Repairer #1.
    await attemptRepair();
  } else {
    if (config.judge.enabled) {
      judgeRes = await judgeScript({
        code: currentCode,
        callableTools,
        referencedToolDecls: toolContext.referencedDeclsForJudge,
        config: config.judge,
        classifyFn,
        resolveClassifier,
        ...(selfhostClassifyFn ? { selfhostClassifyFn } : {}),
        ...(signal ? { signal } : {}),
      });
    }

    if (!judgeRes || !judgeRes.triggered) {
      action = staticChanged ? "deterministic" : "pass";
      finalCode = currentCode;
    } else if (judgeRes.route === "unclear_intent") {
      action = staticChanged ? "deterministic" : "fail_open";
      finalCode = currentCode;
    } else if (judgeRes.route === "program_fixable") {
      const patch = tryProgramPatch(currentCode);
      if (patch.patched) {
        action = "program_patch";
        finalCode = patch.code;
        programPatches = patch.patches;
      } else {
        await attemptRepair();
      }
    } else {
      // judgeRes.route === "llm_repairable"
      await attemptRepair();
    }
  }

  const usage = combineNormalizedUsage(judgeRes?.usage, repairRes?.usage);
  const changed = finalCode !== code;
  const notice =
    changed && config.appendNoticeToResult
      ? formatNotice({
          action,
          staticPasses,
          programPatches,
          repairModel: repairRes?.modelUsed,
          repairReason: buildRepairReason(staticIssues, judgeRes),
        })
      : undefined;

  return {
    finalCode,
    changed,
    action,
    staticPasses,
    staticIssues,
    ...(judgeRes ? { judge: judgeRes } : {}),
    programPatches,
    ...(repairRes ? { repair: repairRes } : {}),
    ...(usage ? { usage } : {}),
    ...(notice ? { notice } : {}),
    latencyMs: Date.now() - startedAt,
  };
}

export type CodemodeExecResultLike = {
  content: Array<{ type: string; text?: string; [k: string]: unknown }>;
  details?: Record<string, unknown>;
  structuredContent?: unknown;
  usage?: unknown;
  isError?: boolean;
};

export interface ExecuteCodemodeWithReviewParams extends ReviewCodemodeParams {
  toolCallId: string;
  sessionId?: string;
  agentIntent?: string;
  replayController?: CallReplayController;
  executeCode: (code: string) => Promise<CodemodeExecResultLike>;
}

export type ExecuteCodemodeWithReviewOutput = {
  result: CodemodeExecResultLike;
  auditRecord?: AuditRecord;
  preOutcome?: ReviewOutcome;
  retryDecision?: RetryGuardDecision;
  retryRepair?: RepairResult;
  retryAttempted: boolean;
  retrySucceeded: boolean;
};

const MAX_ERROR_PREVIEW_CHARS = 200;

function extractErrorPreview(content: unknown): string | undefined {
  const errorText = extractResultErrorText(content);
  for (const line of errorText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) {
      return trimmed.length <= MAX_ERROR_PREVIEW_CHARS
        ? trimmed
        : `${trimmed.slice(0, MAX_ERROR_PREVIEW_CHARS - 3)}...`;
    }
  }
  return undefined;
}

function canResolveRepairer(
  repairer: RepairerConfig | undefined,
  resolveModel: ResolveChatModelFn,
): boolean {
  if (!repairer) return false;
  try {
    return Boolean(resolveModel(repairer.provider, repairer.model));
  } catch {
    return false;
  }
}

function selectPostFailureRepairer(
  config: ReviewConfig,
  preRepairAttempted: boolean,
  resolveModel: ResolveChatModelFn,
): RepairerConfig | undefined {
  const tier2 = config.repairers[1];
  if (canResolveRepairer(tier2, resolveModel)) {
    return tier2;
  }
  if (!preRepairAttempted) {
    const tier1 = config.repairers[0];
    if (canResolveRepairer(tier1, resolveModel)) {
      return tier1;
    }
  }
  return undefined;
}

function formatExecutionNotice(params: {
  preOutcome: ReviewOutcome;
  retryAttempted: boolean;
  retrySucceeded: boolean;
  retryRepairModel?: string;
  retryReplayPrefixViolation?: string;
}): string | undefined {
  const {
    preOutcome,
    retryAttempted,
    retrySucceeded,
    retryRepairModel,
    retryReplayPrefixViolation,
  } = params;
  if (retryAttempted) {
    const retryNotice = retryReplayPrefixViolation
      ? `[codemode-review] post-failure retry aborted via ${retryRepairModel ?? "unknown"} (replay prefix mismatch on ${retryReplayPrefixViolation}; returning original failure)`
      : retrySucceeded
        ? `[codemode-review] auto-repaired after runtime failure via ${retryRepairModel ?? "unknown"} (retry succeeded)`
        : `[codemode-review] attempted post-failure repair via ${retryRepairModel ?? "unknown"} (retry failed)`;
    return preOutcome.changed && preOutcome.notice
      ? `${preOutcome.notice}; ${retryNotice}`
      : retryNotice;
  }
  if (preOutcome.changed && preOutcome.notice) {
    return preOutcome.notice;
  }
  return undefined;
}

/**
 * Full Step 1 + Step 2 execution pipeline:
 * Bypass MCP startup / disabled -> pre-exec review (fail-open) -> Run #1 ->
 * optional guarded post-failure Tier-2 repair -> single Run #2 -> merged result + audit record.
 */
export async function executeCodemodeWithReview(
  params: ExecuteCodemodeWithReviewParams,
): Promise<ExecuteCodemodeWithReviewOutput> {
  const {
    toolCallId,
    sessionId,
    code,
    config,
    callableTools,
    codemodeSection,
    agentIntent,
    replayController,
    completeFn,
    resolveModel,
    signal,
    executeCode,
  } = params;

  if (toolCallId === MCP_STARTUP_TOOL_CALL_ID || !config.enabled) {
    const result = await executeCode(code);
    return { result, retryAttempted: false, retrySucceeded: false };
  }

  const startedAt = Date.now();

  let preOutcome: ReviewOutcome;
  try {
    preOutcome = await reviewCodemodeScript(params);
  } catch {
    preOutcome = {
      finalCode: code,
      changed: false,
      action: "fail_open",
      staticPasses: [],
      staticIssues: [],
      programPatches: [],
      latencyMs: Date.now() - startedAt,
    };
  }

  const run1 = await executeCode(preOutcome.finalCode);
  const llmRepairsUsed = preOutcome.repair ? 1 : 0;
  const selectedRepairer = selectPostFailureRepairer(
    config,
    Boolean(preOutcome.repair),
    resolveModel,
  );
  const hasAvailableRepairer = Boolean(selectedRepairer);

  let retryDecision: RetryGuardDecision | undefined;
  let retryRepair: RepairResult | undefined;
  let run2: CodemodeExecResultLike | undefined;
  let run2ExecError: string | undefined;
  let retryAttempted = false;
  let retrySucceeded = false;
  let retryReplayHits = 0;
  let retryReplayPrefixViolation: string | undefined;
  let finalExec: CodemodeExecResultLike = run1;

  if (run1.isError) {
    const rawCalls =
      run1.details && typeof run1.details === "object" && !Array.isArray(run1.details)
        ? (run1.details as { calls?: unknown }).calls
        : undefined;
    const replayCapability =
      replayController && Array.isArray(rawCalls)
        ? {
            available: true,
            canReplaySucceededCalls: replayController.canReplayCalls(
              rawCalls as readonly CodemodeNestedCallLike[],
            ),
          }
        : undefined;

    retryDecision = evaluateRetryGuard({
      ...(signal ? { signal } : {}),
      isError: run1.isError,
      content: run1.content,
      details: run1.details,
      callableTools,
      retryPolicy: config.retryPolicy,
      llmRepairsUsed,
      hasAvailableRepairer,
      ...(replayCapability ? { replayCapability } : {}),
    });

    if (retryDecision.allowed && selectedRepairer) {
      const retryToolContext = selectToolContext({
        code: preOutcome.finalCode,
        callableTools,
        codemodeSection,
        contextMode: config.contextMode,
      });
      const partialOutput = extractPartialOutput(run1.content);
      retryRepair = await repairScript({
        code: preOutcome.finalCode,
        originalCode: code,
        runtimeError: {
          errorText: retryDecision.errorText ?? "",
          ...(retryDecision.calls ? { calls: retryDecision.calls } : {}),
          ...(partialOutput ? { partialOutput } : {}),
          ...(agentIntent ? { agentIntent } : {}),
        },
        callableTools,
        repairToolContext: retryToolContext.repairToolContext,
        repairer: selectedRepairer,
        completeFn,
        resolveModel,
        ...(signal ? { signal } : {}),
      });
      if (retryRepair.repaired) {
        if (replayController) {
          const allowSet = new Set(config.retryPolicy.readOnlyTools);
          const readOnlyAnnotated = new Set(
            callableTools.filter((t) => t.readOnlyHint === true).map((t) => t.name),
          );
          replayController.beginReplay((toolName) =>
            isToolReadOnly(toolName, allowSet, readOnlyAnnotated),
          );
        }
        try {
          run2 = await executeCode(retryRepair.code);
        } catch (err) {
          run2ExecError = err instanceof Error ? err.message : String(err);
        }
        retryAttempted = true;
        const replayStats = replayController?.getStats();
        retryReplayHits = replayStats?.replayHits ?? 0;
        if (replayStats?.prefixViolation) {
          retryReplayPrefixViolation = replayStats.prefixViolation.name;
          retrySucceeded = false;
          finalExec = run1;
        } else if (run2ExecError !== undefined || !run2) {
          retrySucceeded = false;
          finalExec = run1;
        } else {
          retrySucceeded = !run2.isError;
          finalExec = run2;
        }
      }
    }
  }

  const combinedUsage = [
    preOutcome.usage,
    normalizeUsage(run1.usage),
    retryRepair?.usage,
    retryAttempted ? normalizeUsage(run2?.usage) : undefined,
  ].reduce<NormalizedUsage | undefined>(
    (acc, item) => combineNormalizedUsage(acc, item),
    undefined,
  );

  const existingDetails =
    finalExec.details &&
    typeof finalExec.details === "object" &&
    !Array.isArray(finalExec.details)
      ? finalExec.details
      : {};
  const changed = preOutcome.changed || retryAttempted;
  const effectiveRetryError = retryRepair?.error ?? run2ExecError;

  const mergedDetails: Record<string, unknown> = {
    ...existingDetails,
    codemodeReview: {
      action: preOutcome.action,
      changed,
      staticPasses: preOutcome.staticPasses,
      programPatches: preOutcome.programPatches,
      ...(preOutcome.judge ? { judgeRoute: preOutcome.judge.route } : {}),
      ...(preOutcome.repair?.modelUsed ? { repairModel: preOutcome.repair.modelUsed } : {}),
      ...(retryDecision
        ? {
            retryAllowed: retryDecision.allowed,
            ...(retryDecision.allowed ? {} : { retryBlockedReason: retryDecision.reason }),
          }
        : {}),
      ...(retryAttempted ? { retryAttempted: true, retrySucceeded } : {}),
      ...(retryRepair?.modelUsed ? { retryRepairModel: retryRepair.modelUsed } : {}),
      ...(effectiveRetryError ? { retryRepairError: effectiveRetryError } : {}),
      ...(retryReplayHits > 0 ? { retryReplayHits } : {}),
      ...(retryReplayPrefixViolation ? { retryReplayPrefixViolation } : {}),
    },
  };

  const notice =
    config.appendNoticeToResult && changed
      ? formatExecutionNotice({
          preOutcome,
          retryAttempted,
          retrySucceeded,
          retryRepairModel: retryRepair?.modelUsed,
          retryReplayPrefixViolation,
        })
      : undefined;

  const resultContent = notice
    ? [
        ...(Array.isArray(finalExec.content) ? finalExec.content : []),
        { type: "text", text: notice },
      ]
    : finalExec.content;

  const result: CodemodeExecResultLike = {
    ...finalExec,
    content: resultContent,
    details: mergedDetails,
    ...(combinedUsage ? { usage: combinedUsage } : {}),
  };

  const run1ErrorPreview = run1.isError ? extractErrorPreview(run1.content) : undefined;
  const run2ErrorPreview = run2?.isError ? extractErrorPreview(run2.content) : undefined;

  const auditRecord: AuditRecord = {
    ts: new Date().toISOString(),
    ...(sessionId ? { sessionId } : {}),
    toolCallId,
    action: preOutcome.action,
    changed,
    staticPasses: preOutcome.staticPasses,
    staticIssueCount: preOutcome.staticIssues.length,
    ...(preOutcome.judge
      ? {
          judgeRoute: preOutcome.judge.route,
          judgeConfidence: preOutcome.judge.confidence,
          ...(preOutcome.judge.probabilities
            ? { judgeProbabilities: preOutcome.judge.probabilities }
            : {}),
          ...(preOutcome.judge.modelUsed ? { judgeModel: preOutcome.judge.modelUsed } : {}),
          ...(preOutcome.judge.error ? { judgeError: preOutcome.judge.error } : {}),
        }
      : {}),
    programPatches: preOutcome.programPatches,
    ...(preOutcome.repair?.modelUsed ? { repairModel: preOutcome.repair.modelUsed } : {}),
    ...(preOutcome.repair?.error ? { repairError: preOutcome.repair.error } : {}),
    execIsError: Boolean(run1.isError),
    ...(run1ErrorPreview ? { execErrorPreview: run1ErrorPreview } : {}),
    retryEvaluated: Boolean(retryDecision),
    ...(retryDecision
      ? {
          retryAllowed: retryDecision.allowed,
          ...(retryDecision.allowed ? {} : { retryBlockedReason: retryDecision.reason }),
        }
      : {}),
    retryAttempted,
    ...(retryAttempted ? { retrySucceeded } : {}),
    ...(retryRepair?.modelUsed ? { retryRepairModel: retryRepair.modelUsed } : {}),
    ...(effectiveRetryError ? { retryRepairError: effectiveRetryError } : {}),
    ...(run2
      ? {
          retryExecIsError: Boolean(run2.isError),
          ...(run2ErrorPreview ? { retryExecErrorPreview: run2ErrorPreview } : {}),
        }
      : {}),
    ...(retryReplayHits > 0 ? { retryReplayHits } : {}),
    ...(retryReplayPrefixViolation ? { retryReplayPrefixViolation } : {}),
    latencyMs: Date.now() - startedAt,
  };

  return {
    result,
    auditRecord,
    preOutcome,
    ...(retryDecision ? { retryDecision } : {}),
    ...(retryRepair ? { retryRepair } : {}),
    retryAttempted,
    retrySucceeded,
  };
}
