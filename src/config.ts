import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  JudgeConfig,
  JudgeTransport,
  ModelRef,
  ReasoningLevel,
  RepairContextMode,
  RepairerConfig,
  RetryPolicyConfig,
  ReviewConfig,
} from "./types.ts";

const REPAIR_CONTEXT_MODES: ReadonlySet<RepairContextMode> = new Set([
  "referenced",
  "full",
]);

export const DEFAULT_CONFIG_DIR = join(homedir(), ".pi", "agent", "codemode-review");
export const DEFAULT_CONFIG_PATH = join(DEFAULT_CONFIG_DIR, "config.json");
export const DEFAULT_AUDIT_LOG = join(DEFAULT_CONFIG_DIR, "audit.jsonl");
export const DEFAULT_SELFHOST_CLIENT_PATH = join(homedir(), "pi-subagent-jev", "jev", "client.ts");
export const DEFAULT_SELFHOST_UPSTREAMS_PATH = join(
  homedir(),
  ".pi",
  "agent",
  "jev-comp",
  "upstreams.json",
);

const JUDGE_TRANSPORTS: ReadonlySet<JudgeTransport> = new Set([
  "auto",
  "selfhost",
  "builtin",
]);

const REASONING_LEVELS: ReadonlySet<ReasoningLevel> = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export const DEFAULT_READ_ONLY_TOOLS: readonly string[] = [
  "read",
  "grep",
  "find",
  "ls",
  "aft_search",
  "aft_outline",
  "aft_zoom",
  "ast_grep_search",
  "aft_callgraph",
  "ctx_search",
  "ctx_expand",
  "jev_ask",
];

export const DEFAULT_CONFIG: ReviewConfig = {
  enabled: true,
  staticCheck: true,
  skipJudgeOnStaticError: true,
  contextMode: "referenced",
  judge: {
    enabled: true,
    transport: "auto",
    chain: [{ provider: "typesafe", model: "jev-latest" }],
    selfhostClientPath: DEFAULT_SELFHOST_CLIENT_PATH,
    selfhostUpstreamsPath: DEFAULT_SELFHOST_UPSTREAMS_PATH,
    threshold: 0.65,
    timeoutMs: 8000,
    maxCodeChars: 24000,
  },
  repairers: [
    {
      provider: "magpie",
      model: "cn-aliyuncs/deepseek-v4.1-flash-1214",
      reasoning: "low",
      timeoutMs: 20000,
      maxTokens: 8192,
    },
    {
      provider: "magpie",
      model: "kimi-coding/k3.2-flash",
      reasoning: "low",
      timeoutMs: 25000,
      maxTokens: 8192,
    },
  ],
  retryPolicy: {
    enabled: true,
    allowReadOnlyRetry: true,
    maxTotalLlmRepairs: 2,
    readOnlyTools: [...DEFAULT_READ_ONLY_TOOLS],
  },
  appendNoticeToResult: true,
  auditLog: DEFAULT_AUDIT_LOG,
};

type CacheEntry = {
  mtimeMs: number;
  size: number;
  config: ReviewConfig;
};

const configCache = new Map<string, CacheEntry>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function expandHomePath(rawPath: string): string {
  if (rawPath === "~") return homedir();
  if (rawPath.startsWith("~/")) return join(homedir(), rawPath.slice(2));
  return rawPath;
}

function cloneConfig(config: ReviewConfig, configPath?: string): ReviewConfig {
  return {
    enabled: config.enabled,
    staticCheck: config.staticCheck,
    skipJudgeOnStaticError: config.skipJudgeOnStaticError,
    contextMode: config.contextMode,
    judge: {
      enabled: config.judge.enabled,
      transport: config.judge.transport,
      chain: config.judge.chain.map((ref) => ({ provider: ref.provider, model: ref.model })),
      ...(config.judge.selfhostClientPath !== undefined
        ? { selfhostClientPath: config.judge.selfhostClientPath }
        : {}),
      ...(config.judge.selfhostUpstreamsPath !== undefined
        ? { selfhostUpstreamsPath: config.judge.selfhostUpstreamsPath }
        : {}),
      threshold: config.judge.threshold,
      timeoutMs: config.judge.timeoutMs,
      maxCodeChars: config.judge.maxCodeChars,
    },
    repairers: config.repairers.map((item) => ({ ...item })),
    retryPolicy: {
      enabled: config.retryPolicy.enabled,
      allowReadOnlyRetry: config.retryPolicy.allowReadOnlyRetry,
      maxTotalLlmRepairs: config.retryPolicy.maxTotalLlmRepairs,
      readOnlyTools: [...config.retryPolicy.readOnlyTools],
    },
    appendNoticeToResult: config.appendNoticeToResult,
    auditLog: config.auditLog,
    ...(configPath !== undefined ? { configPath } : {}),
  };
}

