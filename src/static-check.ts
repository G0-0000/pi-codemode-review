import vm from "node:vm";
import type { StaticCheckResult, StaticIssue } from "./types.ts";

const ALLOWED_OPTIONS_KEYS = new Set(["max_output_tokens", "timeout_ms"]);
const MAX_TIMEOUT_MS = 2147483647;
const OPTIONS_LINE_RE = /^[ \t]*\/\/[ \t]*@options[ \t]*:(.*)$/;
const OPTIONS_ANY_LINE_RE = /^[ \t]*(?:\/\/[ \t]*@options[ \t]*:(.*)|\/\*[ \t]*@options[ \t]*:([\s\S]*?)\*\/)[ \t]*$/;

const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "in",
  "instanceof",
  "of",
  "new",
  "yield",
  "await",
  "else",
  "do",
]);

const SANDBOX_FORBIDDEN_IDENTIFIERS = new Set([
  "Buffer",
  "process",
  "setTimeout",
  "setInterval",
  "__dirname",
  "__filename",
]);

const FENCE_ALLOWED_LANGS = new Set([
  "",
  "js",
  "javascript",
  "mjs",
  "cjs",
  "ts",
  "typescript",
  "node",
  "codemode",
]);

export type Token = {
  type: "ident" | "punct" | "string" | "template_head" | "template_middle" | "template_tail" | "regex" | "other";
  value: string;
  start: number;
  end: number;
  line: number;
  column: number;
};

type ParsedOptions = {
  body: string;
  optionsLine?: string;
  optionsError?: StaticIssue;
  bodyStartLine: number;
};

function isIdentStart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

function isIdentPart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 36;
}

function isDigit(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

function canStartRegex(prev: Token | undefined): boolean {
  if (!prev) return true;
  if (prev.type === "ident") return REGEX_PREV_KEYWORDS.has(prev.value);
  if (prev.type === "punct") {
    return (
      prev.value !== ")" &&
      prev.value !== "]" &&
      prev.value !== "++" &&
      prev.value !== "--"
    );
  }
  return false;
}

/**
 * Lightweight JS tokenizer that skips comments, handles strings/regexes,
 * and tracks nested `${...}` expressions inside template literals.
 */
export function tokenizeJS(code: string, startLine = 1): Token[] {
  const tokens: Token[] = [];
  const len = code.length;
  let i = 0;
  let line = startLine;
  let col = 1;
  const templateBraceStack: number[] = [];

  const advance = (count = 1): void => {
    for (let k = 0; k < count && i < len; k++) {
      if (code[i] === "\n") {
        line++;
        col = 1;
      } else {
        col++;
      }
      i++;
    }
  };

  const scanTemplate = (isContinuation: boolean): void => {
    const start = i;
    const tLine = line;
    const tCol = col;
    if (isContinuation) {
      // Closing `}` that ended the `${...}` expression.
      advance(1);
    } else {
      // Opening backtick.
      advance(1);
    }

    while (i < len) {
      const ch = code[i];
      if (ch === "\\") {
        advance(2);
        continue;
      }
      if (ch === "`") {
        advance(1);
        tokens.push({
          type: isContinuation ? "template_tail" : "string",
          value: code.slice(start, i),
          start,
          end: i,
          line: tLine,
          column: tCol,
        });
        return;
      }
      if (ch === "$" && code[i + 1] === "{") {
        advance(2);
        templateBraceStack.push(0);
        tokens.push({
          type: isContinuation ? "template_middle" : "template_head",
          value: code.slice(start, i),
          start,
          end: i,
          line: tLine,
          column: tCol,
        });
        return;
      }
      advance(1);
    }

    // Unterminated template literal.
    tokens.push({
      type: isContinuation ? "template_tail" : "string",
      value: code.slice(start, i),
      start,
      end: i,
      line: tLine,
      column: tCol,
    });
  };

  while (i < len) {
    const ch = code[i];

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\v") {
      advance(1);
      continue;
    }

    // Line comment
    if (ch === "/" && code[i + 1] === "/") {
      while (i < len && code[i] !== "\n") advance(1);
      continue;
    }

    // Block comment
    if (ch === "/" && code[i + 1] === "*") {
      advance(2);
      while (i < len && !(code[i] === "*" && code[i + 1] === "/")) advance(1);
      if (i < len) advance(2);
      continue;
    }

    // Template literal start
    if (ch === "`") {
      scanTemplate(false);
      continue;
    }

    // Single/double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i;
      const tLine = line;
      const tCol = col;
      advance(1);
      while (i < len) {
        const c = code[i];
        if (c === "\\") {
          advance(2);
          continue;
        }
        if (c === quote) {
          advance(1);
          break;
        }
        if (c === "\n") break;
        advance(1);
      }
      tokens.push({
        type: "string",
        value: code.slice(start, i),
        start,
        end: i,
        line: tLine,
        column: tCol,
      });
      continue;
    }

    // Regex literal
    if (ch === "/" && canStartRegex(tokens[tokens.length - 1])) {
      const start = i;
      const tLine = line;
      const tCol = col;
      advance(1);
      let inCharClass = false;
      while (i < len) {
        const c = code[i];
        if (c === "\\") {
          advance(2);
          continue;
        }
        if (c === "[") {
          inCharClass = true;
          advance(1);
          continue;
        }
        if (c === "]") {
          inCharClass = false;
          advance(1);
          continue;
        }
        if (c === "/" && !inCharClass) {
          advance(1);
          while (i < len && isIdentPart(code[i])) advance(1);
          break;
        }
        if (c === "\n") break;
        advance(1);
      }
      tokens.push({
        type: "regex",
        value: code.slice(start, i),
        start,
        end: i,
        line: tLine,
        column: tCol,
      });
      continue;
    }

    // Track braces inside template literal expressions
    if (ch === "{" && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1]++;
      tokens.push({ type: "punct", value: "{", start: i, end: i + 1, line, column: col });
      advance(1);
      continue;
    }

    if (ch === "}" && templateBraceStack.length > 0) {
      const top = templateBraceStack[templateBraceStack.length - 1];
      if (top > 0) {
        templateBraceStack[templateBraceStack.length - 1] = top - 1;
        tokens.push({ type: "punct", value: "}", start: i, end: i + 1, line, column: col });
        advance(1);
      } else {
        templateBraceStack.pop();
        scanTemplate(true);
      }
      continue;
    }

    // Identifiers / keywords
    if (isIdentStart(ch)) {
      const start = i;
      const tLine = line;
      const tCol = col;
      advance(1);
      while (i < len && isIdentPart(code[i])) advance(1);
      tokens.push({
        type: "ident",
        value: code.slice(start, i),
        start,
        end: i,
        line: tLine,
        column: tCol,
      });
      continue;
    }

    // Numbers
    if (isDigit(ch)) {
      const start = i;
      const tLine = line;
      const tCol = col;
      advance(1);
      while (i < len && (isIdentPart(code[i]) || code[i] === ".")) advance(1);
      tokens.push({
        type: "other",
        value: code.slice(start, i),
        start,
        end: i,
        line: tLine,
        column: tCol,
      });
      continue;
    }

    // Multi-char punctuation needed for accurate scanning
    const two = code.slice(i, i + 2);
    const three = code.slice(i, i + 3);
    const start = i;
    const tLine = line;
    const tCol = col;
    if (three === "..." || three === "===" || three === "!==" || three === ">>>") {
      advance(3);
      tokens.push({ type: "punct", value: three, start, end: i, line: tLine, column: tCol });
    } else if (
      two === "?." ||
      two === "=>" ||
      two === "++" ||
      two === "--" ||
      two === "&&" ||
      two === "||" ||
      two === "??" ||
      two === "==" ||
      two === "!=" ||
      two === "<=" ||
      two === ">=" ||
      two === "+=" ||
      two === "-=" ||
      two === "*=" ||
      two === "/="
    ) {
      advance(2);
      tokens.push({ type: "punct", value: two, start, end: i, line: tLine, column: tCol });
    } else {
      advance(1);
      tokens.push({ type: "punct", value: ch, start, end: i, line: tLine, column: tCol });
    }
  }

  return tokens;
}

