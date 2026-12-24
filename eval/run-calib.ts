// Quantitative calibration & evaluation runner for pi-codemode-review prompts.
// Evaluates:
//   1) JEV 4-class defect_route confusion matrix + binary threshold sweep (0.50-0.90)
//   2) Program patcher accuracy & mock sandbox execution
//   3) Repair LLM (repairers[0]) static check + mock sandbox execution + token/cost summary
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { loadConfig } from "../src/config.ts";
import { parseOptionsLine, runStaticCheck } from "../src/static-check.ts";
import { tryProgramPatch } from "../src/program-patcher.ts";
import { judgeScript } from "../src/judge.ts";
import { repairScript } from "../src/repair.ts";
import { createSelfhostClassifyFn } from "../src/selfhost-jev.ts";
import { selectToolContext } from "../src/codemode-context.ts";
import type {
  CallableToolSummary,
  JudgeResult,
  JudgeRoute,
  RepairResult,
  StaticCheckResult,
} from "../src/types.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PI_DIST_ENTRY =
  process.env.PI_DIST_ENTRY?.trim() ||
  "/nix/store/3vr2v460qbfnhvbg1nz27jv6ibqvrifa-pi-1.11.0/lib/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js";

type EvalCase = {
  id: string;
  group: JudgeRoute;
  expectedRoute: JudgeRoute;
  expectStaticError: boolean;
  codemodeSectionKey?: string;
  description: string;
  code: string;
  mockExecExpect?: { mustReturn?: boolean; expectSubstring?: string };
};

type EvalDataset = {
  callableTools: CallableToolSummary[];
  codemodeSections?: Record<string, string>;
  cases: EvalCase[];
};

type CaseEvalResult = {
  id: string;
  group: JudgeRoute;
  expectedRoute: JudgeRoute;
  expectStaticError: boolean;
  description: string;
  staticCheck: StaticCheckResult;
  judge: JudgeResult;
  programPatch?: {
    patched: boolean;
    patches: string[];
    reason?: string;
    staticOk: boolean;
    sandboxExecOk: boolean;
    sandboxError?: string;
  };
  repair?: {
    repaired: boolean;
    modelUsed?: string;
    error?: string;
    latencyMs: number;
    tokens: number;
    costUsd: number;
    staticOk: boolean;
    sandboxExecOk: boolean;
    sandboxError?: string;
    repairedCode?: string;
  };
};

type BinaryMetrics = {
  threshold: number;
  tp: number;
  fp: number;
  fn: number;
  tn: number;
  precision: number | null;
  recall: number | null;
  f1: number | null;
};

const ROUTES: JudgeRoute[] = [
  "clean",
  "program_fixable",
  "llm_repairable",
  "unclear_intent",
];
const THRESHOLDS = [0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9];

function parseArgs(argv: string[]): { outDir: string; tag: string } {
  let outDir = process.env.PI_EVAL_OUT_DIR?.trim() || join(REPO_ROOT, "eval", "out");
  let tag = "baseline";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--out" && argv[i + 1]) {
      outDir = argv[++i];
    } else if (argv[i] === "--tag" && argv[i + 1]) {
      tag = argv[++i];
    }
  }
  return { outDir, tag };
}