function parseModelRef(value: unknown): ModelRef | undefined {
  if (!isRecord(value)) return undefined;
  if (!isNonEmptyString(value.provider) || !isNonEmptyString(value.model)) return undefined;
  return { provider: value.provider.trim(), model: value.model.trim() };
}

function parseJudgeConfig(raw: unknown): JudgeConfig {
  const defaults = DEFAULT_CONFIG.judge;
  if (!isRecord(raw)) {
    return {
      enabled: defaults.enabled,
      transport: defaults.transport,
      chain: defaults.chain.map((ref) => ({ ...ref })),
      ...(defaults.selfhostClientPath !== undefined
        ? { selfhostClientPath: defaults.selfhostClientPath }
        : {}),
      ...(defaults.selfhostUpstreamsPath !== undefined
        ? { selfhostUpstreamsPath: defaults.selfhostUpstreamsPath }
        : {}),
      threshold: defaults.threshold,
      timeoutMs: defaults.timeoutMs,
      maxCodeChars: defaults.maxCodeChars,
    };
  }

  let chain = defaults.chain.map((ref) => ({ ...ref }));
  if (Array.isArray(raw.chain)) {
    const parsed = raw.chain.map(parseModelRef).filter((item): item is ModelRef => item !== undefined);
    if (parsed.length > 0) chain = parsed;
  }

  const transport: JudgeTransport =
    typeof raw.transport === "string" && JUDGE_TRANSPORTS.has(raw.transport as JudgeTransport)
      ? (raw.transport as JudgeTransport)
      : defaults.transport;

  const selfhostClientPath = isNonEmptyString(raw.selfhostClientPath)
    ? expandHomePath(raw.selfhostClientPath.trim())
    : defaults.selfhostClientPath;

  const selfhostUpstreamsPath = isNonEmptyString(raw.selfhostUpstreamsPath)
    ? expandHomePath(raw.selfhostUpstreamsPath.trim())
    : defaults.selfhostUpstreamsPath;

  const threshold =
    typeof raw.threshold === "number" && Number.isFinite(raw.threshold) && raw.threshold >= 0 && raw.threshold <= 1
      ? raw.threshold
      : defaults.threshold;

  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : defaults.enabled,
    transport,
    chain,
    ...(selfhostClientPath !== undefined ? { selfhostClientPath } : {}),
    ...(selfhostUpstreamsPath !== undefined ? { selfhostUpstreamsPath } : {}),
    threshold,
    timeoutMs: isPositiveSafeInt(raw.timeoutMs) ? raw.timeoutMs : defaults.timeoutMs,
    maxCodeChars: isPositiveSafeInt(raw.maxCodeChars) ? raw.maxCodeChars : defaults.maxCodeChars,
  };
}

function parseRepairer(raw: unknown): RepairerConfig | undefined {
  const ref = parseModelRef(raw);
  if (!ref || !isRecord(raw)) return undefined;

  const fallback = DEFAULT_CONFIG.repairers[0];
  const reasoning =
    typeof raw.reasoning === "string" && REASONING_LEVELS.has(raw.reasoning as ReasoningLevel)
      ? (raw.reasoning as ReasoningLevel)
      : undefined;

  return {
    provider: ref.provider,
    model: ref.model,
    ...(reasoning !== undefined ? { reasoning } : {}),
    timeoutMs: isPositiveSafeInt(raw.timeoutMs) ? raw.timeoutMs : fallback.timeoutMs,
    maxTokens: isPositiveSafeInt(raw.maxTokens) ? raw.maxTokens : fallback.maxTokens,
  };
}

