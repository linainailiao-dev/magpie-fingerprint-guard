import assert from "node:assert/strict";
import test from "node:test";
import { evaluateMatch } from "../lib/matcher.mjs";

function makeAnalysis(overrides = {}) {
  return {
    decision: "scored",
    prediction: "gpt-6.3a",
    prediction_name: "GPT-6.3a",
    family_prediction: "gpt",
    family_prediction_name: "GPT",
    results: [
      { model: "gpt-6.3a", display_name: "GPT-6.3a", family: "gpt", family_name: "GPT", score: 0.92, probability: 0.85 },
      { model: "claude-sonnet-4", display_name: "Claude Sonnet 4", family: "claude", family_name: "Claude", score: 0.31, probability: 0.15 },
    ],
    ranking_score: 0.92,
    probability: 0.85,
    probability_status: "reference_calibrated",
    probability_scope: "closed_set",
    calibration: null,
    used_outputs: 3,
    diagnostics: [],
    sequence: { autocorrelation: 0.01, small_step_share: 0.1, model_like: true },
    method: "unified",
    model_version: { base_sha256: "abc" },
    evidence: { insufficient: false, label: "ok", reason: "", threshold: null, method: "unified" },
    ...overrides,
  };
}

test("calibrated probability >= 80% matches", () => {
  const v = evaluateMatch(makeAnalysis(), { expectedModel: "gpt-6.3a", threshold: 0.8, matchMode: "alias" });
  assert.equal(v.matched, true);
  assert.equal(v.probability, 0.85);
  assert.equal(v.rank, 1);
  assert.match(v.reason, /85\.0%/);
});

test("calibrated probability 79.9% fails 80% threshold", () => {
  const a = makeAnalysis({
    results: [
      { model: "gpt-6.3a", display_name: "GPT-6.3a", family: "gpt", family_name: "GPT", score: 0.88, probability: 0.799 },
      { model: "gpt-5", display_name: "GPT-5", family: "gpt", family_name: "GPT", score: 0.4, probability: 0.201 },
    ],
    probability: 0.799,
  });
  const v = evaluateMatch(a, { expectedModel: "gpt-6.3a", threshold: 0.8 });
  assert.equal(v.matched, false);
  assert.equal(v.probability, 0.799);
});

test("alias mode matches gpt6.3a and provider prefix without matching gpt-6.3b", () => {
  const v1 = evaluateMatch(makeAnalysis(), { expectedModel: "gpt6.3a", threshold: 0.8, matchMode: "alias" });
  assert.equal(v1.matched, true);
  const v2 = evaluateMatch(makeAnalysis(), { expectedModel: "openai/GPT_6.3a", threshold: 0.8, matchMode: "alias" });
  assert.equal(v2.matched, true);
  const v3 = evaluateMatch(makeAnalysis(), { expectedModel: "gpt-6.3b", threshold: 0.8, matchMode: "alias" });
  assert.equal(v3.matched, false);
  assert.equal(v3.probability, null);
});

test("exact mode rejects loose separator difference", () => {
  const v = evaluateMatch(makeAnalysis(), { expectedModel: "gpt6.3a", threshold: 0.8, matchMode: "exact" });
  assert.equal(v.matched, false);
});

test("family mode sums probabilities across matching family entries", () => {
  const a = makeAnalysis({
    results: [
      { model: "gpt-6.3a", display_name: "GPT-6.3a", family: "gpt", family_name: "GPT", score: 0.8, probability: 0.52 },
      { model: "gpt-6.3-mini", display_name: "GPT-6.3 Mini", family: "gpt", family_name: "GPT", score: 0.65, probability: 0.34 },
      { model: "qwen-3", display_name: "Qwen 3", family: "qwen", family_name: "Qwen", score: 0.2, probability: 0.14 },
    ],
    probability: 0.52,
  });
  const v = evaluateMatch(a, { expectedModel: "gpt", threshold: 0.8, matchMode: "family" });
  assert.equal(v.matched, true);
  assert.ok(Math.abs(v.probability - 0.86) < 1e-6);
});

test("partial / uncalibrated / unscorable / not_model never fake probabilities", () => {
  const partial = makeAnalysis({
    decision: "partial",
    probability_status: "unavailable",
    probability: null,
    used_outputs: 2,
    results: [{ model: "gpt-6.3a", display_name: "GPT-6.3a", family: "gpt", family_name: "GPT", score: 0.9, probability: null }],
  });
  const vp = evaluateMatch(partial, { expectedModel: "gpt-6.3a", threshold: 0.8 });
  assert.equal(vp.matched, false);
  assert.equal(vp.probability, null);
  assert.match(vp.reason, /2 份有效样本/);

  const vu = evaluateMatch(makeAnalysis({ decision: "unscorable", results: [] }), { expectedModel: "gpt-6.3a" });
  assert.equal(vu.matched, false);

  const vn = evaluateMatch(makeAnalysis({ decision: "not_model", results: [] }), { expectedModel: "gpt-6.3a" });
  assert.equal(vn.matched, false);
});
