// Adapter reusing pi-subagent-jev's curl-based System One client (jev/client.ts + jev/failover.ts).
// Curl honors HTTPS_PROXY and per-upstream proxy settings even when herdr-core/pi-hub lacks
// TYPESAFE_API_KEY or NODE_USE_ENV_PROXY=1. Never reads, logs, or returns API key values.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ClassifyFn, ClassifyResultLike } from "./judge.ts";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Check whether the configured selfhost client and upstreams files exist on disk. */
export function isSelfhostAvailable(opts: {
  clientPath?: string;
  upstreamsPath?: string;
}): boolean {
  if (!opts.clientPath || !opts.upstreamsPath) return false;
  try {
    return existsSync(opts.clientPath) && existsSync(opts.upstreamsPath);
  } catch {
    return false;
  }
}

/**
 * Translate Pi classifier questions to TypeSafe /v1/systemone wire format.
 * Only `bool` maps to `noul`; `choice` questions keep `criteria` as expected by TypeSafe.
 */
export function translateToSelfhostQuestions(
  questions: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [id, rawQuestion] of Object.entries(questions)) {
    if (!isPlainRecord(rawQuestion)) {
      out[id] = rawQuestion;
      continue;
    }
    if (rawQuestion.type === "bool") {
      out[id] = {
        type: "noul",
        ...(typeof rawQuestion.instructions === "string"
          ? { instructions: rawQuestion.instructions }
          : {}),
        ...(isPlainRecord(rawQuestion.criteria) ? { criteria: rawQuestion.criteria } : {}),
      };
    } else {
      out[id] = rawQuestion;
    }
  }
  return out;
}

/**
 * Translate a pi-subagent-jev SystemOneResult back into ClassifyResultLike.
 * Handles both nested choice shape (from ask()) and flat choice shape.
 */
export function translateFromSelfhostResult(
  res: unknown,
  meta?: { upstream?: string },
): ClassifyResultLike {
  if (!isPlainRecord(res) || !isPlainRecord(res.answers)) {
    return {
      stopReason: "error",
      errorMessage: "selfhost response missing answers",
    };
  }

  const answers: Record<string, unknown> = {};
  for (const [id, rawAnswer] of Object.entries(res.answers)) {
    if (!isPlainRecord(rawAnswer)) {
      answers[id] = rawAnswer;
      continue;
    }
    if (isPlainRecord(rawAnswer.choice) && typeof rawAnswer.choice.value === "string") {
      // Nested shape produced by pi-subagent-jev's ask().
      const nested = rawAnswer.choice;
      const confidence = finiteNumber(nested.confidence) ?? 0;
      answers[id] = {
        type: "choice",
        choice: nested.value,
        ...(isPlainRecord(nested.probabilities) ? { probabilities: nested.probabilities } : {}),
        confidence,
      };
    } else if (typeof rawAnswer.choice === "string") {
      // Flat wire shape fallback.
      const confidence = finiteNumber(rawAnswer.confidence) ?? 0;
      answers[id] = {
        type: "choice",
        choice: rawAnswer.choice,
        ...(isPlainRecord(rawAnswer.probabilities)
          ? { probabilities: rawAnswer.probabilities }
          : {}),
        confidence,
      };
    } else {
      answers[id] = rawAnswer;
    }
  }

  let usage: Record<string, number> | undefined;
  if (isPlainRecord(res.usage)) {
    const input = finiteNumber(res.usage.input_tokens) ?? finiteNumber(res.usage.input);
    const output = finiteNumber(res.usage.output_tokens) ?? finiteNumber(res.usage.output);
    if (input !== undefined || output !== undefined) {
      const normIn = input ?? 0;
      const normOut = output ?? 0;
      usage = {
        input: normIn,
        output: normOut,
        totalTokens: normIn + normOut,
      };
    }
  }

  const resModel = typeof res.model === "string" && res.model.trim() !== "" ? res.model.trim() : "";
  const upstream =
    meta && typeof meta.upstream === "string" && meta.upstream.trim() !== ""
      ? meta.upstream.trim()
      : "";
  const model = upstream && resModel
    ? `selfhost:${upstream}/${resModel}`
    : resModel
      ? `selfhost:${resModel}`
      : upstream
        ? `selfhost:${upstream}`
        : "selfhost:jev";

  return {
    stopReason: "stop",
    answers,
    model,
    ...(usage ? { usage } : {}),
  };
}

type SelfhostClientModule = {
  ask?: (params: Record<string, unknown>) => Promise<unknown>;
  getAskMeta?: (res: unknown) => { upstream?: string } | undefined;
};

type SelfhostFailoverModule = {
  loadFailoverConfig?: (pathOverride?: string) => unknown;
};

const moduleCache = new Map<
  string,
  Promise<{ client: SelfhostClientModule; failoverMod: SelfhostFailoverModule }>
>();

function loadSelfhostModules(
  clientPath: string,
): Promise<{ client: SelfhostClientModule; failoverMod: SelfhostFailoverModule }> {
  const existing = moduleCache.get(clientPath);
  if (existing) return existing;

  const failoverPath = join(dirname(clientPath), "failover.ts");
  const promise = Promise.all([
    import(pathToFileURL(clientPath).href) as Promise<SelfhostClientModule>,
    import(pathToFileURL(failoverPath).href) as Promise<SelfhostFailoverModule>,
  ]).then(([client, failoverMod]) => ({ client, failoverMod }));

  moduleCache.set(clientPath, promise);
  // Clear rejected cache entry so a transient failure does not poison future calls.
  promise.catch(() => {
    if (moduleCache.get(clientPath) === promise) {
      moduleCache.delete(clientPath);
    }
  });
  return promise;
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error("selfhost judge aborted"),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error("selfhost judge aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Create a ClassifyFn backed by pi-subagent-jev's curl-based client and failover config.
 * Never throws; errors come back as `{ stopReason: "error", errorMessage }`.
 */
export function createSelfhostClassifyFn(opts: {
  clientPath: string;
  upstreamsPath: string;
}): ClassifyFn {
  const { clientPath, upstreamsPath } = opts;

  return async (_model, context, options): Promise<ClassifyResultLike> => {
    try {
      const { client, failoverMod } = await loadSelfhostModules(clientPath);
      if (typeof client.ask !== "function") {
        return {
          stopReason: "error",
          errorMessage: `selfhost client missing ask(): ${clientPath}`,
        };
      }
      if (typeof failoverMod.loadFailoverConfig !== "function") {
        return {
          stopReason: "error",
          errorMessage: "selfhost failover module missing loadFailoverConfig()",
        };
      }

      const failover = failoverMod.loadFailoverConfig(upstreamsPath);
      if (!failover) {
        return {
          stopReason: "error",
          errorMessage: `selfhost upstreams config unavailable: ${upstreamsPath}`,
        };
      }

      const translatedQuestions = translateToSelfhostQuestions(context.questions);
      // Upstream client.ask() does not yet accept AbortSignal; aborting/timing out abandons
      // waiting immediately while the underlying curl completes within its own --max-time.
      const askPromise = client.ask({
        state: context.state,
        questions: translatedQuestions,
        failover,
        upstreamsPath,
      });
      // Prevent UnhandledPromiseRejection if askPromise rejects after timeout/abort.
      askPromise.catch(() => {});

      const res = await raceWithAbort(askPromise, options?.signal);
      const meta = typeof client.getAskMeta === "function" ? client.getAskMeta(res) : undefined;
      return translateFromSelfhostResult(res, meta);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        stopReason: "error",
        errorMessage: message || "selfhost judge failed",
      };
    }
  };
}
