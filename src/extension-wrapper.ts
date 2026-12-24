// Wrapped codemode review extension logic (Step 2), decoupled from the Pi package import
// so Proxy forwarding, bypass rules, originalExecuteCalled safety, and status formatting
// can be unit-tested directly under `node --test`.
import { loadConfig, resolveConfigPath } from "./config.ts";
import { appendAuditRecord, readRecentAuditRecords } from "./audit.ts";
import type { ClassifyFn } from "./judge.ts";
import type { CompleteRepairFn } from "./repair.ts";
import { createSelfhostClassifyFn, isSelfhostAvailable } from "./selfhost-jev.ts";
import {
  extractAgentIntentFromBranch,
  extractCodemodeSectionFromBranch,
} from "./codemode-context.ts";
import { createCallReplaySession, type ExecuteToolFn } from "./call-replay.ts";
import {
  executeCodemodeWithReview,
  MCP_STARTUP_TOOL_CALL_ID,
  type CodemodeExecResultLike,
} from "./pipeline.ts";
import type { CallableToolSummary } from "./types.ts";

export interface ExtensionToolLike {
  name: string;
  description?: string;
  exposure?: string;
  parameters?: unknown;
  outputSchema?: unknown;
  promptGuidelines?: unknown;
  annotations?: { readOnlyHint?: unknown };
  execute: (
    toolCallId: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: ExtensionContextLike,
  ) => Promise<unknown>;
  [k: string]: unknown;
}

export interface ExtensionContextLike {
  tools?: ExtensionToolLike[];
  executeTool?: ExecuteToolFn;
  modelRegistry: {
    classify: (model: unknown, context: unknown, options?: unknown) => Promise<never> | Promise<unknown>;
    findOfType: (type: string, provider: string, model: string) => unknown;
    find: (provider: string, model: string) => unknown;
    streamSimple: (model: unknown, context: unknown, options?: unknown) => { result: () => Promise<unknown> };
  };
  sessionManager?: {
    getSessionId?: () => string;
    getBranch?: () => unknown[];
  };
  ui?: {
    notify?: (message: string, level: "info" | "warning" | "error") => void;
  };
}

export interface ExtensionApiLike {
  getAllTools?: () => ExtensionToolLike[];
  getActiveTools?: () => string[];
  registerTool: (tool: ExtensionToolLike) => unknown;
  registerCommand: (
    name: string,
    spec: {
      description: string;
      handler: (args: string, ctx: ExtensionContextLike) => Promise<void>;
    },
  ) => unknown;
  [k: string]: unknown;
}

export type CodemodeExtensionFactory<TApi extends ExtensionApiLike = ExtensionApiLike> = (
  pi: TApi,
) => void;

const MAX_TOOL_DESC_CHARS = 120;

function truncateOneLine(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return collapsed.slice(0, Math.max(0, maxChars - 3)) + "...";
}

function summarizeToolForReview(
  tool: ExtensionToolLike,
  meta?: ExtensionToolLike,
): CallableToolSummary {
  const descriptionSource =
    typeof meta?.description === "string" && meta.description.trim() !== ""
      ? meta.description
      : tool.description;
  const desc =
    typeof descriptionSource === "string" && descriptionSource.trim() !== ""
      ? truncateOneLine(descriptionSource, MAX_TOOL_DESC_CHARS)
      : undefined;
  const rawParams = meta?.parameters ?? tool.parameters;
  const parameters =
    rawParams && typeof rawParams === "object" && !Array.isArray(rawParams)
      ? (rawParams as Record<string, unknown>)
      : undefined;
  const props = parameters ? parameters.properties : undefined;
  const paramKeys =
    props && typeof props === "object" && !Array.isArray(props)
      ? Object.keys(props as Record<string, unknown>)
      : undefined;
  const rawOutputSchema = meta?.outputSchema ?? tool.outputSchema;
  const outputSchema =
    rawOutputSchema && typeof rawOutputSchema === "object" && !Array.isArray(rawOutputSchema)
      ? (rawOutputSchema as Record<string, unknown>)
      : undefined;
  const rawGuidelines = meta?.promptGuidelines ?? tool.promptGuidelines;
  const promptGuidelines = Array.isArray(rawGuidelines)
    ? rawGuidelines.filter((g): g is string => typeof g === "string")
    : undefined;
  const readOnlyHint =
    meta?.annotations?.readOnlyHint === true || tool.annotations?.readOnlyHint === true;
  return {
    name: tool.name,
    ...(desc ? { description: desc } : {}),
    ...(paramKeys && paramKeys.length > 0 ? { paramKeys } : {}),
    ...(parameters ? { parameters } : {}),
    ...(outputSchema ? { outputSchema } : {}),
    ...(promptGuidelines && promptGuidelines.length > 0 ? { promptGuidelines } : {}),
    ...(readOnlyHint ? { readOnlyHint: true } : {}),
  };
}

