# pi-codemode-review

Zero-dependency review and guarded post-failure retry extension for Pi `codemode` tool calls. It wraps Pi's `createCodemodeExtension()` via a `Proxy` so pre-execution review, execution, optional guarded Tier-2 repair escalation, result/usage merging, and audit logging run atomically inside a single `execute()` boundary.

## Architecture

Each `codemode` call flows through `executeCodemodeWithReview` (`src/pipeline.ts`):

1. **Deterministic static passes** (`src/static-check.ts`):
   - `strip-code-fence`: remove outer markdown code fences while preserving `// @options:`.
   - `normalize-options-line`: normalize `/* @options: ... */` and single-quoted options to `// @options: {...}`, move misplaced options to line 1, and deduplicate.
   - `unwrap-iife`: unwrap top-level `(async () => { ... })();` or `(async function() { ... })();` when `vm.Script` verification succeeds.
   - `repair-multiline-string`: only on syntax failure, escape raw newlines inside `'...'` or `"..."` literals and accept only if `vm.Script` then succeeds.
   - `fix-tools-api`: replace `tools.api(` outside comments/strings with `api(`.
2. **Static diagnosis** (`src/static-check.ts`):
   - Validates `// @options:` header rules (`max_output_tokens`, `timeout_ms`).
   - Syntax-checks body via `new vm.Script("(async () => {\n" + body + "\n})")` (never executes code).
   - Lexer-scans for QuickJS-unavailable APIs (`require(`, `import(` / `import ... from`, `Buffer`, `process`, `setTimeout`, `setInterval`, `__dirname`, `__filename`), skipping comments, string literals, and property accesses while still scanning `${...}` inside template literals.
3. **Judge sidecar** (`src/judge.ts`): classifies scripts into `clean`, `program_fixable`, `llm_repairable`, or `unclear_intent`. Skipped on static errors when `skipJudgeOnStaticError` is true. Note: when using the `selfhost` curl transport, upstream `client.ask()` does not accept `AbortSignal`, so a timeout abandons waiting immediately while the underlying `curl` completes within its own `--max-time`.
4. **Programmatic patcher** (`src/program-patcher.ts`):
   - `escape-undeclared-template-var`: escapes undeclared shell-style `${UPPER_SNAKE_VAR}` (or `${UPPER_SNAKE[0]}`) expressions inside JS template literals.
   - `add-missing-output`: appends `return <varName>;` only when no output statement exists and the script ends cleanly with `const`/`let <varName> = ...;`.
   - Re-verifies patched code via `runStaticCheck(..., { runPasses: false })` and rejects if new issues are introduced.
5. **Pre-exec LLM repair** (`src/repair.ts`, Tier-1 `repairers[0]`): requests a minimal raw-JS fix, validates the candidate statically, and fails open on error, timeout, or invalid output.
6. **Guarded post-failure retry & call replay** (`src/retry-guard.ts`, `src/call-replay.ts`, Tier-2 `repairers[1]`):
   - Runs after Run #1 returns `isError` and evaluates fail-closed rules before any second execution.
   - Records succeeded nested `ctx.executeTool()` outcomes from Run #1 keyed by `(toolName, canonicalArgs)` and replays exact hits during Run #2 without re-executing tools.
   - Enforces a sticky Prefix Lock: if Run #2 makes an uncached call while prior non-read-only calls remain unconsumed, the call (and all subsequent live calls) is blocked with `ReplayPrefixMismatchError` and Run #1's original error is returned.
   - Still blocks retries on `retry_disabled`, `signal_aborted`, `budget_exhausted`, `script_aborted`, `worker_exhausted`, `script_timeout`, `out_of_memory`, `sandbox_failed`, `missing_calls_metadata`, failed non-read-only calls (other than pre-exec validation rejections), `models.*` (unless explicitly whitelisted), or business/tool-call errors.
   - Uses Pi's `ctx.tools` (falling back to `getActiveTools()` exposure filtering) so JEV and repair prompts see the exact callable tool set (both read-only and writable, excluding `model-only` and inactive `direct` tools).
   - Escalates to `repairers[1]` (Tier-2 post-failure) with bounded runtime error and nested-call context; falls back to `repairers[0]` only if Tier-2 is unavailable and Tier-1 was not already used pre-exec.
7. **Audit log** (`src/audit.ts`): appends JSONL records (including Step 2 `retry*` fields) to `auditLog` without interrupting execution.

## Extension Integration