function escapeMd(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function truncate(text: string, max = 140): string {
  const s = text.replace(/\s+/g, " ").trim();
  return s.length <= max ? s : `${s.slice(0, max - 3)}...`;
}

const MOCK_SANDBOX_WORKER_SOURCE = `
import { parentPort, workerData } from "node:worker_threads";
import vm from "node:vm";

(async () => {
  const { body, mustReturn, sectionKey } = workerData;
  const isAft = sectionKey === "aft_scout";
  const outputs = [];
  const storeMap = new Map();
  let exited = false;
  const EXIT_SENTINEL = Symbol("exit");

  const tools = {
    async read(args) {
      if (!args || typeof args.path !== "string") {
        throw new Error("read requires string path");
      }
      if (isAft && args.with_hashline_tag === true) {
        return { hashline_tag: "abc123", text: "1|line1\\n2|line2\\n3|line3" };
      }
      if (args.path.endsWith(".json")) {
        return '{"name":"demo","version":"1.0.0"}';
      }
      return '{"name":"demo","version":"1.0.0"}\\nline2\\nline3';
    },
    async bash(args) {
      if (!args || typeof args.command !== "string") {
        throw new Error("bash requires string command");
      }
      if (isAft && (typeof args.description !== "string" || args.description.trim() === "")) {
        throw new Error("bash requires non-empty string description");
      }
      return {
        output: '{"ok":true}\\n',
        truncated: false,
        exit_code: 0,
        wall_time_seconds: 0.05,
      };
    },
    async write(args) {
      if (!args || typeof args.path !== "string" || typeof args.content !== "string") {
        throw new Error("write requires string path and content");
      }
      return "wrote file";
    },
    async edit(args) {
      if (!args || typeof args.path !== "string" || !Array.isArray(args.edits)) {
        throw new Error("edit requires path and edits array");
      }
      return "edited file";
    },
    async grep(args) {
      if (!args || typeof args.pattern !== "string") {
        throw new Error("grep requires string pattern");
      }
      if (isAft && "glob" in args) {
        throw new Error("grep does not accept 'glob'; use 'include'");
      }
      return "src/a.ts:1:export const foo = 1;\\nsrc/b.ts:2:export const bar = 2;";
    },
    async find(args) {
      if (!args || typeof args.pattern !== "string") {
        throw new Error("find requires string pattern");
      }
      return "src/a.ts\\nsrc/b.ts";
    },
    async ls() {
      return "package.json\\nREADME.md\\nsrc/";
    },
    async aft_outline() {
      return "index.ts: main()";
    },
    async aft_zoom() {
      return "function main() {}";
    },
    async aft_search() {
      return "src/a.ts:1";
    },
    async ctx_search() {
      return "no hits";
    },
  };

  const sandbox = {
    tools,
    ALL_TOOLS: Object.keys(tools).map((name) => ({ name, description: name })),
    text(v) { outputs.push(v); },
    image(v) { outputs.push(v); },
    console: {
      log: (...args) => outputs.push(args.join(" ")),
      info: (...args) => outputs.push(args.join(" ")),
      warn: (...args) => outputs.push(args.join(" ")),
      error: (...args) => outputs.push(args.join(" ")),
      debug: (...args) => outputs.push(args.join(" ")),
    },
    exit() {
      exited = true;
      throw EXIT_SENTINEL;
    },
    store(k, v) {
      if (v === undefined) storeMap.delete(k);
      else storeMap.set(k, v);
    },
    load(k) {
      return storeMap.get(k);
    },
    async api(arg) {
      return "api(" + JSON.stringify(arg) + ")";
    },
    async searchTools() {
      return [{ name: "read", description: "read" }];
    },
    async describeTool(name) {
      return { name, description: name };
    },
    async describeNamespace(name) {
      return { name, tools: [] };
    },
  };

  try {
    const context = vm.createContext(sandbox);
    const script = new vm.Script("(async () => {\\n" + body + "\\n})()", {
      filename: "codemode-eval.js",
    });
    const ret = await script.runInContext(context, { timeout: 1000 });
    const hadOutput = ret !== undefined || outputs.length > 0;
    if (mustReturn && !hadOutput) {
      parentPort.postMessage({ ok: false, error: "script produced no return/text output", hadOutput: false });
      return;
    }
    parentPort.postMessage({ ok: true, hadOutput });
  } catch (err) {
    if (err === EXIT_SENTINEL && exited) {
      parentPort.postMessage({ ok: true, hadOutput: outputs.length > 0 });
      return;
    }
    parentPort.postMessage({
      ok: false,
      error: err instanceof Error ? err.name + ": " + err.message : String(err),
      hadOutput: outputs.length > 0,
    });
  }
})();
`;

/**
 * Execute candidate script in an isolated Worker thread + Node vm context with realistic
 * QuickJS codemode mocks. Hard-terminates the Worker on timeout so post-await infinite loops
 * cannot hang the eval runner.
 */
export async function mockSandboxExec(
  code: string,
  mustReturn = true,
  sectionKey = "default",
  timeoutMs = 1500,
): Promise<{ ok: boolean; error?: string; hadOutput: boolean }> {
  const parsed = parseOptionsLine(code);
  if (parsed.optionsError) {
    return { ok: false, error: `options: ${parsed.optionsError.message}`, hadOutput: false };
  }

  return await new Promise<{ ok: boolean; error?: string; hadOutput: boolean }>((resolveExec) => {
    let settled = false;
    const worker = new Worker(MOCK_SANDBOX_WORKER_SOURCE, {
      eval: true,
      workerData: { body: parsed.body, mustReturn, sectionKey },
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void worker.terminate();
      resolveExec({ ok: false, error: "mock exec timed out", hadOutput: false });
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    const finish = (outcome: { ok: boolean; error?: string; hadOutput: boolean }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      resolveExec(outcome);
    };

    worker.once("message", (msg: { ok: boolean; error?: string; hadOutput: boolean }) => {
      finish(msg);
    });
    worker.once("error", (err) => {
      finish({ ok: false, error: err instanceof Error ? `${err.name}: ${err.message}` : String(err), hadOutput: false });
    });
    worker.once("exit", (exitCode) => {
      if (!settled) {
        finish({ ok: false, error: `mock exec worker exited with code ${exitCode}`, hadOutput: false });
      }
    });
  });
}

function computeBinarySweep(results: readonly CaseEvalResult[]): BinaryMetrics[] {
  // Exclude unclear_intent from binary intervention precision/recall (tracked in 4x4 matrix).
  const evaluable = results.filter(
    (r) => !r.expectStaticError && r.expectedRoute !== "unclear_intent",
  );
  return THRESHOLDS.map((threshold) => {
    let tp = 0;
    let fp = 0;
    let fn = 0;
    let tn = 0;
    for (const r of evaluable) {
      const actualPos = r.expectedRoute === "program_fixable" || r.expectedRoute === "llm_repairable";
      const predPos =
        (r.judge.route === "program_fixable" || r.judge.route === "llm_repairable") &&
        r.judge.confidence >= threshold;
      if (actualPos && predPos) tp++;
      else if (!actualPos && predPos) fp++;
      else if (actualPos && !predPos) fn++;
      else tn++;
    }
    const precision = tp + fp > 0 ? tp / (tp + fp) : null;
    const recall = tp + fn > 0 ? tp / (tp + fn) : null;
    const f1 =
      precision !== null && recall !== null && precision + recall > 0
        ? (2 * precision * recall) / (precision + recall)
        : null;
    return { threshold, tp, fp, fn, tn, precision, recall, f1 };
  });
}

function fmtMetric(v: number | null): string {
  return v === null ? "—" : v.toFixed(3);
}

function renderReport(params: {
  tag: string;
  judgeModel: string;
  repairModel: string;
  activeThreshold: number;
  results: CaseEvalResult[];
  sweep: BinaryMetrics[];
}): string {
  const { tag, judgeModel, repairModel, activeThreshold, results, sweep } = params;
  const nonStatic = results.filter((r) => !r.expectStaticError);
  const judgeErrors = results.filter((r) => Boolean(r.judge.error)).length;

  // 4x4 confusion matrix on non-static cases (and separately all cases note)
  const matrix = new Map<string, number>();
  for (const r of nonStatic) {
    const key = `${r.expectedRoute}::${r.judge.route}`;
    matrix.set(key, (matrix.get(key) ?? 0) + 1);
  }

  const lines: string[] = [
    `# codemode-review Prompt 校准报告（${tag}）`,
    "",
    `- JEV 判定模型：\`${judgeModel}\``,
    `- 修复模型：\`${repairModel}\``,
    `- 样本总数：${results.length}（非静态错误 ${nonStatic.length}，静态错误 ${results.length - nonStatic.length}，JEV 错误 ${judgeErrors}）`,
    `- 现行配置阈值：\`${activeThreshold}\``,
    "",
    "## 1. JEV 四分类混淆矩阵（非静态错误样本，原始 argmax route）",
    "",
    "| expected \\ predicted | clean | program_fixable | llm_repairable | unclear_intent |",
    "|---|---:|---:|---:|---:|",
  ];

  for (const exp of ROUTES) {
    const counts = ROUTES.map((pred) => matrix.get(`${exp}::${pred}`) ?? 0);
    lines.push(`| ${exp} | ${counts.join(" | ")} |`);
  }

  lines.push(
    "",
    "## 2. 二分类介入阈值扫描（positive = `program_fixable | llm_repairable`, negative = `clean`, 排除 `unclear_intent` 与静态错）",
    "",
    "| threshold | TP | FP | FN | TN | precision | recall | F1 |",
    "|---:|---:|---:|---:|---:|---:|---:|---:|",
  );
  for (const row of sweep) {
    lines.push(
      `| ${row.threshold.toFixed(2)} | ${row.tp} | ${row.fp} | ${row.fn} | ${row.tn} | ${fmtMetric(row.precision)} | ${fmtMetric(row.recall)} | ${fmtMetric(row.f1)} |`,
    );
  }

  // Per-case JEV table for non-expected or low-confidence or errors
  const fpOrFn = nonStatic.filter((r) => {
    const activePredPos =
      (r.judge.route === "program_fixable" || r.judge.route === "llm_repairable") &&
      r.judge.confidence >= activeThreshold;
    const expectedPos = r.expectedRoute === "program_fixable" || r.expectedRoute === "llm_repairable";
    return r.judge.route !== r.expectedRoute || activePredPos !== expectedPos || Boolean(r.judge.error);
  });

  lines.push(
    "",
    `## 3. JEV 误判 / 跨类样本明细（现行阈值 \`${activeThreshold}\`）`,
    "",
  );
  if (fpOrFn.length === 0) {
    lines.push("全部非静态样本分类与二分类判定完全一致。");
  } else {
    lines.push(
      "| id | expected | predicted | conf | probs | latencyMs | description |",
      "|---|---|---|---:|---|---:|---|",
    );
    for (const r of fpOrFn) {
      const probs = r.judge.probabilities ? JSON.stringify(r.judge.probabilities) : r.judge.error ?? "—";
      lines.push(
        `| ${r.id} | ${r.expectedRoute} | ${r.judge.route} | ${r.judge.confidence.toFixed(2)} | \`${escapeMd(probs)}\` | ${r.judge.latencyMs} | ${escapeMd(r.description)} |`,
      );
    }
  }

  // Program patcher summary
  const progCases = results.filter((r) => r.programPatch !== undefined);
  const progPatched = progCases.filter((r) => r.programPatch!.patched).length;
  const progExecOk = progCases.filter((r) => r.programPatch!.sandboxExecOk).length;
  lines.push(
    "",
    `## 4. Program Patcher 确定性修补（${progCases.length} 例：patched=${progPatched}, sandboxOk=${progExecOk}）`,
    "",
    "| id | patched | patches | staticOk | sandboxOk | error / reason |",
    "|---|---|---|---|---|---|",
  );
  for (const r of progCases) {
    const p = r.programPatch!;
    lines.push(
      `| ${r.id} | ${p.patched} | ${p.patches.join(", ") || "—"} | ${p.staticOk} | ${p.sandboxExecOk} | ${escapeMd(p.sandboxError ?? p.reason ?? "—")} |`,
    );
  }

  // Repair LLM summary
  const repairCases = results.filter((r) => r.repair !== undefined);
  const repOk = repairCases.filter((r) => r.repair!.repaired).length;
  const repStaticOk = repairCases.filter((r) => r.repair!.staticOk).length;
  const repExecOk = repairCases.filter((r) => r.repair!.sandboxExecOk).length;
  const totalTokens = repairCases.reduce((sum, r) => sum + (r.repair!.tokens || 0), 0);
  const totalCost = repairCases.reduce((sum, r) => sum + (r.repair!.costUsd || 0), 0);
  const avgMs =
    repairCases.length > 0
      ? Math.round(repairCases.reduce((sum, r) => sum + r.repair!.latencyMs, 0) / repairCases.length)
      : 0;

  lines.push(
    "",
    `## 5. Repair LLM 修复评估（${repairCases.length} 例：repaired=${repOk}, staticOk=${repStaticOk}, sandboxOk=${repExecOk}, avgLatency=${avgMs}ms, totalTokens=${totalTokens}, totalCost=\$${totalCost.toFixed(6)}）`,
    "",
    "| id | staticErr | repaired | staticOk | sandboxOk | latencyMs | tokens | error | repairedSnippet |",
    "|---|---|---|---|---|---:|---:|---|---|",
  );
  for (const r of repairCases) {
    const rp = r.repair!;
    lines.push(
      `| ${r.id} | ${!r.staticCheck.ok} | ${rp.repaired} | ${rp.staticOk} | ${rp.sandboxExecOk} | ${rp.latencyMs} | ${rp.tokens} | ${escapeMd(rp.sandboxError ?? rp.error ?? "—")} | \`${escapeMd(truncate(rp.repairedCode ?? "—", 90))}\` |`,
    );
  }

  lines.push(
    "",
    `## 6. 静态预检覆盖（全部 ${results.length} 例）`,
    "",
    "| id | expectedStaticError | staticOk | passes | issues |",
    "|---|---|---|---|---|",
  );
  for (const r of results) {
    if (!r.expectStaticError && r.staticCheck.ok && r.staticCheck.passes.length === 0) continue;
    lines.push(
      `| ${r.id} | ${r.expectStaticError} | ${r.staticCheck.ok} | ${r.staticCheck.passes.join(", ") || "—"} | ${escapeMd(r.staticCheck.issues.map((i) => `${i.kind}:${i.message}`).join("; ") || "—")} |`,
    );
  }

  return `${lines.join("\n")}\n`;
}

async function main() {
  const { outDir, tag } = parseArgs(process.argv.slice(2));
  const datasetPath = join(dirname(new URL(import.meta.url).pathname), "cases.json");
  const dataset = JSON.parse(readFileSync(datasetPath, "utf8")) as EvalDataset;
  const config = loadConfig();
  const repairer = config.repairers[0];
  if (!repairer) {
    throw new Error("config.repairers[0] is required");
  }

  const pi = await import(PI_DIST_ENTRY);
  const agentDir = process.env.PI_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
  const settingsManager = pi.SettingsManager.create(REPO_ROOT, agentDir);

  let modelRegistry: any;
  let extensionError: unknown;
  const inlineExt = (api: any) => {
    api.on("session_start", async (_event: unknown, ctx: any) => {
      modelRegistry = ctx.modelRegistry;
    });
  };

  const loader = new pi.DefaultResourceLoader({
    cwd: REPO_ROOT,
    agentDir,
    settingsManager,
    noExtensions: true,
    extensionFactories: [{ name: "codemode-review-eval", factory: inlineExt }],
  });
  await loader.reload();
  const { session } = await pi.createAgentSession({
    cwd: REPO_ROOT,
    resourceLoader: loader,
    sessionManager: pi.SessionManager.inMemory(),
    settingsManager,
  });

  try {
    await session.bindExtensions({
      onError: (err: unknown) => {
        extensionError = err;
      },
    });
    if (extensionError) {
      throw extensionError instanceof Error ? extensionError : new Error(String(extensionError));
    }
    if (!modelRegistry) {
      throw new Error("modelRegistry was not captured from session_start");
    }

    const reg = modelRegistry;
    const selfhostClassifyFn = createSelfhostClassifyFn({
      clientPath: config.judge.selfhostClientPath!,
      upstreamsPath: config.judge.selfhostUpstreamsPath!,
    });
    const classifyFn = (model: unknown, context: unknown, options: unknown) =>
      reg.classify(model, context, options);
    const resolveClassifier = (p: string, m: string) => reg.findOfType("classifier", p, m);
    const resolveModel = (p: string, m: string) => reg.find(p, m);
    const completeFn = async (model: unknown, context: unknown, options: unknown) => {
      const stream = reg.streamSimple(model, context, options);
      return await stream.result();
    };

    const evalResults: CaseEvalResult[] = [];
    let judgeModelSeen = "selfhost/jev";

    console.log(`[eval:${tag}] running ${dataset.cases.length} cases...`);

    for (const c of dataset.cases) {
      const staticCheck = runStaticCheck(c.code, { runPasses: true });

      const sectionKey = c.codemodeSectionKey ?? "default";
      const codemodeSection = dataset.codemodeSections?.[sectionKey];
      const caseCallableTools =
        sectionKey === "aft_scout"
          ? dataset.callableTools.map((t) => {
              if (t.name === "bash") return { ...t, paramKeys: ["command", "description", "compressed", "timeout", "wait", "workdir", "background"] };
              if (t.name === "grep") return { ...t, paramKeys: ["pattern", "path", "include", "limit"] };
              if (t.name === "read") return { ...t, paramKeys: ["path", "offset", "limit", "startLine", "endLine", "with_hashline_tag"] };
              return t;
            })
          : dataset.callableTools;
      const toolContext = selectToolContext({
        code: staticCheck.code,
        callableTools: caseCallableTools,
        codemodeSection,
        contextMode: config.contextMode,
      });

      const judge = await judgeScript({
        code: staticCheck.code,
        callableTools: caseCallableTools,
        referencedToolDecls: toolContext.referencedDeclsForJudge,
        config: { ...config.judge, transport: "selfhost" },
        classifyFn,
        resolveClassifier,
        selfhostClassifyFn,
      });
      if (judge.modelUsed) judgeModelSeen = judge.modelUsed;

      const row: CaseEvalResult = {
        id: c.id,
        group: c.group,
        expectedRoute: c.expectedRoute,
        expectStaticError: c.expectStaticError,
        description: c.description,
        staticCheck,
        judge,
      };

      if (c.group === "program_fixable") {
        const patch = tryProgramPatch(staticCheck.code);
        const postStatic = runStaticCheck(patch.code, { runPasses: false });
        const exec = await mockSandboxExec(patch.code, c.mockExecExpect?.mustReturn ?? true, sectionKey);
        row.programPatch = {
          patched: patch.patched,
          patches: patch.patches,
          ...(patch.reason ? { reason: patch.reason } : {}),
          staticOk: postStatic.ok,
          sandboxExecOk: exec.ok,
          ...(exec.error ? { sandboxError: exec.error } : {}),
        };
      }

      if (c.group === "llm_repairable") {
        const rp: RepairResult = await repairScript({
          code: staticCheck.code,
          originalCode: c.code,
          ...(staticCheck.issues.length > 0 ? { staticIssues: staticCheck.issues } : {}),
          ...(staticCheck.ok ? { judge } : {}),
          callableTools: caseCallableTools,
          repairToolContext: toolContext.repairToolContext,
          repairer,
          completeFn,
          resolveModel,
        });
        const postStatic = runStaticCheck(rp.code, { runPasses: false });
        const exec = rp.repaired
          ? await mockSandboxExec(rp.code, c.mockExecExpect?.mustReturn ?? true, sectionKey)
          : { ok: false, error: rp.error ?? "not repaired", hadOutput: false };
        row.repair = {
          repaired: rp.repaired,
          ...(rp.modelUsed ? { modelUsed: rp.modelUsed } : {}),
          ...(rp.error ? { error: rp.error } : {}),
          latencyMs: rp.latencyMs,
          tokens: rp.usage?.totalTokens ?? 0,
          costUsd: rp.usage?.cost.total ?? 0,
          staticOk: rp.repaired && postStatic.ok,
          sandboxExecOk: exec.ok,
          ...(exec.error ? { sandboxError: exec.error } : {}),
          ...(rp.repaired ? { repairedCode: rp.code } : {}),
        };
      }

      evalResults.push(row);
      const tagSummary = [
        c.id,
        `exp=${c.expectedRoute}`,
        `jev=${judge.route}(${judge.confidence.toFixed(2)})`,
        judge.error ? `jErr=${truncate(judge.error, 40)}` : null,
        row.programPatch ? `patch=${row.programPatch.patched}/exec=${row.programPatch.sandboxExecOk}` : null,
        row.repair ? `rep=${row.repair.repaired}/exec=${row.repair.sandboxExecOk}` : null,
      ]
        .filter(Boolean)
        .join(" ");
      console.log(`  ${tagSummary}`);
    }

    const sweep = computeBinarySweep(evalResults);
    const report = renderReport({
      tag,
      judgeModel: judgeModelSeen,
      repairModel: `${repairer.provider}/${repairer.model}`,
      activeThreshold: config.judge.threshold,
      results: evalResults,
      sweep,
    });

    mkdirSync(outDir, { recursive: true });
    const jsonPath = join(outDir, `results-${tag}.json`);
    const mdPath = join(outDir, `report-${tag}.md`);
    writeFileSync(jsonPath, JSON.stringify({ tag, judgeModel: judgeModelSeen, repairModel: `${repairer.provider}/${repairer.model}`, results: evalResults, sweep }, null, 2), "utf8");
    writeFileSync(mdPath, report, "utf8");
    console.log(`[eval:${tag}] wrote ${mdPath} and ${jsonPath}`);
  } finally {
    session.dispose?.();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