function collectCallableTools(
  pi: ExtensionApiLike,
  ctx?: ExtensionContextLike,
): CallableToolSummary[] {
  try {
    const allTools = Array.isArray(pi.getAllTools?.()) ? pi.getAllTools!() : [];
    const allToolsMap = new Map<string, ExtensionToolLike>();
    for (const tool of allTools) {
      if (tool && typeof tool.name === "string") {
        allToolsMap.set(tool.name, tool);
      }
    }

    // Primary path (Pi 1.11.0 runtime): ctx.tools is the exact callable set.
    if (ctx && Array.isArray(ctx.tools)) {
      const summaries: CallableToolSummary[] = [];
      for (const tool of ctx.tools) {
        if (!tool || tool.name === "codemode") continue;
        summaries.push(summarizeToolForReview(tool, allToolsMap.get(tool.name)));
      }
      return summaries;
    }

    // Fallback when ctx.tools is absent: mirror Pi's _getCallableTools() exposure filter.
    const activeList = pi.getActiveTools?.();
    const activeSet = Array.isArray(activeList) ? new Set(activeList) : undefined;
    const summaries: CallableToolSummary[] = [];
    for (const tool of allTools) {
      if (!tool || tool.name === "codemode") continue;
      if (tool.exposure === "hidden" || tool.exposure === "model-only") continue;
      if (activeSet) {
        const isCallable =
          tool.exposure === "codemode" ||
          tool.exposure === "deferred" ||
          ((tool.exposure === "direct" || tool.exposure === undefined) && activeSet.has(tool.name));
        if (!isCallable) continue;
      }
      summaries.push(summarizeToolForReview(tool));
    }
    return summaries;
  } catch {
    return [];
  }
}

function safeSessionId(ctx: ExtensionContextLike): string | undefined {
  try {
    const id = ctx.sessionManager?.getSessionId?.();
    return typeof id === "string" && id !== "" ? id : undefined;
  } catch {
    return undefined;
  }
}

