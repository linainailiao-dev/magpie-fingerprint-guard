// 双通道切换同步：
//   1. 原子更新 guard.middleware.js 中的 /*__GUARD_STATE_BEGIN__*/ ... /*__GUARD_STATE_END__*/ 状态块，
//      触发 Magpie gateway middleware 的 stamp() 在 1 秒内热重载，无需重启 Bun 宿主、无需改动 plugins.json。
//   2. 可选同步到 Magpie 原生路由分组（magpie group set <groupId> models=...），使用 execFile 参数数组避免命令注入。

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ACCOUNT_PREFIX } from "./providers.mjs";

export const STATE_BEGIN = "/*__GUARD_STATE_BEGIN__*/";
export const STATE_END = "/*__GUARD_STATE_END__*/";

const here = fileURLToPath(new URL(".", import.meta.url));
export const DEFAULT_MIDDLEWARE_PATH = join(here, "..", "guard.middleware.js");

const GROUP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function routeOfCandidate(candidate) {
  if (!candidate) return "";
  if (candidate.source === "manual") {
    return `${candidate.providerId || "manual"}/${candidate.model}`;
  }
  return candidate.providerId ? `${candidate.providerId}/${candidate.model}` : candidate.model;
}

export function accountOfCandidate(candidate) {
  if (!candidate || typeof candidate.keyId !== "string") return "";
  return candidate.keyId.startsWith(ACCOUNT_PREFIX) ? candidate.keyId.slice(ACCOUNT_PREFIX.length) : "";
}

export function buildGuardState(rules = [], bypasses = [], now = new Date()) {
  const nowMs = now.getTime();
  const activeBypasses = bypasses
    .filter((b) => b && typeof b.model === "string" && b.model && Number(b.expiresAt) > nowMs)
    .map((b) => ({ model: b.model, expiresAt: Math.round(Number(b.expiresAt)) }));

  const compactRules = rules
    .filter((r) => r && r.enabled)
    .map((r) => {
      const candidates = Array.isArray(r.candidates) ? r.candidates.filter((c) => c.enabled) : [];
      const active = r.activeCandidateId ? candidates.find((c) => c.id === r.activeCandidateId) || null : null;
      const targetRoute = active ? r.activeRoute || routeOfCandidate(active) : "";
      const states = r.candidateStates || {};
      const preferredRoutes = [];
      const rejectedRoutes = [];
      const rejectedAccounts = [];

      if (targetRoute) preferredRoutes.push(targetRoute);
      for (const c of candidates) {
        const route = routeOfCandidate(c);
        const st = states[c.id];
        if (!st) continue;
        if (st.status === "matched" && route && !preferredRoutes.includes(route)) {
          preferredRoutes.push(route);
        } else if (st.status === "mismatch" || st.status === "error") {
          if (route && route !== targetRoute && !rejectedRoutes.includes(route)) {
            rejectedRoutes.push(route);
          }
          const acct = accountOfCandidate(c);
          if (acct && !rejectedAccounts.includes(acct)) {
            rejectedAccounts.push(acct);
          }
        }
      }

      const triggers = [...new Set([...(Array.isArray(r.triggers) ? r.triggers : [])].map((t) => String(t).trim()).filter(Boolean))];
      if (r.syncGroupId && !triggers.includes(`group/${r.syncGroupId}`)) {
        triggers.push(`group/${r.syncGroupId}`);
      }

      return {
        id: r.id,
        name: r.name,
        enabled: true,
        expectedModel: r.expectedModel,
        threshold: r.threshold,
        triggers,
        rewriteEnabled: r.rewriteEnabled !== false,
        restoreModelName: r.restoreModelName !== false,
        status: r.status || "idle",
        fallbackMode: r.fallbackMode || "keep_original",
        syncGroupId: r.syncGroupId || "",
        targetRoute,
        targetProviderId: active?.providerId || "",
        targetModel: active?.model || "",
        targetAccount: active ? accountOfCandidate(active) : "",
        activeProbability: typeof r.activeProbability === "number" ? r.activeProbability : null,
        preferredRoutes,
        rejectedRoutes,
        rejectedAccounts,
      };
    });

  return {
    updatedAt: now.toISOString(),
    rules: compactRules,
    bypasses: activeBypasses,
  };
}

export function patchMiddlewareSource(source, guardState) {
  const startIdx = source.indexOf(STATE_BEGIN);
  const endIdx = source.indexOf(STATE_END);
  if (startIdx < 0 || endIdx < 0 || endIdx < startIdx) {
    throw new Error("guard.middleware.js 缺少状态标记块 /*__GUARD_STATE_BEGIN__*/ ... /*__GUARD_STATE_END__*/");
  }
  const serialized = JSON.stringify(guardState, null, 2);
  const block = `${STATE_BEGIN}\nconst GUARD_STATE = ${serialized};\n${STATE_END}`;
  return source.slice(0, startIdx) + block + source.slice(endIdx + STATE_END.length);
}

