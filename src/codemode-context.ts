// Parses Pi's live `<codemode>` prompt section and produces compact, layered tool context:
// - JEV judge receives compact pure-TS declarations (no prose comments) for referenced tools.
// - Repair LLM receives full `### \`<name>\`` blocks for referenced/candidate tools plus a 1-line index
//   of remaining callable tools (or the full section when `contextMode === "full"`).
import { tokenizeJS } from "./static-check.ts";
import type { CallableToolSummary, RepairContextMode } from "./types.ts";

export type ParsedToolSection = {
  name: string;
  fullBlock: string;
  tsDecl: string;
  compactDecl: string;
};

const DEFAULT_MAX_FULL_CHARS = 28_000;
const DEFAULT_MAX_REFERENCED_CHARS = 6_000;
const DEFAULT_MAX_JUDGE_CHARS = 2_400;

const TOOL_ALIASES: Record<string, string[]> = {
  exec: ["bash"],
  shell: ["bash"],
  run: ["bash"],
  sh: ["bash"],
  terminal: ["bash"],
  cat: ["read"],
  open: ["read"],
  readfile: ["read"],
  rg: ["grep"],
  search: ["grep", "aft_search"],
  list: ["ls"],
  dir: ["ls"],
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function foldName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function compactTsDeclaration(tsDecl: string): string {
  const lines = tsDecl
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("//"));
  return lines
    .join(" ")
    .replace(/\s+/g, " ")
    .replace(/\{\s+/g, "{ ")
    .replace(/\s+\}/g, " }")
    .trim();
}

function stripOuterCodemodeTag(sectionText: string): string {
  const trimmed = sectionText.trim();
  const match = trimmed.match(/^<codemode>\s*([\s\S]*?)\s*<\/codemode>$/);
  return match ? match[1] : trimmed;
}

/** Parse Pi's `<codemode>` section into per-tool blocks and compact TypeScript declarations. */
export function parseCodemodeSection(sectionText: string): Map<string, ParsedToolSection> {
  const map = new Map<string, ParsedToolSection>();
  if (!sectionText || typeof sectionText !== "string") return map;

  const body = stripOuterCodemodeTag(sectionText);
  const headingRe = /^### `([^`]+)`[ \t]*$/gm;
  const headings: Array<{ name: string; start: number }> = [];

  let match: RegExpExecArray | null;
  while ((match = headingRe.exec(body)) !== null) {
    headings.push({ name: match[1].trim(), start: match.index });
  }

  for (let i = 0; i < headings.length; i++) {
    const current = headings[i];
    const end = i + 1 < headings.length ? headings[i + 1].start : body.length;
    const fullBlock = body.slice(current.start, end).trim();
    const tsMatch = fullBlock.match(/```ts\r?\n([\s\S]*?)\r?\n```/);
    const tsDecl = tsMatch ? tsMatch[1].trim() : "";
    const compactDecl = tsDecl ? compactTsDeclaration(tsDecl) : "";
    map.set(current.name, {
      name: current.name,
      fullBlock,
      tsDecl,
      compactDecl,
    });
  }

  return map;
}

/**
 * Replay session branch entries to extract the latest active `sections.codemode` string.
 * Handles both top-level `entry.sections` and `entry.message.sections`, respecting `null` clears.
 */
export function extractCodemodeSectionFromBranch(
  branchEntries: readonly unknown[],
): string | undefined {
  if (!Array.isArray(branchEntries)) return undefined;
  let current: string | undefined;

  for (const entry of branchEntries) {
    if (!isPlainRecord(entry)) continue;
    const candidateSources: unknown[] = [entry.sections];
    if (isPlainRecord(entry.message)) {
      candidateSources.push(entry.message.sections);
    }
    for (const sections of candidateSources) {
      if (!isPlainRecord(sections)) continue;
      if (!Object.prototype.hasOwnProperty.call(sections, "codemode")) continue;
      const val = sections.codemode;
      if (typeof val === "string") {
        current = val;
      } else if (val === null) {
        current = undefined;
      }
    }
  }

  return current;
}

/**
 * Extract the assistant's thinking and text blocks immediately preceding a codemode toolCall
 * by matching its exact `toolCallId` inside session branch entries.
 */