/** Validate an `@options:` header line mirroring `@earendil-works/pi-codemode`. */
export function parseOptionsLine(input: string): ParsedOptions {
  if (input.trim().length === 0) {
    return {
      body: input,
      optionsError: { kind: "options", message: "Script must not be empty", line: 1 },
      bodyStartLine: 1,
    };
  }

  const newlineIdx = input.indexOf("\n");
  const rawFirstLine = newlineIdx === -1 ? input : input.slice(0, newlineIdx);
  const firstLine = rawFirstLine.endsWith("\r") ? rawFirstLine.slice(0, -1) : rawFirstLine;
  const match = OPTIONS_LINE_RE.exec(firstLine);

  if (!match) {
    return { body: input, bodyStartLine: 1 };
  }

  const rawJson = match[1].trim();
  const body = newlineIdx === -1 ? "" : input.slice(newlineIdx + 1);
  const makeError = (message: string, line = 1): ParsedOptions => ({
    body,
    optionsLine: firstLine,
    optionsError: { kind: "options", message, line },
    bodyStartLine: 2,
  });

  if (rawJson.length === 0) {
    return makeError("@options line must contain a JSON object");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return makeError(`Invalid @options JSON: ${detail}`);
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return makeError("@options must be a JSON object");
  }

  for (const [key, value] of Object.entries(parsed)) {
    if (!ALLOWED_OPTIONS_KEYS.has(key)) {
      return makeError(`Unknown @options key: ${key}`);
    }
    if (key === "max_output_tokens") {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        return makeError("max_output_tokens must be a non-negative safe integer");
      }
    }
    if (key === "timeout_ms") {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > MAX_TIMEOUT_MS) {
        return makeError(`timeout_ms must be a positive safe integer <= ${MAX_TIMEOUT_MS}`);
      }
    }
  }

  if (body.trim().length === 0) {
    return makeError("Script body must not be empty after @options line", 2);
  }

  return { body, optionsLine: firstLine, bodyStartLine: 2 };
}

function checkSyntax(body: string, bodyStartLine: number): StaticIssue | undefined {
  try {
    new vm.Script(`(async () => {\n${body}\n})`, { filename: "codemode.js" });
    return undefined;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    let line: number | undefined;
    let column: number | undefined;

    if (err instanceof Error && typeof err.stack === "string") {
      const stackLines = err.stack.split("\n");
      const locMatch = stackLines[0]?.match(/codemode\.js:(\d+)(?::(\d+))?/);
      if (locMatch) {
        const rawLine = Number.parseInt(locMatch[1], 10);
        if (Number.isFinite(rawLine) && rawLine >= 2) {
          line = rawLine - 2 + bodyStartLine;
        }
        if (locMatch[2]) {
          const rawCol = Number.parseInt(locMatch[2], 10);
          if (Number.isFinite(rawCol)) column = rawCol;
        }
      }
      if (column === undefined) {
        const caretLine = stackLines.find((entry) => /^\s*\^/.test(entry));
        if (caretLine) column = caretLine.indexOf("^") + 1;
      }
    }

    return {
      kind: "syntax",
      message,
      ...(line !== undefined ? { line } : {}),
      ...(column !== undefined ? { column } : {}),
    };
  }
}

