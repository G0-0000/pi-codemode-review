import { collectDeclaredIdentifiers, parseOptionsLine, runStaticCheck, tokenizeJS } from "./static-check.ts";
import type { PatchResult, StaticIssue } from "./types.ts";

const KNOWN_GLOBALS = new Set([
  "JSON",
  "Math",
  "Promise",
  "Object",
  "Array",
  "String",
  "Number",
  "Boolean",
  "Date",
  "RegExp",
  "Error",
  "Map",
  "Set",
  "Symbol",
  "URL",
  "console",
  "tools",
  "ALL_TOOLS",
  "models",
  "text",
  "image",
  "exit",
  "store",
  "load",
  "api",
  "searchTools",
  "describeTool",
  "describeNamespace",
  "globalThis",
  "Infinity",
  "NaN",
  "undefined",
]);

const SHELL_TEMPLATE_EXPR_RE = /^([A-Z][A-Z0-9_]*)(?:\[[^\]]*\])?(?:(?::[-=+?]|##?|%%?)[^}]*)?$/;

/**
 * Patch A: escape undeclared shell-style `${UPPER_SNAKE_VAR}` (or `${PIPESTATUS[0]}`)
 * expressions inside JS template literals. Uses tokenizeJS so regex literals containing
 * quotes or backticks never desync template scanning.
 */
function escapeUndeclaredTemplateVars(code: string, declared: Set<string>): { code: string; changed: boolean } {
  const tokens = tokenizeJS(code, 1);
  const edits: Array<{ start: number; end: number; text: string }> = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type !== "template_head" && tok.type !== "template_middle") continue;

    let depth = 0;
    let closeIdx = -1;
    for (let j = i + 1; j < tokens.length; j++) {
      const inner = tokens[j];
      if (inner.type === "template_head") {
        depth++;
      } else if (inner.type === "template_middle") {
        if (depth === 0) {
          closeIdx = j;
          break;
        }
      } else if (inner.type === "template_tail") {
        if (depth === 0) {
          closeIdx = j;
          break;
        }
        depth--;
      }
    }

    if (closeIdx === -1) continue;
    const closeTok = tokens[closeIdx];
    const expr = code.slice(tok.end, closeTok.start).trim();
    const match = SHELL_TEMPLATE_EXPR_RE.exec(expr);
    if (match) {
      const ident = match[1];
      if (!declared.has(ident) && !KNOWN_GLOBALS.has(ident)) {
        edits.push({ start: tok.end - 2, end: tok.end, text: "\\${" });
      }
    }
  }

  if (edits.length === 0) return { code, changed: false };

  let out = code;
  for (let idx = edits.length - 1; idx >= 0; idx--) {
    const e = edits[idx];
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
  }
  return { code: out, changed: true };
}

/**
 * Patch B: append `return <varName>;` only when no output statement exists
 * and the script ends cleanly with a top-level `const`/`let <varName> = ...;`.
 */