export function buildGroupModelsOrder(rule) {
  const enabled = (Array.isArray(rule?.candidates) ? rule.candidates : []).filter((c) => c.enabled && c.source === "magpie" && c.providerId && c.model);
  if (enabled.length === 0) return [];
  const toMember = (c) => {
    const base = `${c.providerId}/${c.model}`;
    if (!c.keyId) return base;
    if (c.keyId.startsWith(ACCOUNT_PREFIX)) return `${base}#${c.keyId.slice(ACCOUNT_PREFIX.length)}`;
    return `${base}#${c.keyId}`;
  };
  const activeId = rule.activeCandidateId;
  const states = rule.candidateStates || {};
  const ordered = [...enabled].sort((a, b) => {
    if (a.id === activeId) return -1;
    if (b.id === activeId) return 1;
    const sa = states[a.id]?.status === "matched" ? 0 : states[a.id]?.status === "idle" || !states[a.id] ? 1 : 2;
    const sb = states[b.id]?.status === "matched" ? 0 : states[b.id]?.status === "idle" || !states[b.id] ? 1 : 2;
    if (sa !== sb) return sa - sb;
    const pa = typeof states[a.id]?.probability === "number" ? states[a.id].probability : -1;
    const pb = typeof states[b.id]?.probability === "number" ? states[b.id].probability : -1;
    return pb - pa;
  });
  return [...new Set(ordered.map(toMember))];
}

function defaultExecFile(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 10000 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(String(stderr || stdout || err.message).trim()));
      } else {
        resolve(String(stdout || "").trim());
      }
    });
  });
}

export function createSyncService({
  middlewarePath = DEFAULT_MIDDLEWARE_PATH,
  execImpl = defaultExecFile,
  magpieBin = "magpie",
  log = () => {},
} = {}) {
  const bypasses = new Map(); // model -> expiresAt (ms)

  function activeBypasses(nowMs = Date.now()) {
    const out = [];
    for (const [model, expiresAt] of bypasses.entries()) {
      if (expiresAt > nowMs) out.push({ model, expiresAt });
      else bypasses.delete(model);
    }
    return out;
  }

  function writeGuardState(rules, now = new Date()) {
    const guardState = buildGuardState(rules, activeBypasses(now.getTime()), now);
    if (!existsSync(middlewarePath)) {
      return { ok: false, mode: "missing", error: `未找到中间件文件：${middlewarePath}`, updatedAt: guardState.updatedAt };
    }
    try {
      const current = readFileSync(middlewarePath, "utf8");
      const next = patchMiddlewareSource(current, guardState);
      if (next === current) {
        return { ok: true, changed: false, updatedAt: guardState.updatedAt, rulesCount: guardState.rules.length };
      }
      const tmp = `${middlewarePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      writeFileSync(tmp, next, "utf8");
      renameSync(tmp, middlewarePath);
      return { ok: true, changed: true, updatedAt: guardState.updatedAt, rulesCount: guardState.rules.length };
    } catch (err) {
      const msg = String(err?.message || err);
      log("warn", `同步 guard.middleware.js 失败：${msg}`);
      return { ok: false, mode: "write_error", error: msg, updatedAt: guardState.updatedAt };
    }
  }

  async function syncGroupCli(rule) {
    const groupId = String(rule?.syncGroupId || "").trim();
    if (!groupId) return { ok: false, skipped: true, reason: "no_group" };
    if (!GROUP_ID_RE.test(groupId)) {
      return { ok: false, skipped: true, error: `非法分组 ID：${groupId}` };
    }
    const members = buildGroupModelsOrder(rule);
    if (members.length === 0) return { ok: false, skipped: true, reason: "no_magpie_candidates" };
    const args = ["group", "set", groupId, `models=${members.join(",")}`];
    try {
      const output = await execImpl(magpieBin, args);
      return { ok: true, groupId, members, output };
    } catch (err) {
      const msg = String(err?.message || err);
      log("warn", `同步路由分组 ${groupId} 失败：${msg}`);
      return { ok: false, groupId, members, error: msg };
    }
  }

  async function syncAll(store, { changedRule = null } = {}) {
    const settings = store.getSettings();
    const rules = store.getRules();
    const result = {
      middleware: null,
      cli: null,
      syncedAt: new Date().toISOString(),
    };
    if (settings.syncMiddleware) {
      result.middleware = writeGuardState(rules);
    } else {
      result.middleware = { ok: true, skipped: true, reason: "disabled" };
    }
    if (settings.syncCli && changedRule?.syncGroupId) {
      result.cli = await syncGroupCli(changedRule);
    }
    await store.mutate((s) => {
      s.lastSync = result;
    });
    return result;
  }

  function setBypass(model, rules, ttlMs = 150000) {
    if (!model) return;
    bypasses.set(model, Date.now() + Math.max(5000, ttlMs));
    writeGuardState(rules);
  }

  function clearBypass(model, rules) {
    if (!model) return;
    bypasses.delete(model);
    writeGuardState(rules);
  }

  return {
    middlewarePath,
    writeGuardState,
    syncGroupCli,
    syncAll,
    setBypass,
    clearBypass,
    activeBypasses,
  };
}
