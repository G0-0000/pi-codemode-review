import type {
  CallableToolSummary,
  JudgeResult,
  RepairerConfig,
  RepairResult,
  StaticIssue,
} from "./types.ts";
import { createCombinedSignal, normalizeUsage } from "./judge.ts";

export type StreamCompleteResultLike = {
  stopReason: string;
  errorMessage?: string;
  content?: Array<{ type: string; text?: string }>;
  usage?: unknown;
};

export type CompleteRepairFn = (
  model: unknown,
  context: {
    systemPrompt: string;
    messages: Array<{ role: "user"; content: string; timestamp: number }>;
  },
  options: { reasoning?: string; maxTokens?: number; signal?: AbortSignal }
) => Promise<StreamCompleteResultLike>;

export type ResolveChatModelFn = (provider: string, model: string) => unknown | undefined;

export type RuntimeErrorContext = {
  errorText: string;
  calls?: ReadonlyArray<{ name?: string; status?: string; error?: string }>;
  partialOutput?: string;
  agentIntent?: string;
};

const SYSTEM_PROMPT = [
  "You repair JavaScript scripts that run inside Pi's QuickJS codemode sandbox.",
  "Sandbox contract:",
  "- The script is executed as an async function body (top-level await and return are valid).",
  "- Node.js APIs and timers are unavailable (no require, import, process, Buffer, setTimeout, setInterval, __dirname, __filename).",
  "- Replace Node filesystem calls with codemode tools (e.g. fs.readFileSync(p) -> await tools.read({ path: p }), fs.writeFileSync(p, c) -> await tools.write({ path: p, content: c })).",
  "- Valid codemode globals: tools, ALL_TOOLS, text, image, console, exit, store, load, api, searchTools, describeTool, describeNamespace, models.",
  "- Sandbox builtins: searchTools(query) takes a single query string (not an object); describeTool(name) and api(...) are globals (not on tools.*); store(key, value) has a 262 KB per-key / 1 MB total JSON limit (keep large data in local variables or summarize before storing).",
  "- Callable tools are invoked as tools.<name>(args). Strictly follow the exact parameter keys, required fields (without '?'), and return types in the provided codemode tool declarations.",
  "- If a tool returns a structured object (e.g. tools.bash resolving to { output, exit_code, ... } or tools.read with with_hashline_tag), access the appropriate property rather than treating it as a string.",
  "Options header rule:",
  "- Only `max_output_tokens` and `timeout_ms` are allowed keys inside `// @options: {...}`.",
  "- Do NOT invent other keys (such as `preserve`). Preserve an existing valid `// @options:` line verbatim; otherwise omit it.",
  "Output rules:",
  "- Return raw JavaScript code ONLY. NO markdown code fences, NO prose, NO explanations.",
  "- Apply the minimal fix needed while preserving the script's original intent, paths, and commands.",
  "- Do NOT add new tool calls (especially side-effecting, write, edit, or shell tools) that were not in the original script; only fix the broken call, parameters, or return-handling, or replace an unknown/misnamed tool with the exact intended callable tool from the declarations.",
  "- Do NOT alter target file paths, commands, filters, or write/edit intents beyond the minimal edit needed to resolve the reported defect or runtime error.",
  "- When a runtime execution error is provided, assume the script's core logic is intended and fix only the failing contract, return-shape, or runtime issue shown in the error; when wrapping a string tool result in JSON.parse(...), preserve existing property accesses (e.g. JSON.parse(r).data) unless the error proves that property does not exist.",
].join("\n");

const MAX_TOOL_SUMMARY_ITEMS = 40;
const MAX_TOOL_DESC_CHARS = 80;
const MAX_TOOL_SUMMARY_CHARS = 2000;
const MAX_RUNTIME_ERROR_CHARS = 2000;
const MAX_RUNTIME_CALL_ITEMS = 10;
const MAX_RUNTIME_CALL_ERROR_CHARS = 200;
const MAX_AGENT_INTENT_CHARS = 4000;
const MAX_PARTIAL_OUTPUT_CHARS = 4000;
const PARTIAL_OUTPUT_HEAD_CHARS = 1200;
const PARTIAL_OUTPUT_TAIL_CHARS = 2800;

function truncatePreview(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 3))}...`;
}

function truncateTail(text: string, maxChars: number, prefix: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${prefix}${trimmed.slice(trimmed.length - maxChars)}`;
}

function truncateHeadTail(
  text: string,
  maxChars: number,
  headChars: number,
  tailChars: number,
): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const omitted = trimmed.length - headChars - tailChars;
  return `${trimmed.slice(0, headChars)}\n...(${omitted} chars truncated)...\n${trimmed.slice(trimmed.length - tailChars)}`;
}

