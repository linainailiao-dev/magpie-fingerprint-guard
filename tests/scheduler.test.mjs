import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createScheduler, effectiveIntervalMinutes } from "../lib/scheduler.mjs";
import { openStore } from "../lib/store.mjs";

test("scheduler supports per-rule quality check intervals (custom, global inherit, and manual-only 0)", async () => {
  const dir = mkdtempSync(join(os.tmpdir(), "fpguard-sched-"));
  try {
    const store = openStore(dir);
    await store.updateSettings({
      schedulerEnabled: true,
      intervalMinutes: 30,
      jitterMinutes: 0,
      dailyCap: 100,
    });

    const cand = [{ id: "c1", source: "magpie", providerId: "p1", model: "gpt-6.3a", enabled: true }];
    const rFast = await store.upsertRule({
      id: "r_fast",
      name: "15分钟质检",
      expectedModel: "gpt-6.3a",
      checkIntervalMinutes: 15,
      candidates: cand,
    });
    const rInherit = await store.upsertRule({
      id: "r_inherit",
      name: "跟随全局30分钟",
      expectedModel: "gpt-6.3a",
      checkIntervalMinutes: null,
      candidates: cand,
    });
    const rSlow = await store.upsertRule({
      id: "r_slow",
      name: "60分钟质检",
      expectedModel: "gpt-6.3a",
      checkIntervalMinutes: 60,
      candidates: cand,
    });
    const rManual = await store.upsertRule({
      id: "r_manual",
      name: "仅手动",
      expectedModel: "gpt-6.3a",
      checkIntervalMinutes: 0,
      candidates: cand,
    });

    assert.equal(effectiveIntervalMinutes(rFast, store.getSettings()), 15);
    assert.equal(effectiveIntervalMinutes(rInherit, store.getSettings()), 30);
    assert.equal(effectiveIntervalMinutes(rSlow, store.getSettings()), 60);
    assert.equal(effectiveIntervalMinutes(rManual, store.getSettings()), null);

    let fakeNow = Date.parse("2026-12-21T10:00:00.000Z");
    const hunted = [];
    const hunter = {
      async huntRule(ruleId, opts) {
        hunted.push({ ruleId, reason: opts.reason, at: fakeNow });
        return { ok: true };
      },
    };

    const scheduler = createScheduler({
      store,
      hunter,
      nowFn: () => fakeNow,
      randomFn: () => 0,
    });

    scheduler.reschedule();
    const st0 = scheduler.status();
    assert.equal(st0.nextByRule.r_fast, "2026-12-21T10:15:00.000Z");
    assert.equal(st0.nextByRule.r_inherit, "2026-12-21T10:30:00.000Z");
    assert.equal(st0.nextByRule.r_slow, "2026-12-21T11:00:00.000Z");
    assert.equal(st0.nextByRule.r_manual, undefined);

    // +15 分钟：只有 r_fast 到期
    fakeNow += 15 * 60 * 1000;
    await scheduler.runDue();
    assert.deepEqual(
      hunted.map((x) => x.ruleId),
      ["r_fast"],
    );

    // 再 +15 分钟（总 +30 分钟）：r_fast 和 r_inherit 到期，r_slow 还没到期，r_manual 不触发
    hunted.length = 0;
    fakeNow += 15 * 60 * 1000;
    await scheduler.runDue();
    assert.deepEqual(
      hunted.map((x) => x.ruleId),
      ["r_fast", "r_inherit"],
    );

    // 再 +30 分钟（总 +60 分钟）：r_fast、r_inherit、r_slow 都到期
    hunted.length = 0;
    fakeNow += 30 * 60 * 1000;
    await scheduler.runDue();
    assert.deepEqual(
      hunted.map((x) => x.ruleId),
      ["r_fast", "r_inherit", "r_slow"],
    );

    scheduler.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
