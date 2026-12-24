import type {
  CallableToolSummary,
  JudgeConfig,
  JudgeResult,
  JudgeRoute,
  NormalizedUsage,
} from "./types.ts";

export type ClassifyResultLike = {
  stopReason: "stop" | "error" | "aborted";
  errorMessage?: string;
  answers?: Record<string, unknown>;
  model?: string;
  usage?: unknown;
};

export type ClassifyFn = (
  model: unknown,
  context: { state: Record<string, unknown>; questions: Record<string, unknown> },
  options?: { maxRetries?: number; signal?: AbortSignal }
) => Promise<ClassifyResultLike>;

export type ResolveClassifierFn = (provider: string, model: string) => unknown | undefined;

const VALID_ROUTES: ReadonlySet<string> = new Set<JudgeRoute>([
  "clean",
  "program_fixable",
  "llm_repairable",
  "unclear_intent",
]);

const SANDBOX_GLOBALS = [
  "tools",
  "ALL_TOOLS",
  "text",
  "image",
  "console",
  "exit",
  "store",
  "load",
  "api",
  "searchTools",
  "describeTool",
  "describeNamespace",
  "models",
] as const;

const DEFECT_ROUTE_QUESTION = {
  type: "choice",
  instructions:
    "Classify the QuickJS codemode script (async function body) using state.callable_tools (names and optional '?' parameter markers when schema metadata is present), state.sandbox_globals, and (when present) state.referenced_tool_decls as the authoritative TypeScript parameter types, required fields (without '?'), and return types for tools called in the script. Judge defect category and safest remediation route.",
  criteria: {
    clean:
      "Valid QuickJS codemode script: uses only valid sandbox_globals (api, searchTools, ALL_TOOLS, store, load, text, image, console, exit, models) and tools.<name>(args) matching the authoritative parameter keys, required fields, and return types in state.referenced_tool_decls (or parameter names in state.callable_tools); awaits async tool calls before using results; properly escapes \\${VAR} or \\` in template literals; outputs via return/text/image/console OR intentionally writes/edits files; valid leading // @options.",
    program_fixable:
      "Almost valid script with a simple mechanical defect: an unescaped ALL_CAPS shell variable like ${PIPESTATUS[0]} or ${HOME} inside a JS template literal, OR a read-only script ending in a top-level const/let assignment with no return/text()/image()/console/exit() call.",
    llm_repairable:
      "Bug requiring semantic JS rewrite: calling an unknown tool name not in callable_tools, missing a required argument key (no '?') or passing an argument key not listed in that tool's authoritative declaration (e.g., file_path instead of path, cmd instead of command, glob instead of include), missing await before calling string/object methods (.split, .trim, JSON.parse) on a Promise returned by tools.*(), misusing a tool's return type (e.g., treating a Promise<{ output, exit_code }> object directly as a string or wrong union variant), TypeError/ReferenceError risk, or QuickJS-banned Node API misuse.",
    unclear_intent:
      "Incomplete stub, TODO comment with missing target, undefined/empty placeholder path like \"<FILL_IN_PATH>\", or ambiguous intent where automatic rewriting risks changing semantics.",
  },
} as const;

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Combine an optional caller signal with a per-attempt timeout signal. */
export function createCombinedSignal(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number
): { signal?: AbortSignal; cleanup: () => void } {
  if (!(timeoutMs > 0) || typeof AbortSignal === "undefined") {
    return { signal: callerSignal, cleanup: () => {} };
  }

  const hasTimeout = typeof AbortSignal.timeout === "function";
  if (!callerSignal) {
    if (hasTimeout) {
      return { signal: AbortSignal.timeout(timeoutMs), cleanup: () => {} };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    return { signal: controller.signal, cleanup: () => clearTimeout(timer) };
  }

  if (hasTimeout && typeof AbortSignal.any === "function") {
    return {
      signal: AbortSignal.any([callerSignal, AbortSignal.timeout(timeoutMs)]),
      cleanup: () => {},
    };
  }

  const controller = new AbortController();
  const onCallerAbort = () => controller.abort(callerSignal.reason);
  if (callerSignal.aborted) {
    onCallerAbort();
    return { signal: controller.signal, cleanup: () => {} };
  }
  callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
  }, timeoutMs);
  if (typeof timer.unref === "function") timer.unref();
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal.removeEventListener("abort", onCallerAbort);
    },
  };
}

