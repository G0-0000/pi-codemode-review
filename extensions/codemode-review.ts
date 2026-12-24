// Wrapped codemode review extension (Step 2):
// Wraps Pi's `createCodemodeExtension()` via a Proxy on `pi` to intercept `codemode`'s
// `execute()` atomically—preserving every other tool property and hook—so pre-exec
// review, Run #1, guarded post-failure Tier-2 escalation, Run #2, merged result/usage,
// and audit logging happen inside a single execution boundary.
import { createCodemodeExtension, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCodemodeReview, type ExtensionApiLike } from "../src/extension-wrapper.ts";

export default function (pi: ExtensionAPI) {
  registerCodemodeReview(
    pi as unknown as ExtensionApiLike,
    createCodemodeExtension as unknown as () => (api: ExtensionApiLike) => void,
  );
}