`extensions/codemode-review.ts` calls `createCodemodeExtension()` with a `Proxy` over `ExtensionAPI` that wraps only `registerTool()` for `tool.name === "codemode"`, preserving all other tool properties (`parameters`, `exposure`, `defaultActive`, `prepareLoadout`, `directCallError`, `reachesTools`, `constrainedSampling`, renderers, etc.) and forwarding all other `pi` calls untouched.

Note: if wired into main Pi `settings.json`, this extension replaces `builtin:codemode`; adding `-builtin:codemode` suppresses the duplicate-tool startup warning.

## Configuration

Resolution order:
1. `PI_CODEMODE_REVIEW_CONFIG`
2. `$PI_CODEMODE_REVIEW_DIR/config.json`
3. `~/.pi/agent/codemode-review/config.json`

See [examples/config.sample.json](./examples/config.sample.json) for the full default template. Config loading is mtime-cached, expands `~/` in `auditLog`, `selfhostClientPath`, and `selfhostUpstreamsPath`, validates fields defensively, and fails open to defaults on missing or invalid JSON.

### `judge`

- `enabled` (boolean, default `true`): enable or disable the JEV judge sidecar.
- `transport` (`"auto" | "builtin" | "selfhost"`, default `"auto"`):
  - `"auto"`: tries the `selfhost` curl failover chain (`pi-subagent-jev` `client.ts` + `upstreams.json`) first, falling back to Pi's native `builtin` classifier (`judge.chain`) when `selfhost` is unavailable or fails.
  - `"builtin"`: uses Pi's native classifier channel (`ctx.modelRegistry.classify`) directly following `judge.chain`; credentials and endpoints are managed by Pi (`auth.json` / `models.json` / env), and `selfhostClientPath` / `selfhostUpstreamsPath` are ignored.
  - `"selfhost"`: uses only the `selfhost` curl failover chain, with no fallback to `builtin`.
- `chain` (array of `{ provider, model }`, default `[{ "provider": "typesafe", "model": "jev-latest" }]`): ordered list of Pi native classifier models tried sequentially under `"builtin"` and as fallback under `"auto"`.
- `selfhostClientPath` / `selfhostUpstreamsPath` (strings, `~/`-expanded): paths to `pi-subagent-jev`'s `jev/client.ts` and `upstreams.json` (used by `"auto"` and `"selfhost"`, ignored by `"builtin"`).
- `threshold` (number `0–1`, default `0.65`): minimum confidence required for a non-`clean` route to trigger intervention.
- `timeoutMs` (positive integer, default `8000`): per-attempt timeout in milliseconds.
- `maxCodeChars` (positive integer, default `24000`): maximum script length sent to the judge.

To switch between Pi's native JEV channel and `"auto"` in `~/.pi/agent/codemode-review/config.json`, change `judge.transport` (changes hot-reload via `mtime` caching on the next `codemode` call):

```json
{
  "judge": {
    "transport": "builtin",
    "chain": [
      { "provider": "typesafe", "model": "jev-latest" }
    ]
  }
}
```

### `retryPolicy`

- `enabled` (boolean, default `true`): master switch for post-failure retries.
- `allowReadOnlyRetry` (boolean, default `true`): allow retrying scripts that made only read-only nested calls (otherwise only 0-call failures may retry).
- `maxTotalLlmRepairs` (non-negative integer, default `2`): cap on total LLM repair calls per `codemode` execution (pre-exec + post-failure). Clamped to effective range `0–2` (at most 1 pre-exec Tier-1 + 1 post-failure Tier-2 repair).
- `readOnlyTools` (string array): explicit allowlist of read-only tool names (explicit `[]` is preserved; required to allow `models.*`).

## Status Command

Use `/codemode-review-status` (registered by `extensions/codemode-review.ts`) inside Pi to inspect active config, `retryPolicy`, model availability (`[tier-1 / pre-exec]` and `[tier-2 / post-failure]`), and recent audit entries with retry outcomes.

## Guarantees

- Zero runtime dependencies; runs directly on Node.js native TypeScript (`node --test`).
- Strict fail-open guarantee: unexpected errors in config, judging, patching, repairing, or auditing never block `codemode` execution (and unexpected errors before `executeCode` fall back to the unwrapped `originalExecute`).
- Fail-closed retry safety: post-failure retries never run without passing `evaluateRetryGuard`, and at most one retry (Run #2) is attempted per call.

## Tests

```bash
npm test
```