function collectBindingIdentifiers(
  tokens: Token[],
  startIdx: number,
  stopAt: Set<string>,
  out: Set<string>,
): number {
  let i = startIdx;
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  let expectBinding = true;

  while (i < tokens.length) {
    const tok = tokens[i];
    if (braceDepth === 0 && bracketDepth === 0 && parenDepth === 0 && stopAt.has(tok.value) && tok.type === "punct") {
      break;
    }
    if (
      braceDepth === 0 &&
      bracketDepth === 0 &&
      parenDepth === 0 &&
      tok.type === "ident" &&
      (tok.value === "in" || tok.value === "of")
    ) {
      break;
    }

    if (tok.type === "punct") {
      if (tok.value === "{") {
        braceDepth++;
        expectBinding = true;
      } else if (tok.value === "}") {
        if (braceDepth === 0) break;
        braceDepth--;
      } else if (tok.value === "[") {
        bracketDepth++;
        expectBinding = true;
      } else if (tok.value === "]") {
        if (bracketDepth === 0) break;
        bracketDepth--;
      } else if (tok.value === "(") {
        parenDepth++;
        expectBinding = true;
      } else if (tok.value === ")") {
        if (parenDepth === 0) break;
        parenDepth--;
      } else if (tok.value === ",") {
        if (braceDepth === 0 && bracketDepth === 0 && parenDepth === 0 && stopAt.has(",")) {
          break;
        }
        expectBinding = true;
      } else if (tok.value === ":") {
        expectBinding = true;
      } else if (tok.value === "=") {
        expectBinding = false;
        const dBrace = braceDepth;
        const dBracket = bracketDepth;
        const dParen = parenDepth;
        let curBrace = braceDepth;
        let curBracket = bracketDepth;
        let curParen = parenDepth;
        i++;
        while (i < tokens.length) {
          const inner = tokens[i];
          if (inner.type === "punct") {
            if (inner.value === "{") curBrace++;
            else if (inner.value === "}") {
              if (curBrace === dBrace) break;
              curBrace--;
            } else if (inner.value === "[") curBracket++;
            else if (inner.value === "]") {
              if (curBracket === dBracket) break;
              curBracket--;
            } else if (inner.value === "(") curParen++;
            else if (inner.value === ")") {
              if (curParen === dParen) break;
              curParen--;
            } else if (
              inner.value === "," &&
              curBrace === dBrace &&
              curBracket === dBracket &&
              curParen === dParen
            ) {
              break;
            } else if (inner.value === ";" && curBrace === 0 && curBracket === 0 && curParen === 0) {
              break;
            }
          }
          i++;
        }
        continue;
      } else if (tok.value === "...") {
        expectBinding = true;
      }
      i++;
      continue;
    }

    if (tok.type === "ident" && expectBinding) {
      const next = tokens[i + 1];
      if (!(next?.type === "punct" && next.value === ":" && braceDepth > 0)) {
        out.add(tok.value);
        expectBinding = false;
      }
    }
    i++;
  }

  return i;
}

function collectDeclaredIdentifiersFromTokens(tokens: Token[]): Set<string> {
  const declared = new Set<string>();

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type !== "ident") continue;
    const prev = tokens[i - 1];
    if (prev?.type === "punct" && (prev.value === "." || prev.value === "?.")) continue;

    if (tok.value === "const" || tok.value === "let" || tok.value === "var") {
      let cursor = i + 1;
      while (cursor < tokens.length) {
        cursor = collectBindingIdentifiers(tokens, cursor, new Set([";", ","]), declared);
        const stop = tokens[cursor];
        if (stop?.type === "punct" && stop.value === ",") {
          cursor++;
          continue;
        }
        break;
      }
      continue;
    }

    if (tok.value === "function" || tok.value === "class") {
      let cursor = i + 1;
      if (tokens[cursor]?.type === "punct" && tokens[cursor].value === "*") cursor++;
      if (tokens[cursor]?.type === "ident") {
        declared.add(tokens[cursor].value);
        cursor++;
      }
      if (tok.value === "function" && tokens[cursor]?.type === "punct" && tokens[cursor].value === "(") {
        collectBindingIdentifiers(tokens, cursor + 1, new Set([")"]), declared);
      }
      continue;
    }

    if (tok.value === "catch" && tokens[i + 1]?.type === "punct" && tokens[i + 1].value === "(") {
      collectBindingIdentifiers(tokens, i + 2, new Set([")"]), declared);
      continue;
    }

    if (tokens[i + 1]?.type === "punct" && tokens[i + 1].value === "=>") {
      declared.add(tok.value);
      continue;
    }
  }

  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type === "punct" && tokens[i].value === "(") {
      let depth = 1;
      let j = i + 1;
      while (j < tokens.length && depth > 0) {
        if (tokens[j].type === "punct" && tokens[j].value === "(") depth++;
        else if (tokens[j].type === "punct" && tokens[j].value === ")") depth--;
        j++;
      }
      if (depth === 0 && tokens[j]?.type === "punct" && tokens[j].value === "=>") {
        collectBindingIdentifiers(tokens, i + 1, new Set([")"]), declared);
      }
    }
  }

  return declared;
}

/** Collect variable, parameter, function, class, and catch identifiers declared in JS code. */
export function collectDeclaredIdentifiers(code: string): Set<string> {
  return collectDeclaredIdentifiersFromTokens(tokenizeJS(code, 1));
}

type TokenRange = { start: number; end: number };

const NON_METHOD_KEYWORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "with",
  "catch",
  "return",
  "throw",
  "typeof",
  "void",
  "delete",
  "new",
  "await",
  "yield",
]);

function addScopedBindings(
  scoped: Map<string, TokenRange[]>,
  names: Iterable<string>,
  range: TokenRange,
): void {
  for (const name of names) {
    let list = scoped.get(name);
    if (!list) {
      list = [];
      scoped.set(name, list);
    }
    list.push(range);
  }
}

function isDeclaredAt(
  scoped: Map<string, TokenRange[]>,
  name: string,
  tokenIdx: number,
): boolean {
  const ranges = scoped.get(name);
  if (!ranges) return false;
  for (const range of ranges) {
    if (tokenIdx >= range.start && tokenIdx <= range.end) return true;
  }
  return false;
}