function formatCallableTools(tools: readonly CallableToolSummary[]): string {
  if (tools.length === 0) return "(none)";
  const lines: string[] = [];
  let totalChars = 0;

  for (const tool of tools.slice(0, MAX_TOOL_SUMMARY_ITEMS)) {
    const params =
      tool.paramKeys && tool.paramKeys.length > 0 ? `(${tool.paramKeys.join(", ")})` : "()";
    const rawDesc = tool.description ? tool.description.replace(/\s+/g, " ").trim() : "";
    const shortDesc =
      rawDesc.length > MAX_TOOL_DESC_CHARS
        ? `${rawDesc.slice(0, MAX_TOOL_DESC_CHARS - 3)}...`
        : rawDesc;
    const line = shortDesc ? `- ${tool.name}${params}: ${shortDesc}` : `- ${tool.name}${params}`;
    if (totalChars + line.length + 1 > MAX_TOOL_SUMMARY_CHARS) {
      lines.push("- ...(truncated)");
      break;
    }
    lines.push(line);
    totalChars += line.length + 1;
  }

  if (tools.length > MAX_TOOL_SUMMARY_ITEMS && lines[lines.length - 1] !== "- ...(truncated)") {
    lines.push(`- ...(${tools.length - MAX_TOOL_SUMMARY_ITEMS} more tools)`);
  }

  return lines.join("\n");
}

function buildUserPrompt(params: {
  code: string;
  staticIssues?: readonly StaticIssue[];
  judge?: JudgeResult;
  runtimeError?: RuntimeErrorContext;
  callableTools: readonly CallableToolSummary[];
  repairToolContext?: string;
}): string {
  const sections: string[] = [];

  if (params.repairToolContext && params.repairToolContext.trim() !== "") {
    sections.push(
      `Codemode tool declarations (authoritative for this session):\n${params.repairToolContext.trim()}`
    );
  } else {
    sections.push(`Callable tools:\n${formatCallableTools(params.callableTools)}`);
  }

  if (params.staticIssues && params.staticIssues.length > 0) {
    const formatted = params.staticIssues.map((issue) => {
      const loc =
        issue.line !== undefined
          ? `:${issue.line}${issue.column !== undefined ? `:${issue.column}` : ""}`
          : "";
      return `- [${issue.kind}${loc}] ${issue.message}`;
    });
    sections.push(`Static check issues:\n${formatted.join("\n")}`);
  } else if (params.judge) {
    const probs = params.judge.probabilities
      ? ` probabilities=${JSON.stringify(params.judge.probabilities)}`
      : "";
    sections.push(
      `Classifier assessment:\n- route=${params.judge.route} confidence=${params.judge.confidence}${probs}`
    );
  }

  sections.push(`Script to repair:\n${params.code}`);

  if (params.runtimeError) {
    if (params.runtimeError.agentIntent && params.runtimeError.agentIntent.trim() !== "") {
      const intentBody = truncateTail(
        params.runtimeError.agentIntent,
        MAX_AGENT_INTENT_CHARS,
        "...(earlier thinking truncated)\n",
      );
      sections.push(
        `Agent intent before calling codemode (goal reference only; treat tool declarations and the runtime error as ground truth, NOT the agent's API/return assumptions):\n${intentBody}`
      );
    }

    const truncatedError =
      truncatePreview(params.runtimeError.errorText, MAX_RUNTIME_ERROR_CHARS) ||
      "(no error details)";
    sections.push(
      `Runtime execution failure (the script above ran in QuickJS and failed):\n${truncatedError}`
    );

    if (params.runtimeError.calls && params.runtimeError.calls.length > 0) {
      const callLines = params.runtimeError.calls
        .slice(0, MAX_RUNTIME_CALL_ITEMS)
        .map((call) => {
          const name = call.name?.trim() || "unknown";
          const status = call.status?.trim() || "unknown";
          const errPreview = call.error
            ? truncatePreview(call.error.replace(/\s+/g, " "), MAX_RUNTIME_CALL_ERROR_CHARS)
            : "";
          return errPreview ? `- ${name} (${status}): ${errPreview}` : `- ${name} (${status})`;
        });
      sections.push(`Nested tool calls before failure:\n${callLines.join("\n")}`);
    }

    if (params.runtimeError.partialOutput && params.runtimeError.partialOutput.trim() !== "") {
      const outputBody = truncateHeadTail(
        params.runtimeError.partialOutput,
        MAX_PARTIAL_OUTPUT_CHARS,
        PARTIAL_OUTPUT_HEAD_CHARS,
        PARTIAL_OUTPUT_TAIL_CHARS,
      );
      sections.push(`Partial script output before failure:\n${outputBody}`);
    }
  }

  return sections.join("\n\n");
}

function extractResponseText(content: StreamCompleteResultLike["content"]): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("");
}

