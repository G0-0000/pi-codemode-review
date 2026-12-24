import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildSchemaFallbackDecl,
  extractAgentIntentFromBranch,
  extractCodemodeSectionFromBranch,
  extractReferencedToolNames,
  findClosestToolNames,
  parseCodemodeSection,
  selectToolContext,
} from "./codemode-context.ts";
import type { CallableToolSummary } from "./types.ts";

const SAMPLE_SECTION = `<codemode>

### \`read\`
Read file contents with line numbers.

- Use read instead of cat.

codemode tool declaration:
\`\`\`ts
declare const tools: { read(args: {
  // Path to the file
  path: string;
  // Optional hashline flag
  with_hashline_tag?: boolean;
}): Promise<string | { hashline_tag: string; text: string; }>; };
\`\`\`

### \`bash\`
Execute shell commands.

codemode tool declaration:
\`\`\`ts
declare const tools: { bash(args: {
  // Shell command to run
  command: string;
  // Human-readable description
  description: string;
}): Promise<{ exit_code: number; output: string; truncated: boolean; }>; };
\`\`\`

### \`grep\`
Search for regex pattern.

codemode tool declaration:
\`\`\`ts
declare const tools: { grep(args: {
  // Glob filter
  include?: string;
  pattern: string;
}): Promise<string>; };
\`\`\`

</codemode>`;

const TOOLS: CallableToolSummary[] = [
  { name: "read", description: "Read file", paramKeys: ["path", "with_hashline_tag"] },
  { name: "bash", description: "Run shell", paramKeys: ["command", "description"] },
  { name: "grep", description: "Search", paramKeys: ["pattern", "include"] },
  {
    name: "custom_check",
    description: "Run custom check",
    parameters: {
      type: "object",
      properties: {
        target: { type: "string" },
        strict: { type: "boolean" },
      },
      required: ["target"],
    },
    outputSchema: {
      type: "object",
      properties: { ok: { type: "boolean" } },
      required: ["ok"],
    },
    promptGuidelines: ["Prefer strict mode."],
  },
];

