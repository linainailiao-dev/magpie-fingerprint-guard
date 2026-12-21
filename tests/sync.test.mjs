import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildGroupModelsOrder, createSyncService } from "../lib/sync.mjs";

const SRC_MW = fileURLToPath(new URL("../guard.middleware.js", import.meta.url));

test("writeGuardState is atomic and idempotent", () => {
  const dir = mkdtempSync(join(os.tmpdir(), "fpguard-sync-"));
  const mwPath = join(dir, "guard.middleware.js");
  copyFileSync(SRC_MW, mwPath);
  try {
    const sync = createSyncService({ middlewarePath: mwPath });
    const rules = [
      {
        id: "r1",
        name: "Pool",
        enabled: true,
        expectedModel: "gpt-6.3a",
        threshold: 0.8,
        triggers: ["gpt-6.3a"],
        status: "locked",
        activeCandidateId: "c1",
        activeRoute: "p1/gpt-6.3a",
        candidates: [{ id: "c1", source: "magpie", providerId: "p1", model: "gpt-6.3a", enabled: true }],
        candidateStates: { c1: { status: "matched", probability: 0.9 } },
      },
    ];
    const now = new Date("2026-12-21T12:00:00.000Z");
    const first = sync.writeGuardState(rules, now);
    assert.equal(first.ok, true);
    assert.equal(first.changed, true);
    const second = sync.writeGuardState(rules, now);
    assert.equal(second.ok, true);
    assert.equal(second.changed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildGroupModelsOrder places winner first and demotes mismatches", () => {
  const rule = {
    activeCandidateId: "c2",
    candidates: [
      { id: "c1", source: "magpie", providerId: "a", model: "gpt-6.3a", keyId: "k1", enabled: true },
      { id: "c2", source: "magpie", providerId: "b", model: "gpt-6.3a", keyId: "acct:user@ex.com", enabled: true },
      { id: "c3", source: "magpie", providerId: "c", model: "gpt-6.3a", enabled: true },
    ],
    candidateStates: {
      c1: { status: "mismatch", probability: 0.2 },
      c2: { status: "matched", probability: 0.88 },
    },
  };
  assert.deepEqual(buildGroupModelsOrder(rule), [
    "b/gpt-6.3a#user@ex.com",
    "c/gpt-6.3a",
    "a/gpt-6.3a#k1",
  ]);
});

test("syncGroupCli invokes magpie safely and rejects invalid group IDs", async () => {
  const calls = [];
  const sync = createSyncService({
    execImpl: async (cmd, args) => {
      calls.push([cmd, args]);
      return "ok";
    },
  });
  const ok = await sync.syncGroupCli({
    syncGroupId: "gpt-6.3a",
    activeCandidateId: "c1",
    candidates: [{ id: "c1", source: "magpie", providerId: "p1", model: "gpt-6.3a", enabled: true }],
    candidateStates: {},
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(calls, [["magpie", ["group", "set", "gpt-6.3a", "models=p1/gpt-6.3a"]]]);

  const bad = await sync.syncGroupCli({
    syncGroupId: "bad;rm -rf /",
    candidates: [{ id: "c1", source: "magpie", providerId: "p1", model: "gpt-6.3a", enabled: true }],
  });
  assert.equal(bad.ok, false);
  assert.equal(calls.length, 1);
});