function findArrowExpressionEnd(tokens: Token[], startIdx: number): number {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let i = startIdx;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok.type === "punct") {
      if (tok.value === "(") parenDepth++;
      else if (tok.value === ")") {
        if (parenDepth === 0) break;
        parenDepth--;
      } else if (tok.value === "[") bracketDepth++;
      else if (tok.value === "]") {
        if (bracketDepth === 0) break;
        bracketDepth--;
      } else if (tok.value === "{") braceDepth++;
      else if (tok.value === "}") {
        if (braceDepth === 0) break;
        braceDepth--;
      } else if (
        parenDepth === 0 &&
        bracketDepth === 0 &&
        braceDepth === 0 &&
        (tok.value === "," || tok.value === ";")
      ) {
        break;
      }
    }
    i++;
  }
  return Math.max(startIdx, i - 1);
}

function collectScopedDeclarations(tokens: Token[]): Map<string, TokenRange[]> {
  const scoped = new Map<string, TokenRange[]>();
  const lastIdx = Math.max(0, tokens.length - 1);
  const matchingClose = new Map<number, number>();
  const matchingOpen = new Map<number, number>();
  const stack: Array<{ idx: number; ch: string }> = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type !== "punct") continue;
    if (tok.value === "{" || tok.value === "(" || tok.value === "[") {
      stack.push({ idx: i, ch: tok.value });
    } else if (tok.value === "}" || tok.value === ")" || tok.value === "]") {
      const expected = tok.value === "}" ? "{" : tok.value === ")" ? "(" : "[";
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s].ch === expected) {
          const openIdx = stack[s].idx;
          stack.splice(s, 1);
          matchingClose.set(openIdx, i);
          matchingOpen.set(i, openIdx);
          break;
        }
      }
    }
  }

  const isFunctionBodyBrace = (openIdx: number): boolean => {
    const prev = tokens[openIdx - 1];
    if (!prev) return false;
    if (prev.type === "punct" && prev.value === "=>") return true;
    if (prev.type === "punct" && prev.value === ")") {
      const pOpen = matchingOpen.get(openIdx - 1);
      if (pOpen === undefined) return false;
      let cursor = pOpen - 1;
      const before = tokens[cursor];
      if (!before) return false;
      if (before.type === "ident" && before.value === "function") return true;
      if (before.type === "punct" && before.value === "*" && tokens[cursor - 1]?.type === "ident" && tokens[cursor - 1].value === "function") {
        return true;
      }
      if (before.type === "ident" && !NON_METHOD_KEYWORDS.has(before.value)) {
        const before2 = tokens[cursor - 1];
        if (before2?.type === "ident" && before2.value === "function") return true;
        if (
          before2?.type === "punct" &&
          before2.value === "*" &&
          tokens[cursor - 2]?.type === "ident" &&
          tokens[cursor - 2].value === "function"
        ) {
          return true;
        }
        if (
          !before2 ||
          (before2.type === "punct" && (before2.value === "{" || before2.value === "}" || before2.value === ";" || before2.value === ",")) ||
          (before2.type === "ident" &&
            (before2.value === "async" || before2.value === "static" || before2.value === "get" || before2.value === "set"))
        ) {
          return true;
        }
      }
    }
    return false;
  };

  const enclosingBlock: TokenRange[] = new Array(tokens.length);
  const enclosingFunction: TokenRange[] = new Array(tokens.length);
  const enclosingForParen: Array<number | undefined> = new Array(tokens.length);

  const blockStack: TokenRange[] = [{ start: 0, end: lastIdx }];
  const fnStack: TokenRange[] = [{ start: 0, end: lastIdx }];
  const parenStack: Array<{ openIdx: number; forIdx: number | undefined }> = [];
  const fnBraceOpens = new Set<number>();

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    enclosingBlock[i] = blockStack[blockStack.length - 1];
    enclosingFunction[i] = fnStack[fnStack.length - 1];
    enclosingForParen[i] = parenStack.length > 0 ? parenStack[parenStack.length - 1].forIdx : undefined;

    if (tok.type === "punct") {
      if (tok.value === "{") {
        const range = { start: i, end: matchingClose.get(i) ?? lastIdx };
        blockStack.push(range);
        if (isFunctionBodyBrace(i)) {
          fnStack.push(range);
          fnBraceOpens.add(i);
        }
      } else if (tok.value === "}") {
        if (blockStack.length > 1) blockStack.pop();
        const openIdx = matchingOpen.get(i);
        if (openIdx !== undefined && fnBraceOpens.has(openIdx) && fnStack.length > 1) {
          fnStack.pop();
        }
      } else if (tok.value === "(") {
        const prev = tokens[i - 1];
        const forIdx = prev?.type === "ident" && prev.value === "for" ? i - 1 : undefined;
        parenStack.push({ openIdx: i, forIdx });
      } else if (tok.value === ")") {
        if (parenStack.length > 0) parenStack.pop();
      }
    }
  }

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type !== "ident") continue;
    const prev = tokens[i - 1];
    if (prev?.type === "punct" && (prev.value === "." || prev.value === "?.")) continue;

    if (tok.value === "const" || tok.value === "let" || tok.value === "var") {
      const names = new Set<string>();
      let cursor = i + 1;
      while (cursor < tokens.length) {
        cursor = collectBindingIdentifiers(tokens, cursor, new Set([";", ","]), names);
        const stop = tokens[cursor];
        if (stop?.type === "punct" && stop.value === ",") {
          cursor++;
          continue;
        }
        break;
      }
      if (names.size > 0) {
        let range: TokenRange;
        if (tok.value === "var") {
          range = enclosingFunction[i];
        } else {
          const forIdx = enclosingForParen[i];
          if (forIdx !== undefined) {
            const pOpen = forIdx + 1;
            const pClose = matchingClose.get(pOpen);
            if (pClose !== undefined) {
              const afterParen = tokens[pClose + 1];
              if (afterParen?.type === "punct" && afterParen.value === "{") {
                range = { start: forIdx, end: matchingClose.get(pClose + 1) ?? lastIdx };
              } else {
                let end = lastIdx;
                let pDepth = 0;
                let bDepth = 0;
                let brDepth = 0;
                for (let k = pClose + 1; k < tokens.length; k++) {
                  const t = tokens[k];
                  if (t.type === "punct") {
                    if (t.value === "(") pDepth++;
                    else if (t.value === ")") pDepth = Math.max(0, pDepth - 1);
                    else if (t.value === "[") bDepth++;
                    else if (t.value === "]") bDepth = Math.max(0, bDepth - 1);
                    else if (t.value === "{") brDepth++;
                    else if (t.value === "}") {
                      if (brDepth === 0) {
                        end = k - 1;
                        break;
                      }
                      brDepth--;
                    } else if (t.value === ";" && pDepth === 0 && bDepth === 0 && brDepth === 0) {
                      end = k;
                      break;
                    }
                  }
                }
                range = { start: forIdx, end };
              }
            } else {
              range = enclosingBlock[i];
            }
          } else {
            range = enclosingBlock[i];
          }
        }
        addScopedBindings(scoped, names, range);
      }
      continue;
    }

    if (tok.value === "function" || tok.value === "class") {
      let cursor = i + 1;
      if (tokens[cursor]?.type === "punct" && tokens[cursor].value === "*") cursor++;
      if (tokens[cursor]?.type === "ident") {
        addScopedBindings(scoped, [tokens[cursor].value], enclosingBlock[i]);
        cursor++;
      }
      if (tok.value === "function" && tokens[cursor]?.type === "punct" && tokens[cursor].value === "(") {
        const parenOpen = cursor;
        const parenClose = matchingClose.get(parenOpen);
        const params = new Set<string>();
        collectBindingIdentifiers(tokens, parenOpen + 1, new Set([")"]), params);
        if (params.size > 0 && parenClose !== undefined) {
          const bodyOpen = tokens[parenClose + 1];
          const bodyEnd =
            bodyOpen?.type === "punct" && bodyOpen.value === "{"
              ? matchingClose.get(parenClose + 1) ?? lastIdx
              : parenClose;
          addScopedBindings(scoped, params, { start: parenOpen, end: bodyEnd });
        }
      }
      continue;
    }

    if (tok.value === "catch" && tokens[i + 1]?.type === "punct" && tokens[i + 1].value === "(") {
      const parenOpen = i + 1;
      const parenClose = matchingClose.get(parenOpen);
      const params = new Set<string>();
      collectBindingIdentifiers(tokens, parenOpen + 1, new Set([")"]), params);
      if (params.size > 0 && parenClose !== undefined) {
        const bodyOpen = tokens[parenClose + 1];
        const bodyEnd =
          bodyOpen?.type === "punct" && bodyOpen.value === "{"
            ? matchingClose.get(parenClose + 1) ?? lastIdx
            : parenClose;
        addScopedBindings(scoped, params, { start: i, end: bodyEnd });
      }
      continue;
    }

    if (tokens[i + 1]?.type === "punct" && tokens[i + 1].value === "=>") {
      const afterArrow = i + 2;
      const bodyEnd =
        tokens[afterArrow]?.type === "punct" && tokens[afterArrow].value === "{"
          ? matchingClose.get(afterArrow) ?? lastIdx
          : findArrowExpressionEnd(tokens, afterArrow);
      addScopedBindings(scoped, [tok.value], { start: i, end: bodyEnd });
      continue;
    }
  }

  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type === "punct" && tokens[i].value === "(") {
      const parenClose = matchingClose.get(i);
      if (parenClose !== undefined && tokens[parenClose + 1]?.type === "punct" && tokens[parenClose + 1].value === "=>") {
        const params = new Set<string>();
        collectBindingIdentifiers(tokens, i + 1, new Set([")"]), params);
        if (params.size > 0) {
          const afterArrow = parenClose + 2;
          const bodyEnd =
            tokens[afterArrow]?.type === "punct" && tokens[afterArrow].value === "{"
              ? matchingClose.get(afterArrow) ?? lastIdx
              : findArrowExpressionEnd(tokens, afterArrow);
          addScopedBindings(scoped, params, { start: i, end: bodyEnd });
        }
      }
    }
  }

  return scoped;
}