export function extractAgentIntentFromBranch(
  branchEntries: readonly unknown[],
  toolCallId: string,
): string | undefined {
  if (!Array.isArray(branchEntries) || !toolCallId) return undefined;

  for (let i = branchEntries.length - 1; i >= 0; i--) {
    const entry = branchEntries[i];
    if (!isPlainRecord(entry)) continue;
    const msg = isPlainRecord(entry.message) ? entry.message : entry;
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;

    const matched = msg.content.some(
      (block) => isPlainRecord(block) && block.type === "toolCall" && block.id === toolCallId,
    );
    if (!matched) continue;

    const thinkingParts: string[] = [];
    const textParts: string[] = [];
    for (const block of msg.content) {
      if (!isPlainRecord(block)) continue;
      if (block.type === "thinking" && typeof block.thinking === "string") {
        const trimmed = block.thinking.trim();
        if (trimmed) thinkingParts.push(trimmed);
      } else if (block.type === "text" && typeof block.text === "string") {
        const trimmed = block.text.trim();
        if (trimmed) textParts.push(trimmed);
      }
    }

    const sections: string[] = [];
    if (thinkingParts.length > 0) {
      sections.push(`[thinking]\n${thinkingParts.join("\n\n")}`);
    }
    if (textParts.length > 0) {
      sections.push(`[assistant text]\n${textParts.join("\n\n")}`);
    }
    return sections.length > 0 ? sections.join("\n\n") : undefined;
  }

  return undefined;
}

function unquoteStringLiteral(raw: string): string | undefined {
  if (raw.length < 2) return undefined;
  const quote = raw[0];
  if ((quote !== '"' && quote !== "'") || raw[raw.length - 1] !== quote) return undefined;
  try {
    if (quote === '"') return JSON.parse(raw) as string;
    return raw.slice(1, -1).replace(/\\'/g, "'").replace(/\\\\/g, "\\");
  } catch {
    return raw.slice(1, -1);
  }
}

/**
 * Extract tool names referenced via `tools.<name>`, `tools["<name>"]`, or `const { ... } = tools`.
 * Skips comments and string contents by using tokenizeJS.
 */
export function extractReferencedToolNames(code: string): string[] {
  if (!code || typeof code !== "string") return [];
  const tokens = tokenizeJS(code, 1);
  const seen = new Set<string>();
  const ordered: string[] = [];

  const addName = (name: string | undefined) => {
    if (!name) return;
    const trimmed = name.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    ordered.push(trimmed);
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type !== "ident" || tok.value !== "tools") continue;

    const prev = tokens[i - 1];
    if (prev?.type === "punct" && (prev.value === "." || prev.value === "?.")) continue;

    // `tools.<ident>` or `tools?.<ident>`
    const next = tokens[i + 1];
    const after = tokens[i + 2];
    if (next?.type === "punct" && (next.value === "." || next.value === "?.") && after?.type === "ident") {
      addName(after.value);
      continue;
    }

    // `tools["name"]` or `tools['name']`
    if (
      next?.type === "punct" &&
      next.value === "[" &&
      after?.type === "string" &&
      tokens[i + 3]?.type === "punct" &&
      tokens[i + 3].value === "]"
    ) {
      addName(unquoteStringLiteral(after.value));
      continue;
    }

    // Destructuring: `const { bash, read: r } = tools`
    if (prev?.type === "punct" && prev.value === "=" && tokens[i - 2]?.type === "punct" && tokens[i - 2].value === "}") {
      let depth = 0;
      let openIdx = -1;
      for (let j = i - 2; j >= 0; j--) {
        if (tokens[j].type === "punct" && tokens[j].value === "}") depth++;
        else if (tokens[j].type === "punct" && tokens[j].value === "{") {
          depth--;
          if (depth === 0) {
            openIdx = j;
            break;
          }
        }
      }
      if (openIdx !== -1) {
        let expectKey = true;
        let innerDepth = 0;
        for (let j = openIdx + 1; j < i - 2; j++) {
          const inner = tokens[j];
          if (inner.type === "punct") {
            if (inner.value === "{" || inner.value === "[" || inner.value === "(") innerDepth++;
            else if (inner.value === "}" || inner.value === "]" || inner.value === ")") innerDepth = Math.max(0, innerDepth - 1);
            else if (inner.value === "," && innerDepth === 0) expectKey = true;
            else if ((inner.value === ":" || inner.value === "=") && innerDepth === 0) expectKey = false;
            continue;
          }
          if (expectKey && innerDepth === 0) {
            if (inner.type === "ident") {
              addName(inner.value);
              expectKey = false;
            } else if (inner.type === "string") {
              addName(unquoteStringLiteral(inner.value));
              expectKey = false;
            }
          }
        }
      }
    }
  }

  return ordered;
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp: number[] = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
      prev = temp;
    }
  }
  return dp[n];
}