test("parseCodemodeSection extracts fullBlock, tsDecl, and comment-free compactDecl", () => {
  const parsed = parseCodemodeSection(SAMPLE_SECTION);
  assert.equal(parsed.size, 3);
  const bash = parsed.get("bash");
  assert.ok(bash);
  assert.match(bash.fullBlock, /### `bash`/);
  assert.match(bash.tsDecl, /\/\/ Human-readable description/);
  assert.doesNotMatch(bash.compactDecl, /\/\/ Human-readable description/);
  assert.match(bash.compactDecl, /description: string;/);
  assert.match(bash.compactDecl, /exit_code: number;/);
});

test("extractCodemodeSectionFromBranch replays updates and null clears", () => {
  assert.equal(
    extractCodemodeSectionFromBranch([
      { sections: { codemode: "first" } },
      { message: { sections: { codemode: "second" } } },
    ]),
    "second",
  );
  assert.equal(
    extractCodemodeSectionFromBranch([
      { sections: { codemode: "first" } },
      { message: { sections: { codemode: null } } },
    ]),
    undefined,
  );
  assert.equal(
    extractCodemodeSectionFromBranch([
      { sections: { codemode: "first" } },
      { message: { sections: { other: "unrelated" } } },
    ]),
    "first",
  );
  assert.equal(extractCodemodeSectionFromBranch([]), undefined);
});

test("extractReferencedToolNames detects dot, bracket, destructure, and ignores comments/strings", () => {
  const code = `
    // tools.ignoredComment()
    const s = "tools.ignoredString()";
    const { bash, read: readFile } = tools;
    const a = await tools.grep({ pattern: "x" });
    const b = await tools["aft_outline"]({ target: ["a.ts"] });
    const c = obj.tools.notGlobal();
  `;
  assert.deepEqual(extractReferencedToolNames(code), [
    "bash",
    "read",
    "grep",
    "aft_outline",
  ]);
});

test("findClosestToolNames suggests aliases and edit-distance matches", () => {
  const known = ["read", "bash", "grep", "ls", "aft_outline"];
  assert.ok(findClosestToolNames("exec", known, 2).includes("bash"));
  assert.ok(findClosestToolNames("grepp", known, 2).includes("grep"));
  assert.ok(findClosestToolNames("readFile", known, 2).includes("read"));
});

test("buildSchemaFallbackDecl preserves required vs optional and outputSchema", () => {
  const decl = buildSchemaFallbackDecl(TOOLS[3]);
  assert.ok(decl);
  assert.equal(
    decl,
    "declare const tools: { custom_check(args: { target: string; strict?: boolean }): Promise<{ ok: boolean }>; };",
  );
});

test("selectToolContext slices referenced declarations for JEV and full/candidate blocks for repair", () => {
  const code = `const out = await tools.exec({ command: "ls" });\nconst x = await tools.custom_check({ target: "a" });\nreturn { out, x };`;
  const ctx = selectToolContext({
    code,
    callableTools: TOOLS,
    codemodeSection: SAMPLE_SECTION,
    contextMode: "referenced",
  });

  // custom_check matched directly (schema fallback); exec suggested bash as closest candidate.
  assert.equal(ctx.referencedDeclsForJudge.length, 1);
  assert.match(ctx.referencedDeclsForJudge[0], /custom_check/);
  assert.match(ctx.repairToolContext, /### `custom_check`/);
  assert.match(ctx.repairToolContext, /Prefer strict mode\./);
  assert.match(ctx.repairToolContext, /### `bash`/);
  assert.match(ctx.repairToolContext, /Other callable tools:/);
  assert.match(ctx.repairToolContext, /- read\(path, with_hashline_tag\)/);
  assert.doesNotMatch(ctx.repairToolContext, /### `grep`/);

  const fullCtx = selectToolContext({
    code,
    callableTools: TOOLS,
    codemodeSection: SAMPLE_SECTION,
    contextMode: "full",
  });
  assert.match(fullCtx.repairToolContext, /### `grep`/);
});

test("extractAgentIntentFromBranch matches exact toolCallId and extracts thinking/text", () => {
  const branch = [
    {
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "old turn thinking" },
          { type: "text", text: "old turn text" },
          { type: "toolCall", id: "tc-old", name: "codemode" },
        ],
      },
    },
    {
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Inspect package.json scripts" },
          { type: "text", text: "Reading package.json now." },
          { type: "toolCall", id: "tc-target", name: "codemode" },
        ],
      },
    },
    {
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "later turn thinking" },
          { type: "toolCall", id: "tc-later", name: "codemode" },
        ],
      },
    },
  ];

  assert.equal(
    extractAgentIntentFromBranch(branch, "tc-target"),
    "[thinking]\nInspect package.json scripts\n\n[assistant text]\nReading package.json now.",
  );
  assert.equal(
    extractAgentIntentFromBranch(branch, "tc-later"),
    "[thinking]\nlater turn thinking",
  );
  assert.equal(extractAgentIntentFromBranch(branch, "tc-missing"), undefined);
});

test("extractAgentIntentFromBranch handles text-only and ignores empty/whitespace thinking", () => {
  const branch = [
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "   \n  " },
        { type: "text", text: "Checking config." },
        { type: "toolCall", id: "tc-text", name: "codemode" },
      ],
    },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "   " },
        { type: "toolCall", id: "tc-empty", name: "codemode" },
      ],
    },
  ];

  assert.equal(extractAgentIntentFromBranch(branch, "tc-text"), "[assistant text]\nChecking config.");
  assert.equal(extractAgentIntentFromBranch(branch, "tc-empty"), undefined);
  assert.equal(extractAgentIntentFromBranch(branch, ""), undefined);
});