function scanSandboxApis(body: string, bodyStartLine: number): StaticIssue[] {
  const issues: StaticIssue[] = [];
  const tokens = tokenizeJS(body, bodyStartLine);
  const scopedDecls = collectScopedDeclarations(tokens);

  const isMemberAccess = (idx: number): boolean => {
    const prev = tokens[idx - 1];
    return prev?.type === "punct" && (prev.value === "." || prev.value === "?.");
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type !== "ident") continue;
    if (isMemberAccess(i)) continue;

    const prev = tokens[i - 1];
    const next = tokens[i + 1];

    // Skip object literal property keys like `{ process: 1 }`.
    if (
      next?.type === "punct" &&
      next.value === ":" &&
      prev?.type === "punct" &&
      (prev.value === "{" || prev.value === ",")
    ) {
      continue;
    }

    if (tok.value === "require") {
      const isDecl = prev?.type === "ident" && prev.value === "function";
      if (!isDecl && !isDeclaredAt(scopedDecls, tok.value, i) && next?.type === "punct" && next.value === "(") {
        issues.push({
          kind: "sandbox_api",
          message: "require() is not available in QuickJS codemode sandbox",
          line: tok.line,
          column: tok.column,
        });
      }
      continue;
    }

    if (tok.value === "import") {
      if (next?.type === "punct" && next.value === "(") {
        issues.push({
          kind: "sandbox_api",
          message: "Dynamic import() is not available in QuickJS codemode sandbox",
          line: tok.line,
          column: tok.column,
        });
        continue;
      }
      if (
        next &&
        (next.type === "string" ||
          (next.type === "punct" && (next.value === "{" || next.value === "*")) ||
          next.type === "ident")
      ) {
        // Confirm static ES import syntax: `import "..."` or `import ... from`.
        let isStaticImport = next.type === "string";
        if (!isStaticImport) {
          for (let j = i + 1; j < Math.min(tokens.length, i + 40); j++) {
            const ahead = tokens[j];
            if (ahead.type === "punct" && ahead.value === ";") break;
            if (ahead.type === "ident" && ahead.value === "from") {
              isStaticImport = true;
              break;
            }
          }
        }
        if (isStaticImport) {
          issues.push({
            kind: "sandbox_api",
            message: "ES import syntax is not available in QuickJS codemode sandbox",
            line: tok.line,
            column: tok.column,
          });
        }
      }
      continue;
    }

    if (SANDBOX_FORBIDDEN_IDENTIFIERS.has(tok.value) && !isDeclaredAt(scopedDecls, tok.value, i)) {
      issues.push({
        kind: "sandbox_api",
        message: `${tok.value} is not available in QuickJS codemode sandbox`,
        line: tok.line,
        column: tok.column,
      });
    }
  }

  return issues;
}