function matchToolByName(
  rawName: string,
  tools: readonly CallableToolSummary[],
): CallableToolSummary | undefined {
  const exact = tools.find((t) => t.name === rawName);
  if (exact) return exact;
  const folded = foldName(rawName);
  if (!folded) return undefined;
  const matches = tools.filter((t) => foldName(t.name) === folded);
  return matches.length === 1 ? matches[0] : undefined;
}

/** Suggest closest known tool names for an unknown `tools.<name>` reference. */
export function findClosestToolNames(
  unknownName: string,
  knownNames: readonly string[],
  maxMatches = 2,
): string[] {
  const folded = foldName(unknownName);
  if (!folded || knownNames.length === 0) return [];

  const knownSet = new Set(knownNames);
  const scored: Array<{ name: string; score: number }> = [];
  const added = new Set<string>();

  const aliasTargets = TOOL_ALIASES[folded] ?? [];
  for (const target of aliasTargets) {
    if (knownSet.has(target) && !added.has(target)) {
      scored.push({ name: target, score: 0 });
      added.add(target);
    }
  }

  for (const name of knownNames) {
    if (added.has(name)) continue;
    const kf = foldName(name);
    if (!kf) continue;
    if (kf === folded) {
      scored.push({ name, score: 0.1 });
      added.add(name);
      continue;
    }
    if (kf.startsWith(folded) || folded.startsWith(kf) || kf.includes(folded) || folded.includes(kf)) {
      scored.push({ name, score: 1 + Math.abs(kf.length - folded.length) * 0.1 });
      added.add(name);
      continue;
    }
    const dist = levenshtein(folded, kf);
    const maxDist = Math.min(folded.length, kf.length) <= 4 ? 1 : 3;
    if (dist <= maxDist) {
      scored.push({ name, score: 2 + dist });
      added.add(name);
    }
  }

  scored.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
  return scored.slice(0, Math.max(0, maxMatches)).map((item) => item.name);
}

function schemaToTsType(schema: unknown, depth = 0): string {
  if (!isPlainRecord(schema) || depth > 2) return "unknown";
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum.map((v) => JSON.stringify(v)).join(" | ");
  }
  if (Array.isArray(schema.anyOf)) {
    return schema.anyOf.map((s) => schemaToTsType(s, depth + 1)).join(" | ");
  }
  if (Array.isArray(schema.oneOf)) {
    return schema.oneOf.map((s) => schemaToTsType(s, depth + 1)).join(" | ");
  }
  if (Array.isArray(schema.type)) {
    return schema.type.map((t) => String(t)).join(" | ");
  }
  if (schema.type === "array") {
    return `${schemaToTsType(schema.items, depth + 1)}[]`;
  }
  if (schema.type === "object" && isPlainRecord(schema.properties)) {
    const req = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
    const entries = Object.entries(schema.properties).map(([key, prop]) => {
      const opt = req.has(key) ? "" : "?";
      return `${key}${opt}: ${schemaToTsType(prop, depth + 1)}`;
    });
    return `{ ${entries.join("; ")} }`;
  }
  if (typeof schema.type === "string") {
    return schema.type === "integer" ? "number" : schema.type;
  }
  return "unknown";
}

/** Synthesize a compact TypeScript declaration from tool metadata when missing from `<codemode>`. */
export function buildSchemaFallbackDecl(tool: CallableToolSummary): string | undefined {
  let argsType = "{}";
  if (isPlainRecord(tool.parameters) && isPlainRecord(tool.parameters.properties)) {
    argsType = schemaToTsType(tool.parameters, 0);
  } else if (tool.paramKeys && tool.paramKeys.length > 0) {
    argsType = `{ ${tool.paramKeys.map((k) => `${k}?: unknown`).join("; ")} }`;
  }
  const returnType = tool.outputSchema ? schemaToTsType(tool.outputSchema, 0) : "string";
  return `declare const tools: { ${tool.name}(args: ${argsType}): Promise<${returnType}>; };`;
}

function buildFallbackBlock(tool: CallableToolSummary): string {
  const parts: string[] = [`### \`${tool.name}\``];
  if (tool.description && tool.description.trim() !== "") {
    parts.push(tool.description.trim());
  }
  if (tool.promptGuidelines && tool.promptGuidelines.length > 0) {
    const bullets = tool.promptGuidelines
      .map((g) => g.trim())
      .filter(Boolean)
      .map((g) => `- ${g}`);
    if (bullets.length > 0) parts.push(bullets.join("\n"));
  }
  const decl = buildSchemaFallbackDecl(tool);
  if (decl) {
    parts.push(`codemode tool declaration:\n\`\`\`ts\n${decl}\n\`\`\``);
  }
  return parts.join("\n\n");
}

