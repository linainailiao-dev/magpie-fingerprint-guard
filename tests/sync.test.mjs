import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildGroupModels, buildGroupModelsOrder, buildGuardState, createSyncService } from "../lib/sync.mjs";

const SRC_MW = fileURLToPath(new URL("../guard.middleware.js", import.meta.url));

test("writeGuardState is atomic and idempotent", () => {
  const dir = mkdtempSync(join(os.tmpdir(), "fpguard-sync-"));
  const mwPath = join(dir, "guard.middleware.js");
  copyFileSync(SRC_MW, mwPath);
  try {
    const sync = createSyncService({ configDir: dir, middlewarePath: mwPath });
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

test("buildGroupModels defaults to single_lock (only winner) while ordered_pool preserves full ranked list", () => {
  const baseRule = {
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

  // 默认 single_lock：仅锁定达标的单个模型
  assert.deepEqual(buildGroupModels(baseRule), ["b/gpt-6.3a#user@ex.com"]);

  // ordered_pool：胜出者置顶，未达标置底
  assert.deepEqual(buildGroupModels({ ...baseRule, groupSyncMode: "ordered_pool" }), [
    "b/gpt-6.3a#user@ex.com",
    "c/gpt-6.3a",
    "a/gpt-6.3a#k1",
  ]);
  assert.deepEqual(buildGroupModelsOrder(baseRule), [
    "b/gpt-6.3a#user@ex.com",
    "c/gpt-6.3a",
    "a/gpt-6.3a#k1",
  ]);
});

test("syncGroupCli auto-creates missing Magpie group and updates existing group in single_lock mode", async () => {
  const dir = mkdtempSync(join(os.tmpdir(), "fpguard-grp-"));
  try {
    // 1. providers.json 中没有 fp-gpt-6-3a -> 自动调用 magpie group add 创建
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [], groups: [] }), "utf8");
    const calls = [];
    const sync = createSyncService({
      configDir: dir,
      execImpl: async (cmd, args) => {
        calls.push([cmd, args]);
        return "created";
      },
    });

    const rule = {
      syncGroupId: "fp-gpt-6-3a",
      groupSyncMode: "single_lock",
      autoCreateGroup: true,
      activeCandidateId: "c2",
      candidates: [
        { id: "c1", source: "magpie", providerId: "p1", model: "gpt-6.3a", enabled: true },
        { id: "c2", source: "magpie", providerId: "p2", model: "gpt-6.3a", enabled: true },
      ],
      candidateStates: { c2: { status: "matched", probability: 0.91 } },
    };

    const created = await sync.syncGroupCli(rule);
    assert.equal(created.ok, true);
    assert.equal(created.action, "created");
    assert.equal(created.exposedModel, "group/fp-gpt-6-3a");
    assert.equal(created.singleLocked, true);
    assert.deepEqual(calls[0], [
      "magpie",
      ["group", "add", "fp-gpt-6-3a", "models=p2/gpt-6.3a", "routing=order"],
    ]);

    // 2. 分组已存在于 providers.json -> 调用 magpie group set 更新单锁定模型
    writeFileSync(
      join(dir, "providers.json"),
      JSON.stringify({ providers: [], groups: [{ id: "fp-gpt-6-3a", members: ["p1/gpt-6.3a"] }] }),
      "utf8",
    );
    const updated = await sync.syncGroupCli(rule);
    assert.equal(updated.ok, true);
    assert.equal(updated.action, "updated");
    assert.deepEqual(calls[1], [
      "magpie",
      ["group", "set", "fp-gpt-6-3a", "models=p2/gpt-6.3a"],
    ]);

    // 3. 非法分组 ID 必须拦截
    const bad = await sync.syncGroupCli({
      syncGroupId: "bad;rm -rf /",
      candidates: [{ id: "c1", source: "magpie", providerId: "p1", model: "gpt-6.3a", enabled: true }],
    });
    assert.equal(bad.ok, false);
    assert.equal(calls.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("syncGroupCli falls back to group add when group set reports not found", async () => {
  const dir = mkdtempSync(join(os.tmpdir(), "fpguard-grp-fb-"));
  try {
    // 目录中无 providers.json -> 先尝试 set，收到 not found 后自动 add
    const calls = [];
    const sync = createSyncService({
      configDir: dir,
      execImpl: async (cmd, args) => {
        calls.push([cmd, args]);
        if (args[1] === "set") throw new Error("group not found: fp-demo");
        return "created";
      },
    });
    const res = await sync.syncGroupCli({
      syncGroupId: "fp-demo",
      autoCreateGroup: true,
      activeCandidateId: "c1",
      candidates: [{ id: "c1", source: "magpie", providerId: "p1", model: "gpt-6.3a", enabled: true }],
    });
    assert.equal(res.ok, true);
    assert.equal(res.action, "created");
    assert.deepEqual(calls, [
      ["magpie", ["group", "set", "fp-demo", "models=p1/gpt-6.3a"]],
      ["magpie", ["group", "add", "fp-demo", "models=p1/gpt-6.3a", "routing=order"]],
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildGuardState includes group trigger and optional candidate takeover routes", () => {
  const state = buildGuardState([
    {
      id: "r1",
      name: "Pool",
      enabled: true,
      expectedModel: "gpt-6.3a",
      threshold: 0.8,
      syncGroupId: "fp-gpt-6-3a",
      takeoverCandidates: true,
      triggers: [],
      status: "locked",
      activeCandidateId: "c2",
      activeRoute: "p2/gpt-6.3a",
      candidates: [
        { id: "c1", source: "magpie", providerId: "p1", model: "gpt-6.3a", enabled: true },
        { id: "c2", source: "magpie", providerId: "p2", model: "gpt-6.3a", enabled: true },
      ],
      candidateStates: {},
    },
  ]);
  assert.deepEqual(state.rules[0].triggers.sort(), ["gpt-6.3a", "group/fp-gpt-6-3a", "p1/gpt-6.3a", "p2/gpt-6.3a"]);
});

test("syncGroupCli retries bare provider/model if CLI rejects #account suffix", async () => {
  const dir = mkdtempSync(join(os.tmpdir(), "fpguard-grp-bare-"));
  try {
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ providers: [], groups: [] }), "utf8");
    const calls = [];
    const sync = createSyncService({
      configDir: dir,
      execImpl: async (cmd, args) => {
        calls.push([cmd, args]);
        if (args.some((a) => a.includes("#"))) {
          throw new Error("invalid model reference: codex/gpt-6.3-astra#scrum@icloud.com");
        }
        return "created";
      },
    });

    const res = await sync.syncGroupCli({
      syncGroupId: "fp-gpt-6-3-astra",
      activeCandidateId: "c1",
      candidates: [
        { id: "c1", source: "magpie", providerId: "codex", model: "gpt-6.3-astra", keyId: "acct:scrum@icloud.com", enabled: true },
      ],
    });
    assert.equal(res.ok, true);
    assert.equal(res.action, "created");
    assert.deepEqual(res.members, ["codex/gpt-6.3-astra"]);
    assert.equal(calls.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("syncGroupCli falls back to atomic providers.json write when magpie CLI is ENOENT", async () => {
  const dir = mkdtempSync(join(os.tmpdir(), "fpguard-grp-file-"));
  try {
    writeFileSync(
      join(dir, "providers.json"),
      JSON.stringify({
        providers: [{ id: "codex", name: "Codex" }],
        groups: [{ id: "existing", name: "Existing", members: ["a/b"] }],
      }),
      "utf8",
    );
    const sync = createSyncService({
      configDir: dir,
      execImpl: async () => {
        throw new Error("spawn magpie ENOENT");
      },
    });

    const created = await sync.syncGroupCli({
      name: "Astra 优选",
      syncGroupId: "fp-gpt-6-3-astra",
      activeCandidateId: "c1",
      candidates: [
        { id: "c1", source: "magpie", providerId: "codex", model: "gpt-6.3-astra", keyId: "acct:scrum@icloud.com", enabled: true },
      ],
    });
    assert.equal(created.ok, true);
    assert.equal(created.action, "created");
    assert.equal(created.via, "providers.json");

    const doc1 = JSON.parse(readFileSync(join(dir, "providers.json"), "utf8"));
    assert.equal(doc1.providers.length, 1);
    assert.equal(doc1.groups.length, 2);
    assert.deepEqual(doc1.groups[1], {
      id: "fp-gpt-6-3-astra",
      name: "Astra 优选",
      routing: "order",
      members: ["codex/gpt-6.3-astra#scrum@icloud.com"],
    });

    const updated = await sync.syncGroupCli({
      name: "Astra 优选",
      syncGroupId: "fp-gpt-6-3-astra",
      activeCandidateId: "c2",
      candidates: [
        { id: "c1", source: "magpie", providerId: "codex", model: "gpt-6.3-astra", keyId: "acct:scrum@icloud.com", enabled: true },
        { id: "c2", source: "magpie", providerId: "codex", model: "gpt-6.3-astra", keyId: "acct:next@icloud.com", enabled: true },
      ],
    });
    assert.equal(updated.ok, true);
    assert.equal(updated.action, "updated");
    assert.equal(updated.via, "providers.json");

    const doc2 = JSON.parse(readFileSync(join(dir, "providers.json"), "utf8"));
    assert.equal(doc2.groups.length, 2);
    assert.deepEqual(doc2.groups[1].members, ["codex/gpt-6.3-astra#next@icloud.com"]);

    // Also verify Bun's exact missing executable message triggers providers.json fallback
    const syncBun = createSyncService({
      configDir: dir,
      execImpl: async () => {
        throw new Error('Executable not found in $PATH: "magpie"');
      },
    });
    const bunRes = await syncBun.syncGroupCli({
      name: "Astra 优选",
      syncGroupId: "fp-bun-group",
      activeCandidateId: "c1",
      candidates: [
        { id: "c1", source: "magpie", providerId: "codex", model: "gpt-6.3-astra", keyId: "acct:scrum@icloud.com", enabled: true },
      ],
    });
    assert.equal(bunRes.ok, true);
    assert.equal(bunRes.action, "created");
    assert.equal(bunRes.via, "providers.json");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