function formatStatusReport(ctx: ExtensionContextLike): string {
  const configPath = resolveConfigPath();
  const config = loadConfig(configPath);
  const lines: string[] = [
    `codemode-review status`,
    `config: ${config.configPath ?? configPath}`,
    `enabled: ${config.enabled} | staticCheck: ${config.staticCheck} | skipJudgeOnStaticError: ${config.skipJudgeOnStaticError} | contextMode: ${config.contextMode} | appendNotice: ${config.appendNoticeToResult}`,
    `judge: enabled=${config.judge.enabled}, transport=${config.judge.transport}, threshold=${config.judge.threshold}, timeoutMs=${config.judge.timeoutMs}`,
    `retryPolicy: enabled=${config.retryPolicy.enabled}, allowReadOnlyRetry=${config.retryPolicy.allowReadOnlyRetry}, maxTotalLlmRepairs=${config.retryPolicy.maxTotalLlmRepairs}, readOnlyTools=${config.retryPolicy.readOnlyTools.length}`,
  ];

  const selfhostOk = isSelfhostAvailable({
    clientPath: config.judge.selfhostClientPath,
    upstreamsPath: config.judge.selfhostUpstreamsPath,
  });
  lines.push(
    `  - selfhost (${config.judge.selfhostClientPath ?? "unset"} | ${config.judge.selfhostUpstreamsPath ?? "unset"}): ${selfhostOk ? "available" : "unavailable"}`,
  );

  for (const entry of config.judge.chain) {
    let available = false;
    try {
      available = ctx.modelRegistry.findOfType("classifier", entry.provider, entry.model) !== undefined;
    } catch {
      available = false;
    }
    lines.push(`  - classifier ${entry.provider}/${entry.model}: ${available ? "available" : "unavailable"}`);
  }

  lines.push(`repairers (${config.repairers.length}):`);
  config.repairers.forEach((entry, idx) => {
    let available = false;
    try {
      available = ctx.modelRegistry.find(entry.provider, entry.model) !== undefined;
    } catch {
      available = false;
    }
    const label = idx === 0 ? "tier-1 / pre-exec" : "tier-2 / post-failure";
    lines.push(
      `  - [${label}] ${entry.provider}/${entry.model} (reasoning=${entry.reasoning ?? "default"}, timeoutMs=${entry.timeoutMs}): ${available ? "available" : "unavailable"}`,
    );
  });

  const recent = readRecentAuditRecords(config.auditLog, 5);
  lines.push(`auditLog: ${config.auditLog} (last ${recent.length})`);
  if (recent.length === 0) {
    lines.push("  (no audit records)");
  } else {
    for (const rec of recent) {
      const retrySummary = rec.retryAttempted
        ? `retry=${rec.retrySucceeded ? "ok" : "failed"}`
        : rec.retryEvaluated && rec.retryAllowed === false && rec.retryBlockedReason
          ? `retry=blocked(${rec.retryBlockedReason})`
          : rec.retryRepairError
            ? `retryErr=${truncateOneLine(rec.retryRepairError, 60)}`
            : null;
      const parts = [
        rec.ts,
        rec.action,
        rec.changed ? "changed" : "unchanged",
        rec.judgeRoute ? `judge=${rec.judgeRoute}` : null,
        rec.judgeModel ? `judgeModel=${rec.judgeModel}` : null,
        rec.judgeError ? `judgeErr=${truncateOneLine(rec.judgeError, 60)}` : null,
        rec.repairModel ? `repair=${rec.repairModel}` : null,
        rec.execIsError ? "exec=error" : rec.execIsError === false ? "exec=ok" : null,
        retrySummary,
        rec.retryReplayHits ? `replayHits=${rec.retryReplayHits}` : null,
        rec.retryReplayPrefixViolation ? `replayErr=${rec.retryReplayPrefixViolation}` : null,
        `${rec.latencyMs}ms`,
      ].filter(Boolean);
      lines.push(`  - ${parts.join(" | ")}`);
    }
  }

  return lines.join("\n");
}

/**
 * Wrap the base codemode extension via a Proxy over ExtensionAPI so `codemode.execute()`
 * runs through pre-exec review, guarded post-failure retry, and audit logging atomically.
 */