/**
 * Normalize Pi or partial usage objects into NormalizedUsage.
 * Returns undefined if no finite numeric fields are present.
 */
export function normalizeUsage(raw: unknown): NormalizedUsage | undefined {
  if (!isPlainRecord(raw)) return undefined;

  const input = finiteNumber(raw.input) ?? finiteNumber(raw.input_tokens);
  const output = finiteNumber(raw.output) ?? finiteNumber(raw.output_tokens);
  const cacheRead = finiteNumber(raw.cacheRead);
  const cacheWrite = finiteNumber(raw.cacheWrite);
  const totalTokens = finiteNumber(raw.totalTokens);

  const rawCost = isPlainRecord(raw.cost) ? raw.cost : undefined;
  const costInput = rawCost ? finiteNumber(rawCost.input) : undefined;
  const costOutput = rawCost ? finiteNumber(rawCost.output) : undefined;
  const costCacheRead = rawCost ? finiteNumber(rawCost.cacheRead) : undefined;
  const costCacheWrite = rawCost ? finiteNumber(rawCost.cacheWrite) : undefined;
  const costTotal = rawCost ? finiteNumber(rawCost.total) : undefined;

  const hasAny =
    input !== undefined ||
    output !== undefined ||
    cacheRead !== undefined ||
    cacheWrite !== undefined ||
    totalTokens !== undefined ||
    costInput !== undefined ||
    costOutput !== undefined ||
    costCacheRead !== undefined ||
    costCacheWrite !== undefined ||
    costTotal !== undefined;

  if (!hasAny) return undefined;

  const normInput = input ?? 0;
  const normOutput = output ?? 0;
  const normCacheRead = cacheRead ?? 0;
  const normCacheWrite = cacheWrite ?? 0;
  const normCostInput = costInput ?? 0;
  const normCostOutput = costOutput ?? 0;
  const normCostCacheRead = costCacheRead ?? 0;
  const normCostCacheWrite = costCacheWrite ?? 0;

  return {
    input: normInput,
    output: normOutput,
    cacheRead: normCacheRead,
    cacheWrite: normCacheWrite,
    totalTokens:
      totalTokens ?? normInput + normOutput + normCacheRead + normCacheWrite,
    cost: {
      input: normCostInput,
      output: normCostOutput,
      cacheRead: normCostCacheRead,
      cacheWrite: normCostCacheWrite,
      total:
        costTotal ??
        normCostInput + normCostOutput + normCostCacheRead + normCostCacheWrite,
    },
  };
}

/** Combine two NormalizedUsage objects without mutating either input. */
export function combineNormalizedUsage(
  a?: NormalizedUsage,
  b?: NormalizedUsage
): NormalizedUsage | undefined {
  if (!a && !b) return undefined;
  if (!a && b) return { ...b, cost: { ...b.cost } };
  if (a && !b) return { ...a, cost: { ...a.cost } };
  const first = a!;
  const second = b!;
  return {
    input: first.input + second.input,
    output: first.output + second.output,
    cacheRead: first.cacheRead + second.cacheRead,
    cacheWrite: first.cacheWrite + second.cacheWrite,
    totalTokens: first.totalTokens + second.totalTokens,
    cost: {
      input: first.cost.input + second.cost.input,
      output: first.cost.output + second.cost.output,
      cacheRead: first.cost.cacheRead + second.cost.cacheRead,
      cacheWrite: first.cost.cacheWrite + second.cost.cacheWrite,
      total: first.cost.total + second.cost.total,
    },
  };
}