function truncateText(text: string, maxChars: number): string {
  if (maxChars <= 0 || text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 16))}\n...(truncated)`;
}

function formatCompactIndexLine(tool: CallableToolSummary): string {
  const params =
    tool.paramKeys && tool.paramKeys.length > 0 ? `(${tool.paramKeys.join(", ")})` : "()";
  return `- ${tool.name}${params}`;
}

/**
 * Select layered tool declarations for JEV and Repair LLM from the live `<codemode>` section
 * (with schema fallback for tools not listed in `<codemode>`).
 */
export function selectToolContext(params: {
  code: string;
  callableTools: readonly CallableToolSummary[];
  codemodeSection?: string;
  contextMode: RepairContextMode;
  maxFullChars?: number;
  maxReferencedChars?: number;
  maxJudgeChars?: number;
}): {
  referencedToolNames: string[];
  referencedDeclsForJudge: string[];
  repairToolContext: string;
} {
  const {
    code,
    callableTools,
    codemodeSection,
    contextMode,
    maxFullChars = DEFAULT_MAX_FULL_CHARS,
    maxReferencedChars = DEFAULT_MAX_REFERENCED_CHARS,
    maxJudgeChars = DEFAULT_MAX_JUDGE_CHARS,
  } = params;

  const parsedSections = codemodeSection ? parseCodemodeSection(codemodeSection) : new Map<string, ParsedToolSection>();
  const knownNames = callableTools.map((t) => t.name);
  const rawRefs = extractReferencedToolNames(code);

  const matchedTools: CallableToolSummary[] = [];
  const matchedSet = new Set<string>();
  const candidateNames = new Set<string>();

  for (const ref of rawRefs) {
    const matched = matchToolByName(ref, callableTools);
    if (matched) {
      if (!matchedSet.has(matched.name)) {
        matchedSet.add(matched.name);
        matchedTools.push(matched);
      }
    } else {
      for (const candidate of findClosestToolNames(ref, knownNames, 2)) {
        if (!matchedSet.has(candidate)) {
          candidateNames.add(candidate);
        }
      }
    }
  }

  // Compact TS declarations for JEV (referenced tools only, bounded).
  const referencedDeclsForJudge: string[] = [];
  let judgeChars = 0;
  for (const tool of matchedTools) {
    const parsed = parsedSections.get(tool.name);
    const decl = parsed?.compactDecl || buildSchemaFallbackDecl(tool);
    if (!decl) continue;
    if (judgeChars + decl.length > maxJudgeChars && referencedDeclsForJudge.length > 0) break;
    referencedDeclsForJudge.push(decl.length > maxJudgeChars ? truncateText(decl, maxJudgeChars) : decl);
    judgeChars += decl.length + 1;
  }

  // Full section mode for Repair LLM when explicitly requested.
  if (contextMode === "full" && codemodeSection && codemodeSection.trim() !== "") {
    return {
      referencedToolNames: rawRefs,
      referencedDeclsForJudge,
      repairToolContext: truncateText(codemodeSection.trim(), maxFullChars),
    };
  }

  // Referenced mode (default): full blocks for matched + closest candidate tools, compact index for rest.
  const selectedTools: CallableToolSummary[] = [...matchedTools];
  for (const name of candidateNames) {
    const tool = callableTools.find((t) => t.name === name);
    if (tool && !matchedSet.has(tool.name)) {
      matchedSet.add(tool.name);
      selectedTools.push(tool);
    }
  }

  const blockParts: string[] = [];
  let blockChars = 0;
  for (const tool of selectedTools) {
    const parsed = parsedSections.get(tool.name);
    const block = parsed?.fullBlock || buildFallbackBlock(tool);
    if (!block) continue;
    if (blockChars + block.length > maxReferencedChars && blockParts.length > 0) break;
    blockParts.push(block.length > maxReferencedChars ? truncateText(block, maxReferencedChars) : block);
    blockChars += block.length + 2;
  }

  const remaining = callableTools.filter((t) => !matchedSet.has(t.name));
  const sections: string[] = [];
  if (blockParts.length > 0) {
    sections.push(blockParts.join("\n\n"));
  }
  if (remaining.length > 0) {
    sections.push(`Other callable tools:\n${remaining.map(formatCompactIndexLine).join("\n")}`);
  } else if (blockParts.length === 0) {
    sections.push("(none)");
  }

  return {
    referencedToolNames: rawRefs,
    referencedDeclsForJudge,
    repairToolContext: sections.join("\n\n"),
  };
}
