import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";

import { discoverMagpie } from "../lib/providers.mjs";

test("discoverMagpie exposes flat selectable models and auto-detects same-name suggestedPools", async () => {
  const dir = mkdtempSync(join(os.tmpdir(), "fpguard-prov-"));
  try {
    writeFileSync(
      join(dir, "providers.json"),
      JSON.stringify({
        providers: [
          {
            id: "relay-a",
            name: "中转 A",
            key: "sk-aaaa111122223333",
            chat: "https://a.example.com/v1",
            models: ["gpt-6.3a", "deepseek-v3"],
          },
          {
            id: "relay-b",
            name: "中转 B",
            keys: [
              { name: "主号", key: "sk-bbbb111122223333" },
              { name: "备号", key: "sk-cccc111122223333" },
            ],
            chat: "https://b.example.com/v1",
            models: ["gpt-6.3a"],
          },
        ],
        groups: [],
      }),
      "utf8",
    );

    const mockFetch = async (url) => {
      if (url.endsWith("/v1/models")) {
        return {
          ok: true,
          json: async () => ({
            data: [
              { id: "relay-a/gpt-6.3a", owned_by: "relay-a" },
              { id: "relay-a/deepseek-v3", owned_by: "relay-a" },
              { id: "relay-b/gpt-6.3a", owned_by: "relay-b" },
              { id: "sub-c/gpt6.3a", owned_by: "sub-c" },
            ],
          }),
        };
      }
      if (url.endsWith("/v1/magpie/quotas")) {
        return {
          ok: true,
          json: async () => ({
            data: [
              { kind: "subscription", provider: "sub-c", user: "alice@ex.com", plan: "pro" },
              { kind: "subscription", provider: "sub-c", user: "bob@ex.com", plan: "pro" },
            ],
          }),
        };
      }
      return { ok: false };
    };

    const info = await discoverMagpie({ configDir: dir, fetchImpl: mockFetch });
    assert.equal(info.gatewayOnline, true);
    // relay-a: 2 models (1 key -> 2 entries)
    // relay-b: 1 model * 2 keys -> 2 entries
    // sub-c: 1 model * 2 subscription accounts -> 2 entries
    assert.equal(info.models.length, 6);

    // 5 entries share normalized model "gpt63a" -> auto suggestedPool!
    assert.equal(info.suggestedPools.length, 1);
    assert.equal(info.suggestedPools[0].count, 5);
    assert.equal(info.suggestedPools[0].expectedModel, "gpt-6.3a");
    assert.equal(info.suggestedPools[0].suggestedGroupId, "fp-gpt-6-3a");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
