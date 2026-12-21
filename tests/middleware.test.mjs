import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { buildGuardState, patchMiddlewareSource } from "../lib/sync.mjs";

const SRC_MW = fileURLToPath(new URL("../guard.middleware.js", import.meta.url));

async function loadPatchedMiddleware(guardState) {
  const dir = mkdtempSync(join(os.tmpdir(), "fpguard-mw-"));
  const mwFile = join(dir, "guard.middleware.js");
  const patched = patchMiddlewareSource(readFileSync(SRC_MW, "utf8"), guardState);
  writeFileSync(mwFile, patched, "utf8");
  const mod = await import(`${pathToFileURL(mwFile).href}?t=${Date.now()}-${Math.random()}`);
  return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("guard.middleware.js contains no Node built-ins or browser network APIs (moejs-safe)", () => {
  const src = readFileSync(SRC_MW, "utf8");
  assert.doesNotMatch(src, /from\s+["']node:/);
  assert.doesNotMatch(src, /\brequire\s*\(/);
  assert.doesNotMatch(src, /\bfetch\s*\(/);
  assert.doesNotMatch(src, /\bsetTimeout\s*\(/);
  assert.doesNotMatch(src, /\bprocess\./);
});

test("onRequest rewrites locked trigger, respects bypass, and restores model name in replies", async () => {
  const { mod, cleanup } = await loadPatchedMiddleware({
    updatedAt: new Date().toISOString(),
    rules: [
      {
        id: "r1",
        name: "GPT-6.3a",
        enabled: true,
        expectedModel: "gpt-6.3a",
        threshold: 0.8,
        triggers: ["group/gpt-6.3a", "gpt-6.3a"],
        rewriteEnabled: true,
        restoreModelName: true,
        status: "locked",
        fallbackMode: "keep_original",
        syncGroupId: "gpt-6.3a",
        targetRoute: "relay-5/gpt-6.3a",
        targetProviderId: "relay-5",
        targetModel: "gpt-6.3a",
        targetAccount: "",
        preferredRoutes: ["relay-5/gpt-6.3a"],
        rejectedRoutes: ["relay-1/gpt-6.3a"],
        rejectedAccounts: ["bad@example.com"],
      },
    ],
    bypasses: [{ model: "gpt-6.3a", expiresAt: Date.now() + 60_000 }],
  });

  try {
    // bypassed model is untouched
    const ctxBypass = { state: {}, reject: (s, m) => ({ rejected: true, s, m }) };
    assert.equal(mod.onRequest({ model: "gpt-6.3a" }, ctxBypass), undefined);

    // group/gpt-6.3a rewrites to relay-5/gpt-6.3a
    const ctx = { state: {}, reject: (s, m) => ({ rejected: true, s, m }) };
    const rewritten = mod.onRequest({ model: "group/gpt-6.3a", messages: [] }, ctx);
    assert.equal(rewritten.model, "relay-5/gpt-6.3a");
    assert.equal(ctx.state.asked, "group/gpt-6.3a");

    // onEvent restores across Anthropic / Chat / Responses / Gemini
    assert.equal(mod.onEvent({ type: "message_start", message: { model: "relay-5/gpt-6.3a" } }, ctx).message.model, "group/gpt-6.3a");
    assert.equal(mod.onEvent({ model: "relay-5/gpt-6.3a" }, ctx).model, "group/gpt-6.3a");
    assert.equal(mod.onEvent({ response: { model: "relay-5/gpt-6.3a" } }, ctx).response.model, "group/gpt-6.3a");
    assert.equal(mod.onEvent({ modelVersion: "relay-5/gpt-6.3a" }, ctx).modelVersion, "group/gpt-6.3a");

    // onResponse restores on 200 and skips >=400
    assert.equal(mod.onResponse({ model: "relay-5/gpt-6.3a" }, { ...ctx, status: 200 }).model, "group/gpt-6.3a");
    assert.equal(mod.onResponse({ model: "relay-5/gpt-6.3a" }, { ...ctx, status: 500 }), undefined);

    // onAccount skips rejected account & rejected route, allows winner
    assert.deepEqual(mod.onAccount({ provider: "relay-1", model: "gpt-6.3a", name: "acct1" }, { model: "group/gpt-6.3a" }), { skip: true });
    assert.deepEqual(mod.onAccount({ provider: "relay-2", model: "gpt-6.3a", name: "bad@example.com" }, { model: "group/gpt-6.3a" }), { skip: true });
    assert.equal(mod.onAccount({ provider: "relay-5", model: "gpt-6.3a", name: "good@example.com" }, { model: "group/gpt-6.3a" }), undefined);

    // strategies["fingerprint-hunt"] returns valid permutation: winner -> neutral -> rejected -> resting
    const seats = [
      { key: "relay-1/gpt-6.3a", resting: false },
      { key: "relay-5/gpt-6.3a", resting: false },
      { key: "relay-3/gpt-6.3a", resting: false },
      { key: "relay-2/gpt-6.3a", resting: true },
    ];
    const order = mod.strategies["fingerprint-hunt"]("group/gpt-6.3a", seats);
    assert.deepEqual(order, [1, 2, 0, 3]);
  } finally {
    cleanup();
  }
});

test("onRequest rejects with 503 under strict no_match mode", async () => {
  const { mod, cleanup } = await loadPatchedMiddleware({
    updatedAt: new Date().toISOString(),
    rules: [
      {
        id: "r_strict",
        name: "严格池",
        enabled: true,
        expectedModel: "gpt-6.3a",
        threshold: 0.8,
        triggers: ["group/strict"],
        rewriteEnabled: true,
        restoreModelName: true,
        status: "no_match",
        fallbackMode: "reject",
        targetRoute: "",
        preferredRoutes: [],
        rejectedRoutes: [],
        rejectedAccounts: [],
      },
    ],
    bypasses: [],
  });
  try {
    let rejected = null;
    const ctx = {
      state: {},
      reject(status, message) {
        rejected = { status, message };
        return rejected;
      },
    };
    const out = mod.onRequest({ model: "group/strict" }, ctx);
    assert.equal(out.status, 503);
    assert.match(out.message, /80%/);
  } finally {
    cleanup();
  }
});

test("onAccount enforces single-account lock for multi-account subscriptions", async () => {
  const { mod, cleanup } = await loadPatchedMiddleware({
    updatedAt: new Date().toISOString(),
    rules: [
      {
        id: "r_acct",
        name: "Codex 多号优选",
        enabled: true,
        expectedModel: "gpt-6.3-astra",
        threshold: 0.8,
        triggers: ["group/fp-gpt-6-3-astra"],
        rewriteEnabled: true,
        restoreModelName: true,
        status: "locked",
        fallbackMode: "keep_original",
        syncGroupId: "fp-gpt-6-3-astra",
        targetRoute: "codex/gpt-6.3-astra",
        targetAccount: "winner@icloud.com",
        preferredRoutes: ["codex/gpt-6.3-astra"],
        rejectedRoutes: [],
        rejectedAccounts: ["bad@icloud.com"],
      },
    ],
    bypasses: [],
  });
  try {
    // Locked account passes
    assert.equal(
      mod.onAccount({ provider: "codex", model: "gpt-6.3-astra", name: "winner@icloud.com" }, { model: "group/fp-gpt-6-3-astra" }),
      undefined,
    );
    // Untested other account is skipped to preserve single-account lock
    assert.deepEqual(
      mod.onAccount({ provider: "codex", model: "gpt-6.3-astra", name: "other@icloud.com" }, { model: "group/fp-gpt-6-3-astra" }),
      { skip: true },
    );
    // Rejected account is skipped
    assert.deepEqual(
      mod.onAccount({ provider: "codex", model: "gpt-6.3-astra", name: "bad@icloud.com" }, { model: "group/fp-gpt-6-3-astra" }),
      { skip: true },
    );
  } finally {
    cleanup();
  }
});

test("routed defaults are opt-in and do not override explicit client effort", async (t) => {
  const model = "group/speed";
  const rule = {
    enabled: true, syncGroupId: "speed", status: "locked", effort: "high",
    activeCandidateId: "fast", candidates: [{ id: "fast", enabled: true, providerId: "p", model: "m" }],
  };
  assert.equal(buildGuardState([rule]).rules[0].requestEffort, "");
  rule.applyEffortToRequests = true;
  const { mod, cleanup } = await loadPatchedMiddleware(buildGuardState([rule]));
  t.after(cleanup);
  const route = (body, path) => mod.onRequest({ model, ...body }, { state: {}, path });
  assert.equal(route({ messages: [] }).reasoning_effort, "high");
  assert.equal(route({ messages: [], reasoning_effort: "none" }).reasoning_effort, "none");
  const response = route({ input: "test", reasoning: { summary: "auto" } });
  assert.equal(response.model, "p/m");
  assert.deepEqual(response.reasoning, { summary: "auto", effort: "high" });
  assert.equal(route({ input: [], reasoning: { effort: "low" } }).reasoning.effort, "low");
  const message = route({ messages: [] }, "/v1/messages");
  assert.equal(message.output_config.effort, "high");
  assert.equal(message.thinking.type, "adaptive");
  assert.equal(route({ messages: [], thinking: { type: "disabled" } }, "/v1/messages").output_config, undefined);
  assert.equal(route({ contents: [] }).generationConfig.thinkingConfig.thinkingLevel, "HIGH");
  const userConfig = { thinkingConfig: { thinkingBudget: 0 } };
  assert.deepEqual(route({ contents: [], generationConfig: userConfig }).generationConfig, { thinkingConfig: { thinkingBudget: 0 } });
});