function addMissingOutput(code: string): { code: string; changed: boolean } {
  const parsed = parseOptionsLine(code);
  const tokens = tokenizeJS(parsed.body, parsed.bodyStartLine);
  if (tokens.length < 5) return { code, changed: false };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type !== "ident") continue;
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    const isMember = prev?.type === "punct" && (prev.value === "." || prev.value === "?.");

    if (tok.value === "return" && !isMember) return { code, changed: false };
    if (
      (tok.value === "text" || tok.value === "image" || tok.value === "exit") &&
      !isMember &&
      next?.type === "punct" &&
      next.value === "("
    ) {
      return { code, changed: false };
    }
    if (tok.value === "console" && !isMember && next?.type === "punct" && next.value === ".") {
      return { code, changed: false };
    }
  }

  const last = tokens[tokens.length - 1];
  if (last.type !== "punct" || last.value !== ";") return { code, changed: false };

  // Find the start of the final top-level statement.
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let lastStmtStart = 0;

  for (let i = 0; i < tokens.length - 1; i++) {
    const tok = tokens[i];
    if (tok.type === "punct") {
      if (tok.value === "{") braceDepth++;
      else if (tok.value === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
        const nextTok = tokens[i + 1];
        // Only treat `}` as ending a statement when not followed by `;` or part of an expression/object literal.
        if (
          braceDepth === 0 &&
          parenDepth === 0 &&
          bracketDepth === 0 &&
          !(nextTok?.type === "punct" && nextTok.value === ";")
        ) {
          lastStmtStart = i + 1;
        }
      } else if (tok.value === "(") parenDepth++;
      else if (tok.value === ")") parenDepth = Math.max(0, parenDepth - 1);
      else if (tok.value === "[") bracketDepth++;
      else if (tok.value === "]") bracketDepth = Math.max(0, bracketDepth - 1);
      else if (tok.value === ";" && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        lastStmtStart = i + 1;
      }
    }
  }

  const kw = tokens[lastStmtStart];
  const ident = tokens[lastStmtStart + 1];
  const eq = tokens[lastStmtStart + 2];
  if (
    !kw ||
    kw.type !== "ident" ||
    (kw.value !== "const" && kw.value !== "let") ||
    !ident ||
    ident.type !== "ident" ||
    !eq ||
    eq.type !== "punct" ||
    eq.value !== "="
  ) {
    return { code, changed: false };
  }

  // Reject multi-declarator statements like `const a = 1, b = 2;`.
  let dBrace = 0;
  let dParen = 0;
  let dBracket = 0;
  for (let i = lastStmtStart + 3; i < tokens.length - 1; i++) {
    const tok = tokens[i];
    if (tok.type === "punct") {
      if (tok.value === "{") dBrace++;
      else if (tok.value === "}") dBrace--;
      else if (tok.value === "(") dParen++;
      else if (tok.value === ")") dParen--;
      else if (tok.value === "[") dBracket++;
      else if (tok.value === "]") dBracket--;
      else if (tok.value === "," && dBrace === 0 && dParen === 0 && dBracket === 0) {
        return { code, changed: false };
      }
    }
  }

  const suffix = code.endsWith("\n") ? `return ${ident.value};\n` : `\nreturn ${ident.value};`;
  return { code: `${code}${suffix}`, changed: true };
}

function issueKey(issue: StaticIssue): string {
  return `${issue.kind}:${issue.message}`;
}

function hasNewIssues(before: StaticIssue[], after: StaticIssue[]): StaticIssue | undefined {
  const counts = new Map<string, number>();
  for (const issue of before) {
    const key = issueKey(issue);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const issue of after) {
    const key = issueKey(issue);
    const remaining = counts.get(key) ?? 0;
    if (remaining === 0) return issue;
    counts.set(key, remaining - 1);
  }
  return undefined;
}

/**
 * Attempt deterministic, low-risk structural patches and verify no new
 * static issues are introduced.
 */
export function tryProgramPatch(code: string): PatchResult {
  const beforeCheck = runStaticCheck(code, { runPasses: false });

  const declared = collectDeclaredIdentifiers(code);
  let current = code;
  const patches: string[] = [];

  const escaped = escapeUndeclaredTemplateVars(current, declared);
  if (escaped.changed) {
    current = escaped.code;
    patches.push("escape-undeclared-template-var");
  }

  const withOutput = addMissingOutput(current);
  if (withOutput.changed) {
    current = withOutput.code;
    patches.push("add-missing-output");
  }

  if (patches.length === 0) {
    return { patched: false, code, patches: [] };
  }

  const afterCheck = runStaticCheck(current, { runPasses: false });
  const regression = hasNewIssues(beforeCheck.issues, afterCheck.issues);
  if (regression) {
    return {
      patched: false,
      code,
      patches: [],
      reason: `Patch introduced ${regression.kind} issue: ${regression.message}`,
    };
  }

  return { patched: true, code: current, patches };
}
