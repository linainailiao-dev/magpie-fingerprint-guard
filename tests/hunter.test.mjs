import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createHunter } from "../lib/hunter.mjs";
import { openStore } from "../lib/store.mjs";
import { STATE_BEGIN, STATE_END, createSyncService } from "../lib/sync.mjs";

const SRC_MW = fileURLToPath(new URL("../guard.middleware.js", import.meta.url));

function makeTempEnv() {
  const dir = mkdtempSync(join(os.tmpdir(), "fpguard-hunter-"));
  const mwPath = join(dir, "guard.middleware.js");
  copyFileSync(SRC_MW, mwPath);
  const store = openStore(join(dir, "data"));
  const sync = createSyncService({ middlewarePath: mwPath });
  return {
    dir,
    mwPath,
    store,
    sync,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeTenCandidates() {
  return Array.from({ length: 10 }, (_, idx) => ({
    id: `cand_${idx + 1}`,
    label: `供应商 #${idx + 1}`,
    source: "manual",
    providerId: `relay-${idx + 1}`,
    baseUrl: `http://127.0.0.1:9999/p${idx + 1}/v1`,
    model: "gpt-6.3a",
    api: "chat_completions",
    enabled: true,
  }));
}

function makeAnalysis(targetProb, topModel = "gpt-6.3a", topProb = targetProb) {
  const results =
    topModel === "gpt-6.3a"
      ? [{ model: "gpt-6.3a", display_name: "GPT-6.3a", family: "gpt", family_name: "GPT", score: 0.9, probability: targetProb }]
      : [
          { model: topModel, display_name: topModel, family: "other", family_name: "Other", score: 0.9, probability: topProb },
          { model: "gpt-6.3a", display_name: "GPT-6.3a", family: "gpt", family_name: "GPT", score: 0.3, probability: targetProb },
        ];
  return {
    decision: "scored",
    prediction: topModel,
    prediction_name: topModel,
    family_prediction: results[0].family,
    family_prediction_name: results[0].family_name,
    results,
    ranking_score: 0.9,
    probability: results[0].probability,
    probability_status: "reference_calibrated",
    probability_scope: "closed_set",
    calibration: null,
    used_outputs: 3,
    diagnostics: [],
    sequence: { autocorrelation: 0, small_step_share: 0.1, model_like: true },
    method: "unified",
    model_version: { base_sha256: "test" },
    evidence: { insufficient: false, label: "ok", reason: "", threshold: null, method: "unified" },
  };
}

function readPatchedState(mwPath) {
  const src = readFileSync(mwPath, "utf8");
  const start = src.indexOf(STATE_BEGIN);
  const end = src.indexOf(STATE_END);
  const chunk = src.slice(start + STATE_BEGIN.length, end).trim();
  const jsonText = chunk.replace(/^const GUARD_STATE = /, "").replace(/;$/, "");
  return JSON.parse(jsonText);
}

test("10 gpt-6.3a candidates: skips spoofed/failed/low-score and stops immediately when #5 hits >=80%", async () => {
  const env = makeTempEnv();
  try {
    const rule = await env.store.upsertRule({
      id: "rule_gpt",
      name: "GPT-6.3a 优选池",
      expectedModel: "gpt-6.3a",
      threshold: 0.8,
      triggers: ["group/gpt-6.3a", "gpt-6.3a"],
      candidates: makeTenCandidates(),
    });

    const probed = [];
    const detector = {
      async probe(target) {
        probed.push(target.route);
        if (target.route === "relay-1/gpt-6.3a") {
          return { samples: [], analysis: makeAnalysis(0.12, "deepseek-v3", 0.88), latencyMs: 100, error: null };
        }
        if (target.route === "relay-2/gpt-6.3a") {
          return { samples: [], analysis: null, latencyMs: 80, error: "HTTP 502 Bad Gateway" };
        }
        if (target.route === "relay-3/gpt-6.3a") {
          return { samples: [], analysis: makeAnalysis(0.64, "gpt-6.3a", 0.64), latencyMs: 120, error: null };
        }
        if (target.route === "relay-4/gpt-6.3a") {
          return { samples: [], analysis: { decision: "unscorable", results: [], used_outputs: 0, evidence: { reason: "数字不足" } }, latencyMs: 90, error: null };
        }
        if (target.route === "relay-5/gpt-6.3a") {
          return { samples: [], analysis: makeAnalysis(0.854, "gpt-6.3a", 0.854), latencyMs: 150, error: null };
        }
        throw new Error(`不应继续探测 ${target.route}`);
      },
    };

    const hunter = createHunter({ store: env.store, detector, sync: env.sync, configDir: env.dir, bypassWaitMs: 0 });
    const run = await hunter.huntRule(rule.id, { reason: "manual" });

    assert.deepEqual(probed, [
      "relay-1/gpt-6.3a",
      "relay-2/gpt-6.3a",
      "relay-3/gpt-6.3a",
      "relay-4/gpt-6.3a",
      "relay-5/gpt-6.3a",
    ]);
    assert.equal(run.probesUsed, 5);
    assert.equal(run.status, "locked");
    assert.equal(run.switchedTo, "relay-5/gpt-6.3a");

    const mwState = readPatchedState(env.mwPath);
    assert.equal(mwState.rules[0].targetRoute, "relay-5/gpt-6.3a");
    assert.deepEqual(mwState.rules[0].rejectedRoutes, [
      "relay-1/gpt-6.3a",
      "relay-2/gpt-6.3a",
      "relay-3/gpt-6.3a",
      "relay-4/gpt-6.3a",
    ]);
  } finally {
    env.cleanup();
  }
});

test("winner-first recheck saves quota when locked winner stays >=80%, and fails over when it drops", async () => {
  const env = makeTempEnv();
  try {
    const rule = await env.store.upsertRule({
      id: "rule_recheck",
      name: "复检测试",
      expectedModel: "gpt-6.3a",
      threshold: 0.8,
      recheckWinnerFirst: true,
      cooldownMinutes: 0,
      triggers: ["gpt-6.3a"],
      candidates: makeTenCandidates().slice(0, 6),
    });

    const scores = new Map([
      ["relay-1/gpt-6.3a", 0.3],
      ["relay-2/gpt-6.3a", 0.86],
      ["relay-3/gpt-6.3a", 0.5],
      ["relay-4/gpt-6.3a", 0.91],
    ]);
    let calls = [];
    const detector = {
      async probe(target) {
        calls.push(target.route);
        const p = scores.get(target.route) ?? 0.2;
        return { samples: [], analysis: makeAnalysis(p), latencyMs: 50, error: null };
      },
    };

    const hunter = createHunter({ store: env.store, detector, sync: env.sync, configDir: env.dir, bypassWaitMs: 0 });

    // 第一轮：探测 #1 (0.3) -> #2 (0.86 命中锁定)
    const r1 = await hunter.huntRule(rule.id, { reason: "manual" });
    assert.deepEqual(calls, ["relay-1/gpt-6.3a", "relay-2/gpt-6.3a"]);
    assert.equal(r1.switchedTo, "relay-2/gpt-6.3a");

    // 第二轮复检：#2 仍然达标 -> 仅探测 1 次！
    calls = [];
    const r2 = await hunter.huntRule(rule.id, { reason: "recheck" });
    assert.deepEqual(calls, ["relay-2/gpt-6.3a"]);
    assert.equal(r2.probesUsed, 1);
    assert.equal(r2.switched, false);

    // #2 掉到 0.42 -> 第三轮自动接力探测 #3 (0.5) -> #4 (0.91 命中切换!)
    scores.set("relay-2/gpt-6.3a", 0.42);
    calls = [];
    const r3 = await hunter.huntRule(rule.id, { reason: "recheck" });
    assert.deepEqual(calls, ["relay-2/gpt-6.3a", "relay-3/gpt-6.3a", "relay-4/gpt-6.3a"]);
    assert.equal(r3.switchedTo, "relay-4/gpt-6.3a");
    assert.equal(r3.switched, true);
  } finally {
    env.cleanup();
  }
});

test("all candidates fail: supports best_candidate, reject, and keep_original fallbacks", async () => {
  const env = makeTempEnv();
  try {
    const detector = {
      async probe(target) {
        const probs = {
          "relay-1/gpt-6.3a": 0.45,
          "relay-2/gpt-6.3a": 0.72,
          "relay-3/gpt-6.3a": 0.21,
        };
        return { samples: [], analysis: makeAnalysis(probs[target.route]), latencyMs: 40, error: null };
      },
    };
    const hunter = createHunter({ store: env.store, detector, sync: env.sync, configDir: env.dir, bypassWaitMs: 0 });

    const rBest = await env.store.upsertRule({
      id: "r_best",
      expectedModel: "gpt-6.3a",
      threshold: 0.8,
      fallbackMode: "best_candidate",
      triggers: ["best"],
      candidates: makeTenCandidates().slice(0, 3),
    });
    const runBest = await hunter.huntRule(rBest.id, { reason: "manual" });
    assert.equal(runBest.status, "fallback");
    assert.equal(runBest.switchedTo, "relay-2/gpt-6.3a");

    const rReject = await env.store.upsertRule({
      id: "r_reject",
      expectedModel: "gpt-6.3a",
      threshold: 0.8,
      fallbackMode: "reject",
      triggers: ["strict"],
      candidates: makeTenCandidates().slice(0, 3),
    });
    const runReject = await hunter.huntRule(rReject.id, { reason: "manual" });
    assert.equal(runReject.status, "no_match");
    assert.equal(runReject.switchedTo, null);

    const rKeep = await env.store.upsertRule({
      id: "r_keep",
      expectedModel: "gpt-6.3a",
      threshold: 0.8,
      fallbackMode: "keep_original",
      triggers: ["keep"],
      candidates: makeTenCandidates().slice(0, 3),
    });
    const runKeep = await hunter.huntRule(rKeep.id, { reason: "manual" });
    assert.equal(runKeep.status, "no_match");
    assert.equal(runKeep.switchedTo, null);
  } finally {
    env.cleanup();
  }
});

test("daily cap stops scheduled hunt cleanly without overwriting prior lock", async () => {
  const env = makeTempEnv();
  try {
    await env.store.updateSettings({ dailyCap: 2 });
    await env.store.incrementProbes(2);
    const rule = await env.store.upsertRule({
      id: "r_cap",
      expectedModel: "gpt-6.3a",
      threshold: 0.8,
      candidates: makeTenCandidates().slice(0, 3),
    });
    let called = 0;
    const detector = {
      async probe() {
        called++;
        return { samples: [], analysis: makeAnalysis(0.9), latencyMs: 10, error: null };
      },
    };
    const hunter = createHunter({ store: env.store, detector, sync: env.sync, configDir: env.dir, bypassWaitMs: 0 });
    const res = await hunter.huntRule(rule.id, { reason: "scheduled" });
    assert.equal(called, 0);
    assert.equal(res.stoppedByCap, true);
  } finally {
    env.cleanup();
  }
});

function scanFixture(t, probe, count = 4, measureGreeting = async () => ({ ttftMs: null })) {
  const env = makeTempEnv();
  t.after(env.cleanup);
  const synced = [];
  const hunter = createHunter({
    store: env.store, configDir: env.dir, bypassWaitMs: 0, detector: { probe, measureGreeting },
    sync: { async syncAll(store, { changedRule }) { synced.push(changedRule.activeCandidateId); } },
  });
  const config = {
    id: "pool", expectedModel: "gpt-6.3a", threshold: 0.8, selectionMode: "fastest_ttft",
    effort: "high", candidates: makeTenCandidates().slice(0, count),
  };
  return { ...env, hunter, synced, config };
}

test("parallel greetings rank qualified fingerprints; stable ties and scheduled re-ranking", async (t) => {
  let times = [2, null, 350, 60, 60, 1, 0];
  const calls = [];
  const greetings = [];
  const { hunter, store, synced, config } = scanFixture(t, async (target, opts) => {
    const i = Number(target.route.match(/relay-(\d+)/)[1]) - 1;
    calls.push([i, opts.effort, store.getRule("pool").activeCandidateId]);
    if (i === 5) throw new Error("upstream unavailable");
    return { analysis: makeAnalysis([0.79, 0.99, 0.97, 0.80, 0.95][i]), latencyMs: i * 1000, ttftMs: 5 };
  }, 7, async (target, opts) => {
    const i = Number(target.route.match(/relay-(\d+)/)[1]) - 1;
    greetings.push([i, opts.effort]);
    return { ttftMs: times[i] };
  });
  config.candidates[6].enabled = false;
  await store.upsertRule(config);
  const run = await hunter.huntRule("pool");
  assert.deepEqual(greetings, Array.from({ length: 6 }, (_, i) => [i, "high"]));
  assert.deepEqual(calls, [5, 0, 3, 4, 2, 1].map((i) => [i, "high", null]));
  assert.equal(run.switchedTo, "relay-4/gpt-6.3a");
  assert.equal(run.results[5].status, "error");
  assert.equal(run.results[3].ttftMs, 60);
  assert.equal(run.effort, "high");
  assert.equal(run.selectionMode, "fastest_ttft");
  assert.deepEqual(synced, ["cand_4"]);
  assert.match(run.summary, /首字 60 ms/);
  const saved = openStore(store.dataDir).getRule("pool");
  assert.equal(saved.candidateStates.cand_4.ttftMs, 60);
  assert.equal(saved.selectionMode, "fastest_ttft");
  assert.equal(saved.effort, "high");
  calls.length = 0;
  times = [1, 0, 10, 42, 50];
  await hunter.huntRule("pool", { reason: "scheduled", ignoreCooldown: false });
  assert.deepEqual(calls, [1, 0, 2, 3, 4, 5].map((i) => [i, "high", "cand_4"]));
  assert.deepEqual(synced, ["cand_4", "cand_2"]);
});

test("one-off full scan: missing timings use list order, subsequent runs still stop on first match", async (t) => {
  const { hunter, store, config } = scanFixture(t, async () => ({ analysis: makeAnalysis(0.9), latencyMs: 15 }));
  delete config.selectionMode;
  const rule = await store.upsertRule(config);
  assert.equal(rule.selectionMode, "first_match");
  const full = await hunter.huntRule(rule.id, { forceFullScan: true });
  assert.equal(full.probesUsed, 4);
  assert.equal(full.switchedTo, "relay-1/gpt-6.3a");
  assert.match(full.summary, /无可用首字数据/);
  assert.equal((await hunter.huntRule(rule.id)).probesUsed, 1);
});

for (const stop of ["cap", "cancel", "edit"]) {
  test(`partial full scan (${stop}) never publishes its provisional winner or overwrites the last valid lock`, async (t) => {
    let phase = 1;
    const { hunter, store, synced, config } = scanFixture(t, async (target) => {
      const first = target.route.startsWith("relay-1/");
      if (phase === 2 && !first) {
        if (stop === "cancel") hunter.cancel("pool");
        if (stop === "edit") await store.upsertRule({ id: "pool", effort: "low" });
      }
      return { analysis: makeAnalysis(0.95) };
    }, 2, async (target) => ({ ttftMs: target.route.startsWith("relay-1/") ? (phase === 1 ? 100 : 1) : 80 }));
    await store.upsertRule(config);
    await hunter.huntRule("pool");
    phase = 2;
    if (stop === "cap") await store.updateSettings({ dailyCap: 3 });
    const run = await hunter.huntRule("pool", { reason: "scheduled" });
    assert.equal(run.stoppedByCap, stop === "cap");
    assert.equal(run.cancelled, stop !== "cap");
    assert.equal(run.switched, false);
    assert.equal(run.switchedTo, "relay-2/gpt-6.3a");
    assert.deepEqual(synced, ["cand_2"]);
    assert.equal(store.getRule("pool").candidateStates.cand_1.ttftMs, 100);
    assert.equal(store.getRule("pool").status, "locked");
  });
}

test("ten models start together in each phase, faster uncertain result blocks premature lock, slower streams cancelled", { timeout: 3000 }, async (t) => {
  const hello = Promise.withResolvers();
  const fingerprints = Promise.withResolvers();
  let greetings = 0, started = 0, aborted = 0;
  const { hunter, store, synced, config } = scanFixture(t, async (target, { signal }) => {
    const position = ++started;
    if (position === 10) fingerprints.resolve();
    await fingerprints.promise;
    if (position === 1) {
      await new Promise((resolve) => setImmediate(resolve));
      return { analysis: makeAnalysis(0.77) };
    }
    if (position === 2) return { analysis: makeAnalysis(0.82) };
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    aborted++;
    return { error: "aborted" };
  }, 10, async () => {
    const index = ++greetings;
    if (index === 10) hello.resolve();
    await hello.promise;
    return { ttftMs: 200 - index };
  });
  await store.upsertRule(config);
  const run = await hunter.huntRule("pool");
  assert.deepEqual([run.greetingsUsed, run.probesUsed, aborted], [10, 10, 8]);
  assert.deepEqual(synced, ["cand_9"]);
  assert.equal(run.results.filter((r) => r.status === "speed_only").length, 8);
  assert.equal(run.cancelled, false);
});