// Pass 1: strip outer markdown code fences.
function stripCodeFence(code: string): string {
  const match = /^\s*```([a-zA-Z0-9_-]*)[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*\s*$/.exec(code);
  if (!match) return code;

  const lang = match[1].toLowerCase();
  if (!FENCE_ALLOWED_LANGS.has(lang)) return code;

  const inner = match[2];
  // Avoid stripping if an inner line closes the fence prematurely outside a nested pair.
  const fenceLines = inner.split(/\r?\n/).filter((line) => /^\s*```/.test(line)).length;
  if (fenceLines % 2 !== 0) return code;

  return inner;
}

function normalizeOptionsJson(raw: string): string {
  const trimmed = raw.trim();
  try {
    return JSON.stringify(JSON.parse(trimmed));
  } catch {
    // Try single quotes -> double quotes and quoting known bare keys.
    const candidate = trimmed
      .replace(/([{,]\s*)(max_output_tokens|timeout_ms)(\s*:)/g, '$1"$2"$3')
      .replace(/'/g, '"');
    try {
      return JSON.stringify(JSON.parse(candidate));
    } catch {
      return trimmed;
    }
  }
}

// Pass 2: normalize @options syntax, move misplaced lines to line 1, and deduplicate.
function normalizeOptionsLine(code: string): string {
  const lineEnding = code.includes("\r\n") ? "\r\n" : "\n";
  const tokens = tokenizeJS(code, 1);
  const literalRanges: Array<{ start: number; end: number }> = [];
  for (const tok of tokens) {
    if (
      tok.type === "string" ||
      tok.type === "template_head" ||
      tok.type === "template_middle" ||
      tok.type === "template_tail" ||
      tok.type === "regex"
    ) {
      literalRanges.push({ start: tok.start, end: tok.end });
    }
  }

  const lines: string[] = [];
  const lineStarts: number[] = [];
  let cursor = 0;
  while (cursor <= code.length) {
    const lfIdx = code.indexOf("\n", cursor);
    if (lfIdx === -1) {
      lines.push(code.slice(cursor));
      lineStarts.push(cursor);
      break;
    }
    const lineEnd = lfIdx > cursor && code[lfIdx - 1] === "\r" ? lfIdx - 1 : lfIdx;
    lines.push(code.slice(cursor, lineEnd));
    lineStarts.push(cursor);
    cursor = lfIdx + 1;
  }

  const isInsideLiteral = (pos: number): boolean => {
    for (const range of literalRanges) {
      if (range.start <= pos && pos < range.end) return true;
      if (range.start > pos) break;
    }
    return false;
  };

  let firstNormalized: string | undefined;
  let foundAny = false;
  let modified = false;
  const keptLines: string[] = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const firstNonWs = lineStarts[idx] + (line.length - line.trimStart().length);
    if (isInsideLiteral(firstNonWs)) {
      keptLines.push(line);
      continue;
    }

    const match = OPTIONS_ANY_LINE_RE.exec(line);
    if (!match) {
      keptLines.push(line);
      continue;
    }

    foundAny = true;
    const isBlockComment = match[2] !== undefined;
    const rawValue = (match[1] ?? match[2] ?? "").trim();
    let jsonText = rawValue;
    let reparsed = false;
    try {
      JSON.parse(rawValue);
    } catch {
      const normalized = normalizeOptionsJson(rawValue);
      if (normalized !== rawValue) {
        jsonText = normalized;
        reparsed = true;
      }
    }
    const canonical = `// @options: ${jsonText}`;

    if (firstNormalized === undefined) {
      firstNormalized = canonical;
      if (idx !== 0 || isBlockComment || reparsed || !OPTIONS_LINE_RE.test(line)) modified = true;
    } else {
      // Duplicate @options line.
      modified = true;
    }
  }

  if (!foundAny || !modified || firstNormalized === undefined) return code;

  // Trim leading blank lines created by relocating an @options line.
  while (keptLines.length > 0 && keptLines[0].trim() === "" && lines[0].trim() === "") {
    keptLines.shift();
  }

  return [firstNormalized, ...keptLines].join(lineEnding);
}

function findMatchingToken(tokens: Token[], startIdx: number, open: string, close: string): number {
  let depth = 0;
  for (let i = startIdx; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type === "punct" && tok.value === open) depth++;
    else if (tok.type === "punct" && tok.value === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// Pass 3: unwrap top-level zero-arg async IIFEs when syntax remains valid.
function unwrapAsyncIife(code: string): string {
  const parsed = parseOptionsLine(code);
  const body = parsed.body;
  const tokens = tokenizeJS(body, parsed.bodyStartLine);
  if (tokens.length < 9) return code;

  // Must start with `(` `async`
  if (tokens[0].type !== "punct" || tokens[0].value !== "(") return code;
  if (tokens[1].type !== "ident" || tokens[1].value !== "async") return code;

  let bodyOpenIdx = -1;
  let innerCloseParenIdx = -1;
  let callOpenIdx = -1;
  let callCloseIdx = -1;

  // Form A: (async () => { ... })();
  if (
    tokens[2].type === "punct" &&
    tokens[2].value === "(" &&
    tokens[3].type === "punct" &&
    tokens[3].value === ")" &&
    tokens[4].type === "punct" &&
    tokens[4].value === "=>" &&
    tokens[5].type === "punct" &&
    tokens[5].value === "{"
  ) {
    bodyOpenIdx = 5;
  } else if (tokens[2].type === "ident" && tokens[2].value === "function") {
    // Form B: (async function [name]() { ... })();
    let cursor = 3;
    if (tokens[cursor]?.type === "ident") cursor++;
    if (
      tokens[cursor]?.type === "punct" &&
      tokens[cursor].value === "(" &&
      tokens[cursor + 1]?.type === "punct" &&
      tokens[cursor + 1].value === ")" &&
      tokens[cursor + 2]?.type === "punct" &&
      tokens[cursor + 2].value === "{"
    ) {
      bodyOpenIdx = cursor + 2;
    }
  }

  if (bodyOpenIdx === -1) return code;

  const bodyCloseIdx = findMatchingToken(tokens, bodyOpenIdx, "{", "}");
  if (bodyCloseIdx === -1) return code;

  // Variant 1: (async () => { ... })();
  if (
    tokens[bodyCloseIdx + 1]?.type === "punct" &&
    tokens[bodyCloseIdx + 1].value === ")" &&
    tokens[bodyCloseIdx + 2]?.type === "punct" &&
    tokens[bodyCloseIdx + 2].value === "(" &&
    tokens[bodyCloseIdx + 3]?.type === "punct" &&
    tokens[bodyCloseIdx + 3].value === ")"
  ) {
    innerCloseParenIdx = bodyCloseIdx + 1;
    callOpenIdx = bodyCloseIdx + 2;
    callCloseIdx = bodyCloseIdx + 3;
  } else if (
    // Variant 2: (async () => { ... }());
    tokens[bodyCloseIdx + 1]?.type === "punct" &&
    tokens[bodyCloseIdx + 1].value === "(" &&
    tokens[bodyCloseIdx + 2]?.type === "punct" &&
    tokens[bodyCloseIdx + 2].value === ")" &&
    tokens[bodyCloseIdx + 3]?.type === "punct" &&
    tokens[bodyCloseIdx + 3].value === ")"
  ) {
    callOpenIdx = bodyCloseIdx + 1;
    callCloseIdx = bodyCloseIdx + 2;
    innerCloseParenIdx = bodyCloseIdx + 3;
  }

  if (callOpenIdx === -1 || callCloseIdx === -1 || innerCloseParenIdx === -1) return code;

  const lastIdx = Math.max(callCloseIdx, innerCloseParenIdx);
  const trailing = tokens.slice(lastIdx + 1);
  if (trailing.length > 1) return code;
  if (trailing.length === 1 && !(trailing[0].type === "punct" && trailing[0].value === ";")) return code;

  const innerRaw = body.slice(tokens[bodyOpenIdx].end, tokens[bodyCloseIdx].start);
  const innerTrimmed = innerRaw.replace(/^\r?\n/, "").replace(/\r?\n[ \t]*$/, "").trim();
  if (innerTrimmed.length === 0) return code;

  if (checkSyntax(innerTrimmed, parsed.bodyStartLine)) return code;

  return parsed.optionsLine !== undefined ? `${parsed.optionsLine}\n${innerTrimmed}` : innerTrimmed;
}

// Pass 4: escape raw newlines inside single/double-quoted string literals ONLY on syntax error.
function repairMultilineStrings(code: string): string {
  const parsed = parseOptionsLine(code);
  if (!checkSyntax(parsed.body, parsed.bodyStartLine)) return code;

  const body = parsed.body;
  const out: string[] = [];
  let i = 0;
  let changed = false;
  const templateBraceStack: number[] = [];
  let mode: "code" | "single" | "double" | "template" | "line_comment" | "block_comment" = "code";
  let prevToken: { type: Token["type"]; value: string } | undefined;

  while (i < body.length) {
    const ch = body[i];
    const next = body[i + 1];

    if (mode === "line_comment") {
      out.push(ch);
      if (ch === "\n") mode = "code";
      i++;
      continue;
    }

    if (mode === "block_comment") {
      out.push(ch);
      if (ch === "*" && next === "/") {
        out.push("/");
        i += 2;
        mode = "code";
        continue;
      }
      i++;
      continue;
    }

    if (mode === "single" || mode === "double") {
      const quote = mode === "single" ? "'" : '"';
      if (ch === "\\" && i + 1 < body.length) {
        out.push(ch, next);
        i += 2;
        continue;
      }
      if (ch === "\r" && next === "\n") {
        out.push("\\n");
        changed = true;
        i += 2;
        continue;
      }
      if (ch === "\n") {
        out.push("\\n");
        changed = true;
        i++;
        continue;
      }
      if (ch === "\r") {
        out.push("\\r");
        changed = true;
        i++;
        continue;
      }
      out.push(ch);
      if (ch === quote) {
        mode = "code";
        prevToken = { type: "string", value: "" };
      }
      i++;
      continue;
    }

    if (mode === "template") {
      if (ch === "\\" && i + 1 < body.length) {
        out.push(ch, next);
        i += 2;
        continue;
      }
      if (ch === "`") {
        out.push(ch);
        mode = "code";
        prevToken = { type: "string", value: "" };
        i++;
        continue;
      }
      if (ch === "$" && next === "{") {
        out.push("${");
        templateBraceStack.push(0);
        mode = "code";
        prevToken = { type: "template_head", value: "${" };
        i += 2;
        continue;
      }
      out.push(ch);
      i++;
      continue;
    }

    // Normal code mode
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\v") {
      out.push(ch);
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      out.push("//");
      i += 2;
      mode = "line_comment";
      continue;
    }
    if (ch === "/" && next === "*") {
      out.push("/*");
      i += 2;
      mode = "block_comment";
      continue;
    }
    if (ch === "/" && canStartRegex(prevToken as Token | undefined)) {
      out.push("/");
      i++;
      let inCharClass = false;
      while (i < body.length) {
        const c = body[i];
        if (c === "\\" && i + 1 < body.length) {
          out.push(c, body[i + 1]);
          i += 2;
          continue;
        }
        if (c === "[") {
          inCharClass = true;
          out.push(c);
          i++;
          continue;
        }
        if (c === "]") {
          inCharClass = false;
          out.push(c);
          i++;
          continue;
        }
        if (c === "/" && !inCharClass) {
          out.push(c);
          i++;
          while (i < body.length && isIdentPart(body[i])) {
            out.push(body[i]);
            i++;
          }
          break;
        }
        out.push(c);
        i++;
        if (c === "\n") break;
      }
      prevToken = { type: "regex", value: "" };
      continue;
    }
    if (ch === "'") {
      out.push(ch);
      mode = "single";
      i++;
      continue;
    }
    if (ch === '"') {
      out.push(ch);
      mode = "double";
      i++;
      continue;
    }
    if (ch === "`") {
      out.push(ch);
      mode = "template";
      i++;
      continue;
    }
    if (ch === "{" && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1]++;
      out.push(ch);
      prevToken = { type: "punct", value: "{" };
      i++;
      continue;
    }
    if (ch === "}" && templateBraceStack.length > 0) {
      const top = templateBraceStack[templateBraceStack.length - 1];
      out.push(ch);
      if (top > 0) {
        templateBraceStack[templateBraceStack.length - 1] = top - 1;
        prevToken = { type: "punct", value: "}" };
      } else {
        templateBraceStack.pop();
        mode = "template";
      }
      i++;
      continue;
    }
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < body.length && isIdentPart(body[i])) i++;
      const ident = body.slice(start, i);
      out.push(ident);
      prevToken = { type: "ident", value: ident };
      continue;
    }
    if (isDigit(ch)) {
      const start = i;
      i++;
      while (i < body.length && (isIdentPart(body[i]) || body[i] === ".")) i++;
      const num = body.slice(start, i);
      out.push(num);
      prevToken = { type: "other", value: num };
      continue;
    }
    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      const op = ch + next;
      out.push(op);
      prevToken = { type: "punct", value: op };
      i += 2;
      continue;
    }

    out.push(ch);
    prevToken = { type: "punct", value: ch };
    i++;
  }

  if (!changed) return code;
  const repairedBody = out.join("");
  if (checkSyntax(repairedBody, parsed.bodyStartLine)) return code;

  return parsed.optionsLine !== undefined ? `${parsed.optionsLine}\n${repairedBody}` : repairedBody;
}