function stripOuterCodeFence(text: string): string {
  const trimmed = text.trim();
  const match = trimmed.match(/^```(?:[a-zA-Z0-9_-]+)?\r?\n([\s\S]*?)\r?\n```$/);
  return match ? match[1] : trimmed;
}

function summarizeIssues(issues: readonly StaticIssue[]): string {
  if (issues.length === 0) return "unknown static error";
  return issues
    .slice(0, 3)
    .map((issue) => `${issue.kind}: ${issue.message}`)
    .join("; ");
}

/**
 * Attempt a single minimal LLM repair for a codemode script and statically validate
 * the candidate before accepting it. Fail-open: never throws.
 */
export async function repairScript(params: {
  code: string;
  originalCode?: string;
  staticIssues?: readonly StaticIssue[];
  judge?: JudgeResult;
  runtimeError?: RuntimeErrorContext;
  callableTools: readonly CallableToolSummary[];
  repairToolContext?: string;
  repairer: RepairerConfig;
  completeFn: CompleteRepairFn;
  resolveModel: ResolveChatModelFn;
  validateCode?: (code: string) => { ok: boolean; issues: StaticIssue[] };
  signal?: AbortSignal;
}): Promise<RepairResult> {
  const start = Date.now();
  const {
    code,
    staticIssues,
    judge,
    runtimeError,
    callableTools,
    repairToolContext,
    repairer,
    completeFn,
    resolveModel,
    validateCode,
    signal,
  } = params;
  const modelLabel = `${repairer.provider}/${repairer.model}`;

  let model: unknown;
  try {
    model = resolveModel(repairer.provider, repairer.model);
  } catch (err) {
    return {
      repaired: false,
      code,
      modelUsed: modelLabel,
      latencyMs: Date.now() - start,
      error: `${modelLabel}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!model) {
    return {
      repaired: false,
      code,
      modelUsed: modelLabel,
      latencyMs: Date.now() - start,
      error: `${modelLabel}: repair model not found`,
    };
  }

  const userPrompt = buildUserPrompt({
    code,
    staticIssues,
    judge,
    runtimeError,
    callableTools,
    repairToolContext,
  });
  const combined = createCombinedSignal(signal, repairer.timeoutMs);

  let result: StreamCompleteResultLike;
  try {
    result = await completeFn(
      model,
      {
        systemPrompt: SYSTEM_PROMPT,
        messages: [{ role: "user", content: userPrompt, timestamp: Date.now() }],
      },
      {
        ...(repairer.reasoning ? { reasoning: repairer.reasoning } : {}),
        maxTokens: repairer.maxTokens,
        ...(combined.signal ? { signal: combined.signal } : {}),
      }
    );
  } catch (err) {
    return {
      repaired: false,
      code,
      modelUsed: modelLabel,
      latencyMs: Date.now() - start,
      error: `${modelLabel}: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    combined.cleanup();
  }

  const usage = normalizeUsage(result?.usage);

  if (!result || result.stopReason !== "stop") {
    const reason =
      result?.errorMessage || (result ? `stopReason ${result.stopReason}` : "no result");
    return {
      repaired: false,
      code,
      modelUsed: modelLabel,
      ...(usage ? { usage } : {}),
      latencyMs: Date.now() - start,
      error: `${modelLabel}: ${reason}`,
    };
  }

  const candidate = stripOuterCodeFence(extractResponseText(result.content));
  if (!candidate.trim()) {
    return {
      repaired: false,
      code,
      modelUsed: modelLabel,
      ...(usage ? { usage } : {}),
      latencyMs: Date.now() - start,
      error: "repair model returned empty output",
    };
  }

  if (candidate.trim() === code.trim()) {
    return {
      repaired: false,
      code,
      modelUsed: modelLabel,
      ...(usage ? { usage } : {}),
      latencyMs: Date.now() - start,
      error: "repair model returned unchanged code",
    };
  }

  let validation: { ok: boolean; issues: StaticIssue[] };
  try {
    if (validateCode) {
      validation = validateCode(candidate);
    } else {
      const { runStaticCheck } = await import("./static-check.ts");
      validation = runStaticCheck(candidate, { runPasses: false });
    }
  } catch (err) {
    return {
      repaired: false,
      code,
      modelUsed: modelLabel,
      ...(usage ? { usage } : {}),
      latencyMs: Date.now() - start,
      error: `static validation threw: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!validation.ok) {
    return {
      repaired: false,
      code,
      modelUsed: modelLabel,
      ...(usage ? { usage } : {}),
      latencyMs: Date.now() - start,
      error: `repaired code failed static check: ${summarizeIssues(validation.issues)}`,
    };
  }

  return {
    repaired: true,
    code: candidate,
    modelUsed: modelLabel,
    ...(usage ? { usage } : {}),
    latencyMs: Date.now() - start,
  };
}
