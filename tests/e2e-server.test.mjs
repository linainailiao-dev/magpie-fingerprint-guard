import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