// Pass 5: replace `tools.api(` outside comments/strings/regexes with `api(`.
function fixToolsApiCalls(code: string): string {
  const tokens = tokenizeJS(code, 1);
  const replacements: Array<{ start: number; end: number; text: string }> = [];

  for (let i = 0; i + 3 < tokens.length; i++) {
    const t0 = tokens[i];
    const t1 = tokens[i + 1];
    const t2 = tokens[i + 2];
    const t3 = tokens[i + 3];
    const prev = tokens[i - 1];

    if (prev?.type === "punct" && (prev.value === "." || prev.value === "?.")) continue;
    if (
      t0.type === "ident" &&
      t0.value === "tools" &&
      t1.type === "punct" &&
      t1.value === "." &&
      t2.type === "ident" &&
      t2.value === "api" &&
      t3.type === "punct" &&
      t3.value === "("
    ) {
      replacements.push({ start: t0.start, end: t2.end, text: "api" });
    }
  }

  if (replacements.length === 0) return code;

  let result = code;
  for (let idx = replacements.length - 1; idx >= 0; idx--) {
    const r = replacements[idx];
    result = result.slice(0, r.start) + r.text + result.slice(r.end);
  }
  return result;
}

/** Run optional deterministic normalization passes and static QuickJS diagnosis. */
export function runStaticCheck(
  rawCode: string,
  options?: { runPasses?: boolean },
): StaticCheckResult {
  let code = rawCode;
  const passes: string[] = [];

  if (options?.runPasses !== false) {
    const stepList: Array<{ name: string; fn: (input: string) => string }> = [
      { name: "strip-code-fence", fn: stripCodeFence },
      { name: "normalize-options-line", fn: normalizeOptionsLine },
      { name: "unwrap-iife", fn: unwrapAsyncIife },
      { name: "repair-multiline-string", fn: repairMultilineStrings },
      { name: "fix-tools-api", fn: fixToolsApiCalls },
    ];

    for (const step of stepList) {
      const next = step.fn(code);
      if (next !== code) {
        code = next;
        passes.push(step.name);
      }
    }
  }

  const parsed = parseOptionsLine(code);
  const issues: StaticIssue[] = [];

  if (parsed.optionsError) {
    issues.push(parsed.optionsError);
  }

  // Run syntax check unless the entire script is empty (already reported as options error).
  if (parsed.body.trim().length > 0) {
    const syntaxIssue = checkSyntax(parsed.body, parsed.bodyStartLine);
    if (syntaxIssue) issues.push(syntaxIssue);
    issues.push(...scanSandboxApis(parsed.body, parsed.bodyStartLine));
  }

  return {
    code,
    originalCode: rawCode,
    passes,
    changed: code !== rawCode,
    issues,
    ok: issues.length === 0,
  };
}