type ParsedDefectAnswer = {
  route: JudgeRoute;
  confidence: number;
  probabilities?: Record<string, number>;
};

function parseDefectAnswer(answers: unknown): ParsedDefectAnswer | undefined {
  if (!isPlainRecord(answers)) return undefined;
  const answer = answers.defect_route;
  if (!isPlainRecord(answer)) return undefined;
  if (answer.type !== undefined && answer.type !== "choice") return undefined;

  const choice = answer.choice;
  if (typeof choice !== "string" || !VALID_ROUTES.has(choice)) return undefined;

  const confidence = finiteNumber(answer.confidence);
  if (confidence === undefined) return undefined;

  let probabilities: Record<string, number> | undefined;
  if (answer.probabilities !== undefined) {
    if (!isPlainRecord(answer.probabilities)) return undefined;
    const parsed: Record<string, number> = {};
    for (const [key, value] of Object.entries(answer.probabilities)) {
      const num = finiteNumber(value);
      if (num === undefined) return undefined;
      parsed[key] = num;
    }
    probabilities = parsed;
  }

  return {
    route: choice as JudgeRoute,
    confidence,
    probabilities,
  };
}

function formatCallableToolForJudge(tool: CallableToolSummary): string {
  if (!tool.paramKeys || tool.paramKeys.length === 0) return tool.name;
  const required = isPlainRecord(tool.parameters)
    ? new Set(
        Array.isArray(tool.parameters.required)
          ? tool.parameters.required.filter((item): item is string => typeof item === "string")
          : [],
      )
    : undefined;
  const formattedKeys = required
    ? tool.paramKeys.map((key) => (required.has(key) ? key : `${key}?`))
    : tool.paramKeys;
  return `${tool.name}(${formattedKeys.join(",")})`;
}

/**
 * Evaluate a codemode script via configured judge transport ("auto" | "selfhost" | "builtin").
 * Fail-open: never throws; returns clean/untriggered on exhaustion or error.
 */