export function registerCodemodeReview<TApi extends ExtensionApiLike>(
  pi: TApi,
  createBaseExtension: () => CodemodeExtensionFactory<TApi>,
): void {
  const createWrappedExecute = (
    originalExecute: ExtensionToolLike["execute"],
  ): ExtensionToolLike["execute"] => {
    return async (toolCallId, params, signal, onUpdate, ctx) => {
      const paramObj =
        params && typeof params === "object" && !Array.isArray(params)
          ? (params as Record<string, unknown>)
          : undefined;
      const code =
        paramObj && typeof paramObj.code === "string" ? paramObj.code : undefined;

      if (code === undefined || toolCallId === MCP_STARTUP_TOOL_CALL_ID) {
        return await originalExecute(toolCallId, params, signal, onUpdate, ctx);
      }

      let originalExecuteCalled = false;
      try {
        const config = loadConfig();
        if (!config.enabled) {
          originalExecuteCalled = true;
          return await originalExecute(toolCallId, params, signal, onUpdate, ctx);
        }

        const callableTools = collectCallableTools(pi, ctx);

        const replaySession =
          typeof ctx.executeTool === "function"
            ? createCallReplaySession(ctx.executeTool.bind(ctx))
            : undefined;
        const execCtx = replaySession
          ? (() => {
              const descriptors = Object.getOwnPropertyDescriptors(ctx);
              descriptors.executeTool = {
                value: replaySession.executeTool,
                writable: true,
                configurable: true,
                enumerable: descriptors.executeTool?.enumerable ?? false,
              };
              return Object.create(
                Object.getPrototypeOf(ctx),
                descriptors,
              ) as ExtensionContextLike;
            })()
          : ctx;

        const classifyFn: ClassifyFn = (model, context, options) =>
          ctx.modelRegistry.classify(model, context, options) as ReturnType<ClassifyFn>;

        const resolveClassifier = (provider: string, model: string) =>
          ctx.modelRegistry.findOfType("classifier", provider, model);

        const resolveModel = (provider: string, model: string) =>
          ctx.modelRegistry.find(provider, model);

        const completeFn: CompleteRepairFn = async (model, context, options) => {
          const stream = ctx.modelRegistry.streamSimple(model, context, options);
          return (await stream.result()) as Awaited<ReturnType<CompleteRepairFn>>;
        };

        const selfhostClassifyFn =
          config.judge.transport !== "builtin" &&
          config.judge.selfhostClientPath &&
          config.judge.selfhostUpstreamsPath &&
          isSelfhostAvailable({
            clientPath: config.judge.selfhostClientPath,
            upstreamsPath: config.judge.selfhostUpstreamsPath,
          })
            ? createSelfhostClassifyFn({
                clientPath: config.judge.selfhostClientPath,
                upstreamsPath: config.judge.selfhostUpstreamsPath,
              })
            : undefined;

        let codemodeSection: string | undefined;
        let agentIntent: string | undefined;
        try {
          const branch = ctx.sessionManager?.getBranch?.();
          if (Array.isArray(branch)) {
            codemodeSection = extractCodemodeSectionFromBranch(branch);
            agentIntent = extractAgentIntentFromBranch(branch, toolCallId);
          }
        } catch {
          codemodeSection = undefined;
          agentIntent = undefined;
        }

        const sessionId = safeSessionId(ctx);
        const out = await executeCodemodeWithReview({
          toolCallId,
          ...(sessionId ? { sessionId } : {}),
          code,
          config,
          callableTools,
          ...(codemodeSection ? { codemodeSection } : {}),
          ...(agentIntent ? { agentIntent } : {}),
          ...(replaySession ? { replayController: replaySession } : {}),
          classifyFn,
          resolveClassifier,
          ...(selfhostClassifyFn ? { selfhostClassifyFn } : {}),
          completeFn,
          resolveModel,
          ...(signal ? { signal } : {}),
          executeCode: (nextCode) => {
            originalExecuteCalled = true;
            return originalExecute(
              toolCallId,
              { ...(paramObj ?? {}), code: nextCode },
              signal,
              onUpdate,
              execCtx,
            ) as Promise<CodemodeExecResultLike>;
          },
        });

        if (out.auditRecord) {
          try {
            appendAuditRecord(config.auditLog, out.auditRecord);
          } catch {
            // Fail-open: never block or fail tool execution on audit errors.
          }
        }

        return out.result;
      } catch (err) {
        if (!originalExecuteCalled) {
          return await originalExecute(toolCallId, params, signal, onUpdate, ctx);
        }
        throw err;
      }
    };
  };

  const wrappedPi = new Proxy(pi, {
    get(target, prop) {
      if (prop === "registerTool") {
        return (tool: ExtensionToolLike) => {
          if (tool && tool.name === "codemode" && typeof tool.execute === "function") {
            const originalExecute = tool.execute.bind(tool);
            return target.registerTool({
              ...tool,
              execute: createWrappedExecute(originalExecute),
            });
          }
          return target.registerTool(tool);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  createBaseExtension()(wrappedPi);

  pi.registerCommand("codemode-review-status", {
    description: "Show codemode-review config, model availability, and recent audit entries",
    handler: async (_args, ctx) => {
      try {
        const report = formatStatusReport(ctx);
        if (ctx.ui && typeof ctx.ui.notify === "function") {
          ctx.ui.notify(report, "info");
        } else {
          console.log(report);
        }
      } catch (err) {
        const msg = `codemode-review status failed: ${String(err)}`;
        if (ctx.ui && typeof ctx.ui.notify === "function") {
          ctx.ui.notify(msg, "error");
        } else {
          console.error(msg);
        }
      }
    },
  });
}