function parseRepairers(raw: unknown): RepairerConfig[] {
  if (!Array.isArray(raw)) {
    return DEFAULT_CONFIG.repairers.map((item) => ({ ...item }));
  }
  const parsed = raw.map(parseRepairer).filter((item): item is RepairerConfig => item !== undefined);
  return parsed.length > 0 ? parsed : DEFAULT_CONFIG.repairers.map((item) => ({ ...item }));
}

function parseRetryPolicy(raw: unknown): RetryPolicyConfig {
  const defaults = DEFAULT_CONFIG.retryPolicy;
  if (!isRecord(raw)) {
    return {
      enabled: defaults.enabled,
      allowReadOnlyRetry: defaults.allowReadOnlyRetry,
      maxTotalLlmRepairs: defaults.maxTotalLlmRepairs,
      readOnlyTools: [...defaults.readOnlyTools],
    };
  }

  let readOnlyTools = [...defaults.readOnlyTools];
  if (Array.isArray(raw.readOnlyTools)) {
    readOnlyTools = raw.readOnlyTools
      .filter((item): item is string => isNonEmptyString(item))
      .map((item) => item.trim());
  }

  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : defaults.enabled,
    allowReadOnlyRetry:
      typeof raw.allowReadOnlyRetry === "boolean"
        ? raw.allowReadOnlyRetry
        : defaults.allowReadOnlyRetry,
    maxTotalLlmRepairs: isNonNegativeSafeInt(raw.maxTotalLlmRepairs)
      ? Math.min(raw.maxTotalLlmRepairs, 2)
      : defaults.maxTotalLlmRepairs,
    readOnlyTools,
  };
}

function normalizeConfig(raw: unknown, configPath: string): ReviewConfig {
  if (!isRecord(raw)) return cloneConfig(DEFAULT_CONFIG, configPath);

  const auditLog = isNonEmptyString(raw.auditLog) ? expandHomePath(raw.auditLog.trim()) : DEFAULT_AUDIT_LOG;

  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_CONFIG.enabled,
    staticCheck: typeof raw.staticCheck === "boolean" ? raw.staticCheck : DEFAULT_CONFIG.staticCheck,
    skipJudgeOnStaticError:
      typeof raw.skipJudgeOnStaticError === "boolean"
        ? raw.skipJudgeOnStaticError
        : DEFAULT_CONFIG.skipJudgeOnStaticError,
    contextMode:
      typeof raw.contextMode === "string" && REPAIR_CONTEXT_MODES.has(raw.contextMode as RepairContextMode)
        ? (raw.contextMode as RepairContextMode)
        : DEFAULT_CONFIG.contextMode,
    judge: parseJudgeConfig(raw.judge),
    repairers: parseRepairers(raw.repairers),
    retryPolicy: parseRetryPolicy(raw.retryPolicy),
    appendNoticeToResult:
      typeof raw.appendNoticeToResult === "boolean"
        ? raw.appendNoticeToResult
        : DEFAULT_CONFIG.appendNoticeToResult,
    auditLog,
    configPath,
  };
}

/** Resolve active config path from environment overrides or default location. */
export function resolveConfigPath(): string {
  const explicit = process.env.PI_CODEMODE_REVIEW_CONFIG?.trim();
  if (explicit) return expandHomePath(explicit);

  const dir = process.env.PI_CODEMODE_REVIEW_DIR?.trim();
  if (dir) return join(expandHomePath(dir), "config.json");

  return DEFAULT_CONFIG_PATH;
}

/** Load and validate review config with mtime caching; fail-open to defaults. */
export function loadConfig(configPath?: string): ReviewConfig {
  const resolvedPath = expandHomePath(configPath ?? resolveConfigPath());

  let stat;
  try {
    stat = statSync(resolvedPath);
  } catch {
    configCache.delete(resolvedPath);
    return cloneConfig(DEFAULT_CONFIG, resolvedPath);
  }

  const cached = configCache.get(resolvedPath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cloneConfig(cached.config, resolvedPath);
  }

  try {
    const raw = JSON.parse(readFileSync(resolvedPath, "utf8")) as unknown;
    const config = normalizeConfig(raw, resolvedPath);
    configCache.set(resolvedPath, { mtimeMs: stat.mtimeMs, size: stat.size, config });
    return cloneConfig(config, resolvedPath);
  } catch {
    configCache.delete(resolvedPath);
    return cloneConfig(DEFAULT_CONFIG, resolvedPath);
  }
}