export async function judgeScript(params: {
  code: string;
  callableTools: readonly CallableToolSummary[];
  referencedToolDecls?: readonly string[];
  config: JudgeConfig;
  classifyFn: ClassifyFn;
  resolveClassifier: ResolveClassifierFn;
  selfhostClassifyFn?: ClassifyFn;
  signal?: AbortSignal;
}): Promise<JudgeResult> {
  const start = Date.now();
  const {
    code,
    callableTools,
    referencedToolDecls,
    config,
    classifyFn,
    resolveClassifier,
    selfhostClassifyFn,
    signal,
  } = params;

  const maxCodeChars = config.maxCodeChars;
  const truncatedCode =
    maxCodeChars > 0 && code.length > maxCodeChars ? code.slice(0, maxCodeChars) : code;

  const state: Record<string, unknown> = {
    code: truncatedCode,
    callable_tools: callableTools.map(formatCallableToolForJudge),
    sandbox_globals: SANDBOX_GLOBALS,
    ...(referencedToolDecls && referencedToolDecls.length > 0
      ? { referenced_tool_decls: referencedToolDecls }
      : {}),
  };
  const questions: Record<string, unknown> = {
    defect_route: DEFECT_ROUTE_QUESTION,
  };

  const transport = config.transport ?? "builtin";
  const errors: string[] = [];

  const runSelfhost = async (): Promise<JudgeResult | undefined> => {
    if (!selfhostClassifyFn) {
      errors.push("selfhost: classifier transport not available");
      return undefined;
    }
    if (signal?.aborted) {
      errors.push("selfhost: aborted by caller signal");
      return undefined;
    }

    const combined = createCombinedSignal(signal, config.timeoutMs);
    let result: ClassifyResultLike;
    try {
      result = await selfhostClassifyFn(
        null,
        { state, questions },
        { maxRetries: 0, ...(combined.signal ? { signal: combined.signal } : {}) }
      );
    } catch (err) {
      errors.push(`selfhost: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    } finally {
      combined.cleanup();
    }

    if (!result || result.stopReason !== "stop") {
      const reason =
        result?.errorMessage || (result ? `stopReason ${result.stopReason}` : "no result");
      errors.push(`selfhost: ${reason}`);
      return undefined;
    }

    const parsed = parseDefectAnswer(result.answers);
    if (!parsed) {
      errors.push("selfhost: invalid defect_route answer");
      return undefined;
    }

    const usage = normalizeUsage(result.usage);
    const triggered = parsed.route !== "clean" && parsed.confidence >= config.threshold;
    const modelUsed =
      typeof result.model === "string" && result.model.trim() !== ""
        ? result.model.trim()
        : "selfhost/jev";

    return {
      route: parsed.route,
      confidence: parsed.confidence,
      ...(parsed.probabilities ? { probabilities: parsed.probabilities } : {}),
      triggered,
      modelUsed,
      ...(usage ? { usage } : {}),
      latencyMs: Date.now() - start,
    };
  };

  if (transport === "selfhost" || transport === "auto") {
    const selfhostResult = await runSelfhost();
    if (selfhostResult) return selfhostResult;
    if (transport === "selfhost") {
      return {
        route: "clean",
        confidence: 0,
        triggered: false,
        latencyMs: Date.now() - start,
        error: errors.join("; ") || "selfhost judge failed",
      };
    }
  }

  if (!config.chain.length) {
    errors.push("judge chain is empty");
    return {
      route: "clean",
      confidence: 0,
      triggered: false,
      latencyMs: Date.now() - start,
      error: errors.join("; "),
    };
  }

  let lastError = "judge chain exhausted";

  for (const entry of config.chain) {
    if (signal?.aborted) {
      lastError = "aborted by caller signal";
      break;
    }

    const entryLabel = `${entry.provider}/${entry.model}`;
    let resolvedModel: unknown;
    try {
      resolvedModel = resolveClassifier(entry.provider, entry.model);
    } catch (err) {
      lastError = `${entryLabel}: ${err instanceof Error ? err.message : String(err)}`;
      continue;
    }

    if (!resolvedModel) {
      lastError = `${entryLabel}: classifier model not found`;
      continue;
    }

    const combined = createCombinedSignal(signal, config.timeoutMs);
    let result: ClassifyResultLike;
    try {
      result = await classifyFn(
        resolvedModel,
        { state, questions },
        { maxRetries: 0, ...(combined.signal ? { signal: combined.signal } : {}) }
      );
    } catch (err) {
      lastError = `${entryLabel}: ${err instanceof Error ? err.message : String(err)}`;
      continue;
    } finally {
      combined.cleanup();
    }

    if (!result || result.stopReason !== "stop") {
      const reason =
        result?.errorMessage || (result ? `stopReason ${result.stopReason}` : "no result");
      lastError = `${entryLabel}: ${reason}`;
      continue;
    }

    const parsed = parseDefectAnswer(result.answers);
    if (!parsed) {
      lastError = `${entryLabel}: invalid defect_route answer`;
      continue;
    }

    const usage = normalizeUsage(result.usage);
    const triggered = parsed.route !== "clean" && parsed.confidence >= config.threshold;

    return {
      route: parsed.route,
      confidence: parsed.confidence,
      ...(parsed.probabilities ? { probabilities: parsed.probabilities } : {}),
      triggered,
      modelUsed: entryLabel,
      ...(usage ? { usage } : {}),
      latencyMs: Date.now() - start,
    };
  }

  errors.push(lastError);
  return {
    route: "clean",
    confidence: 0,
    triggered: false,
    latencyMs: Date.now() - start,
    error: errors.join("; "),
  };
}
