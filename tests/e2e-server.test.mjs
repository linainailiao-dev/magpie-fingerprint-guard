import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createDetectorService } from "../lib/detector.mjs";
import { startService } from "../lib/server.mjs";

const SRC_MW = fileURLToPath(new URL("../guard.middleware.js", import.meta.url));

function numbersText(count, bias) {
  return Array.from({ length: count }, (_, i) => ((i * bias + 7) % 350) + 1).join(" ");
}

test("end-to-end: HTTP API + mock 10-provider gpt-6.3a SSE pool -> hunts sequentially -> stops at #5 -> hot-patches middleware", async () => {
  const dir = mkdtempSync(join(os.tmpdir(), "fpguard-e2e-"));
  const configDir = join(dir, "magpie");
  const dataDir = join(dir, "data");
  const mwPath = join(dir, "guard.middleware.js");
  copyFileSync(SRC_MW, mwPath);

  const hitProviders = [];
  const mockUpstream = createServer((req, res) => {
    const m = /^\/(p\d+)\/v1\/chat\/completions$/.exec(req.url || "");
    if (!m) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    const prov = m[1];
    hitProviders.push(prov);
    req.resume();
    req.on("end", () => {
      if (prov === "p2") {
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end("upstream error");
        return;
      }
      // p5 emits bias=13 (authentic fingerprint), others emit bias=3 (spoofed)
      const bias = prov === "p5" ? 13 : 3;
      const text = numbersText(310, bias);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ id: "cmpl-1", model: "gpt-6.3a", choices: [{ delta: { content: text.slice(0, 200) } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: "cmpl-1", model: "gpt-6.3a", choices: [{ delta: { content: text.slice(200) } }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((r) => mockUpstream.listen(0, "127.0.0.1", r));
  const upPort = mockUpstream.address().port;

  // Deterministic fake detector scoring based on stride pattern emitted by mock SSE upstream
  const detectorOverride = {
    builtAt: "test",
    analyze(outputs) {
      const sampleNums = outputs[0].text.split(/\s+/).map(Number);
      const step = sampleNums.length >= 2 ? (sampleNums[1] - sampleNums[0] + 350) % 350 : 0;
      const isAuthentic = step === 13;
      return {
        decision: "scored",
        prediction: isAuthentic ? "gpt-6.3a" : "glm-4",
        prediction_name: isAuthentic ? "GPT-6.3a" : "GLM-4",
        family_prediction: isAuthentic ? "gpt" : "glm",
        family_prediction_name: isAuthentic ? "GPT" : "GLM",
        results: isAuthentic
          ? [
              { model: "gpt-6.3a", display_name: "GPT-6.3a", family: "gpt", family_name: "GPT", score: 0.94, probability: 0.88 },
              { model: "glm-4", display_name: "GLM-4", family: "glm", family_name: "GLM", score: 0.25, probability: 0.12 },
            ]
          : [
              { model: "glm-4", display_name: "GLM-4", family: "glm", family_name: "GLM", score: 0.91, probability: 0.81 },
              { model: "gpt-6.3a", display_name: "GPT-6.3a", family: "gpt", family_name: "GPT", score: 0.29, probability: 0.19 },
            ],
        ranking_score: 0.94,
        probability: isAuthentic ? 0.88 : 0.81,
        probability_status: "reference_calibrated",
        probability_scope: "closed_set",
        calibration: null,
        used_outputs: outputs.length,
        diagnostics: [],
        sequence: { autocorrelation: 0, small_step_share: 0.1, model_like: true },
        method: "test",
        model_version: { base_sha256: "test" },
        evidence: { insufficient: false, label: "ok", reason: "", threshold: null, method: "test" },
      };
    },
  };

  const detector = createDetectorService({ dataDir, detectorOverride });
  const svc = await startService({
    port: 0,
    configDir,
    dataDir,
    middlewarePath: mwPath,
    detector,
    bypassWaitMs: 0,
    startScheduler: false,
  });

  try {
    // Public ping ok; protected endpoint requires token
    const ping = await fetch(`${svc.url}/api/ping`);
    assert.equal(ping.status, 200);
    const unauth = await fetch(`${svc.url}/api/state`);
    assert.equal(unauth.status, 401);

    // HTML injects token & CSP header
    const htmlRes = await fetch(`${svc.url}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get("content-security-policy") || "", /script-src 'self'/);
    const html = await htmlRes.text();
    assert.ok(html.includes(svc.token));

    // Create 10-candidate rule with secret API keys (must NEVER leak in API responses or state.json)
    const secretVal = "sk-TOP-SECRET-VALUE-123456";
    const candidates = Array.from({ length: 10 }, (_, idx) => ({
      id: `cand_${idx + 1}`,
      label: `渠道 ${idx + 1}`,
      source: "manual",
      providerId: `p${idx + 1}`,
      baseUrl: `http://127.0.0.1:${upPort}/p${idx + 1}/v1`,
      apiKey: secretVal,
      model: "gpt-6.3a",
      api: "chat_completions",
      enabled: true,
    }));

    const createRes = await fetch(`${svc.url}/api/rules`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-fpguard-key": svc.token },
      body: JSON.stringify({
        name: "GPT-6.3a 十渠道自动优选",
        expectedModel: "gpt-6.3a",
        threshold: 0.8,
        triggers: ["group/gpt-6.3a", "gpt-6.3a"],
        candidates,
      }),
    });
    assert.equal(createRes.status, 201);
    const { rule } = await createRes.json();

    // Ensure secret never leaked into state.json or /api/state
    const stateJsonRaw = readFileSync(svc.store.stateFile, "utf8");
    assert.ok(!stateJsonRaw.includes(secretVal));
    const apiStateText = await (await fetch(`${svc.url}/api/state`, { headers: { "x-fpguard-key": svc.token } })).text();
    assert.ok(!apiStateText.includes(secretVal));

    // Trigger synchronous hunt
    const huntRes = await fetch(`${svc.url}/api/rules/${rule.id}/hunt`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-fpguard-key": svc.token },
      body: JSON.stringify({ wait: true }),
    });
    assert.equal(huntRes.status, 200);
    const hunt = await huntRes.json();

    assert.equal(hunt.status, "locked");
    assert.equal(hunt.probesUsed, 5);
    assert.equal(hunt.switchedTo, "p5/gpt-6.3a");

    // Verify p6..p10 were NEVER called!
    const uniqueProviders = [...new Set(hitProviders)];
    assert.deepEqual(uniqueProviders, ["p1", "p2", "p3", "p4", "p5"]);

    // Verify patched guard.middleware.js actually routes group/gpt-6.3a -> p5/gpt-6.3a!
    const mwMod = await import(`${pathToFileURL(mwPath).href}?e2e=${Date.now()}`);
    const ctx = { state: {}, reject: (s, m) => ({ s, m }) };
    const rewritten = mwMod.onRequest({ model: "group/gpt-6.3a" }, ctx);
    assert.equal(rewritten.model, "p5/gpt-6.3a");
    assert.equal(mwMod.onEvent({ model: "p5/gpt-6.3a" }, ctx).model, "group/gpt-6.3a");
  } finally {
    await svc.close();
    await new Promise((r) => mockUpstream.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("end-to-end: Magpie model selection + auto-create group + single-lock update after hunt", async () => {
  const dir = mkdtempSync(join(os.tmpdir(), "fpguard-e2e-grp-"));
  const configDir = join(dir, "magpie");
  mkdirSync(configDir, { recursive: true });
  const dataDir = join(dir, "data");
  const mwPath = join(dir, "guard.middleware.js");
  copyFileSync(SRC_MW, mwPath);

  const cliCalls = [];
  const createdGroups = new Set();
  const execImpl = async (cmd, args) => {
    cliCalls.push([cmd, args]);
    if (args[1] === "add") {
      createdGroups.add(args[2]);
      writeFileSync(
        join(configDir, "providers.json"),
        JSON.stringify({
          providers: [],
          groups: [...createdGroups].map((id) => ({ id, members: [args[3].replace(/^models=/, "")] })),
        }),
        "utf8",
      );
      return "created";
    }
    if (args[1] === "set") {
      if (!createdGroups.has(args[2])) throw new Error(`group not found: ${args[2]}`);
      return "updated";
    }
    return "ok";
  };

  // p3 and p4 qualify. p4 has faster greeting TTFT, but slower fingerprint samples.
  const detector = {
    async measureGreeting(target) {
      return { ttftMs: target.route === "p4/gpt-6.3a" ? 60 : 110 };
    },
    async probe(target) {
      const ok = ["p3/gpt-6.3a", "p4/gpt-6.3a"].includes(target.route);
      return {
        ttftMs: target.route === "p4/gpt-6.3a" ? 400 : 20,
        samples: [],
        latencyMs: 30,
        error: null,
        analysis: {
          decision: "scored",
          prediction: ok ? "gpt-6.3a" : "other",
          prediction_name: ok ? "GPT-6.3a" : "Other",
          family_prediction: ok ? "gpt" : "other",
          family_prediction_name: ok ? "GPT" : "Other",
          results: ok
            ? [{ model: "gpt-6.3a", display_name: "GPT-6.3a", family: "gpt", family_name: "GPT", score: 0.95, probability: 0.92 }]
            : [
                { model: "other", display_name: "Other", family: "other", family_name: "Other", score: 0.9, probability: 0.85 },
                { model: "gpt-6.3a", display_name: "GPT-6.3a", family: "gpt", family_name: "GPT", score: 0.2, probability: 0.15 },
              ],
          ranking_score: 0.95,
          probability: ok ? 0.92 : 0.85,
          probability_status: "reference_calibrated",
          probability_scope: "closed_set",
          used_outputs: 3,
          sequence: { model_like: true },
          evidence: { insufficient: false, reason: "" },
        },
      };
    },
    async getCatalog() {
      return { models: [] };
    },
  };

  const svc = await startService({
    port: 0,
    configDir,
    dataDir,
    middlewarePath: mwPath,
    detector,
    execImpl,
    bypassWaitMs: 0,
    startScheduler: false,
  });

  try {
    // Prepare empty providers.json (group fp-gpt-6-3a does NOT exist yet)
    writeFileSync(join(configDir, "providers.json"), JSON.stringify({ providers: [], groups: [] }), "utf8");

    const createRes = await fetch(`${svc.url}/api/rules`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-fpguard-key": svc.token },
      body: JSON.stringify({
        name: "GPT-6.3a 优选",
        expectedModel: "gpt-6.3a",
        syncGroupId: "fp-gpt-6-3a",
        groupSyncMode: "single_lock",
        checkIntervalMinutes: 45,
        threshold: 0.8,
        candidates: [
          { id: "c1", label: "p1 · gpt-6.3a", source: "magpie", providerId: "p1", model: "gpt-6.3a", enabled: true },
          { id: "c2", label: "p2 · gpt-6.3a", source: "magpie", providerId: "p2", model: "gpt-6.3a", enabled: true },
          { id: "c3", label: "p3 · gpt-6.3a", source: "magpie", providerId: "p3", model: "gpt-6.3a", enabled: true },
          { id: "c4", label: "p4 · gpt-6.3a", source: "magpie", providerId: "p4", model: "gpt-6.3a", enabled: true },
        ],
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.rule.checkIntervalMinutes, 45);
    assert.equal(created.sync.cli.ok, true);
    assert.equal(created.sync.cli.action, "created");
    assert.deepEqual(cliCalls[0], [
      "magpie",
      ["group", "add", "fp-gpt-6-3a", "models=p1/gpt-6.3a", "routing=order"],
    ]);

    // Hunt -> hits p3 (>=80%), stops before p4, updates Magpie group to ONLY p3/gpt-6.3a!
    const huntRes = await fetch(`${svc.url}/api/rules/${created.rule.id}/hunt`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-fpguard-key": svc.token },
      body: JSON.stringify({ wait: true }),
    });
    assert.equal(huntRes.status, 200);
    const hunt = await huntRes.json();
    assert.equal(hunt.status, "locked");
    assert.equal(hunt.probesUsed, 3);
    assert.equal(hunt.switchedTo, "p3/gpt-6.3a");

    // Verify group was updated with single locked winner p3/gpt-6.3a
    assert.deepEqual(cliCalls[1], [
      "magpie",
      ["group", "set", "fp-gpt-6-3a", "models=p3/gpt-6.3a"],
    ]);

    const stateRes = await fetch(`${svc.url}/api/state`, { headers: { "x-fpguard-key": svc.token } });
    const state = await stateRes.json();
    assert.equal(state.rules[0].lastGroupSync.ok, true);
    assert.equal(state.rules[0].lastGroupSync.singleLocked, true);
    assert.deepEqual(state.rules[0].lastGroupSync.members, ["p3/gpt-6.3a"]);
    assert.ok(state.scheduler.nextByRule[created.rule.id]);

    const post = async (action, body) => {
      const res = await fetch(`${svc.url}/api/rules/${created.rule.id}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-fpguard-key": svc.token },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 200);
      return res.json();
    };
    const update = await post("update", { selectionMode: "fastest_ttft", effort: "medium", applyEffortToRequests: true });
    assert.equal(update.rule.selectionMode, "fastest_ttft");
    const before = cliCalls.length;
    const race = await post("hunt", { wait: true });
    assert.equal(race.effort, "medium");
    assert.equal(race.greetingsUsed, 4);
    assert.equal(race.probesUsed, 4);
    assert.equal(race.switchedTo, "p4/gpt-6.3a");
    assert.equal(cliCalls.length, before + 1);
    assert.deepEqual(cliCalls.at(-1)[1], ["group", "set", "fp-gpt-6-3a", "models=p4/gpt-6.3a"]);
    const after = await (await fetch(`${svc.url}/api/state`, { headers: { "x-fpguard-key": svc.token } })).json();
    assert.equal(after.middlewareState.rules[0].requestEffort, "medium");
    assert.equal(after.middlewareState.rules[0].targetRoute, race.switchedTo);
    assert.equal(after.rules[0].candidateStates.c4.ttftMs, 60);
  } finally {
    await svc.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sandboxed opaque-origin (Origin: null) CORS, OPTIONS preflight, query ?key= auth, and relative UI assets", async () => {
  const dir = mkdtempSync(join(os.tmpdir(), "fpguard-cors-"));
  const configDir = join(dir, "magpie");
  mkdirSync(configDir, { recursive: true });
  const dataDir = join(dir, "data");
  const mwPath = join(dir, "guard.middleware.js");
  copyFileSync(SRC_MW, mwPath);

  const svc = await startService({
    port: 0,
    configDir,
    dataDir,
    middlewarePath: mwPath,
    bypassWaitMs: 0,
    startScheduler: false,
  });

  try {
    // 1. OPTIONS preflight from opaque sandbox origin succeeds with CORS headers
    const optRes = await fetch(`${svc.url}/api/providers`, {
      method: "OPTIONS",
      headers: {
        Origin: "null",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "x-fpguard-key",
      },
    });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get("access-control-allow-origin"), "*");
    assert.match(optRes.headers.get("access-control-allow-headers") || "", /x-fpguard-key/i);

    // 2. CORS-simple GET with ?key= and Origin: null (no custom headers!) succeeds
    const getRes = await fetch(`${svc.url}/api/providers?key=${encodeURIComponent(svc.token)}`, {
      method: "GET",
      headers: { Origin: "null" },
    });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get("access-control-allow-origin"), "*");
    const provData = await getRes.json();
    assert.ok(Array.isArray(provData.models));

    // 3. CORS-simple POST create / update / delete using text/plain + ?key= works with Origin: null
    const cRes = await fetch(`${svc.url}/api/rules?key=${encodeURIComponent(svc.token)}`, {
      method: "POST",
      headers: { Origin: "null", "Content-Type": "text/plain;charset=UTF-8" },
      body: JSON.stringify({
        name: "沙盒测试",
        expectedModel: "gpt-6.3a",
        candidates: [{ source: "magpie", providerId: "p1", model: "gpt-6.3a" }],
      }),
    });
    assert.equal(cRes.status, 201);
    const { rule } = await cRes.json();

    const uRes = await fetch(`${svc.url}/api/rules/${rule.id}/update?key=${encodeURIComponent(svc.token)}`, {
      method: "POST",
      headers: { Origin: "null", "Content-Type": "text/plain;charset=UTF-8" },
      body: JSON.stringify({
        name: "沙盒测试已改",
        expectedModel: "gpt-6.3a",
        checkIntervalMinutes: 60,
        candidates: [{ source: "magpie", providerId: "p1", model: "gpt-6.3a" }],
      }),
    });
    assert.equal(uRes.status, 200);
    const updated = await uRes.json();
    assert.equal(updated.rule.name, "沙盒测试已改");
    assert.equal(updated.rule.checkIntervalMinutes, 60);

    const dRes = await fetch(`${svc.url}/api/rules/${rule.id}/delete?key=${encodeURIComponent(svc.token)}`, {
      method: "POST",
      headers: { Origin: "null", "Content-Type": "text/plain;charset=UTF-8" },
      body: JSON.stringify({}),
    });
    assert.equal(dRes.status, 200);

    // 4. UI never uses root-absolute /api/, blocked window.confirm(), or sandbox-blocked <form>/type="submit"
    const appJs = readFileSync(fileURLToPath(new URL("../ui/app.js", import.meta.url)), "utf8");
    const indexHtml = readFileSync(fileURLToPath(new URL("../ui/index.html", import.meta.url)), "utf8");
    assert.doesNotMatch(appJs, /["'`]\/api\//);
    assert.doesNotMatch(appJs, /\bconfirm\s*\(/);
    assert.doesNotMatch(indexHtml, /<form\b/i);
    assert.doesNotMatch(indexHtml, /type\s*=\s*["']submit["']/i);
    // 5. Service token persists across restarts so open tabs never get 401 after plugin update
    const token1 = svc.token;
    await svc.close();
    const svc2 = await startService({
      port: 0,
      configDir,
      dataDir,
      middlewarePath: mwPath,
      bypassWaitMs: 0,
      startScheduler: false,
    });
    try {
      assert.equal(svc2.token, token1);
    } finally {
      await svc2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
