// 持久化存储：规则、设置、检测历史、每日探测计数，以及与 state.json 分离的手动供应商密钥。
// 约定：任何 API 密钥绝不写入 state.json，也绝不通过 sanitizeRule / publicState 暴露。

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";

export const SCHEMA_VERSION = 1;
export const MAX_HISTORY = 200;
export const FALLBACK_MODES = ["keep_original", "best_candidate", "reject"];
export const MATCH_MODES = ["alias", "exact", "family"];
export const EFFORT_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
export const SELECTION_MODES = ["first_match", "fastest_ttft"];
export const GROUP_SYNC_MODES = ["single_lock", "ordered_pool"];
export const APIS = ["auto", "responses", "chat_completions", "messages", "gemini"];

export function slugifyGroupId(value) {
  const raw = String(value ?? "")
    .trim()
    .replace(/^group\//i, "")
    .toLowerCase();
  const slug = raw
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "fp-model";
}

export function defaultConfigDir() {
  if (process.env.MAGPIE_CONFIG_DIR) return process.env.MAGPIE_CONFIG_DIR;
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg) return join(xdg, "magpie");
  return join(os.homedir(), ".config", "magpie");
}

export function defaultDataDir(configDir = defaultConfigDir()) {
  if (process.env.FPGUARD_DATA_DIR) return process.env.FPGUARD_DATA_DIR;
  return join(configDir, "plugin-data", "magpie-fingerprint-guard");
}

export function newId(prefix = "id") {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

export function defaultSettings() {
  return {
    port: 3498,
    defaultThreshold: 0.8,
    sampleCount: 3,
    parallel: 3,
    timeoutSec: 120,
    schedulerEnabled: true,
    intervalMinutes: 30,
    jitterMinutes: 3,
    dailyCap: 60,
    activeHours: {
      enabled: false,
      start: "00:00",
      end: "23:59",
    },
    dataSource: [],
    syncMiddleware: true,
    syncCli: true,
    strictSamples: false,
  };
}

export function todayKey(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function clampInt(value, min, max, fallback) {
  return Math.round(clampNumber(value, min, max, fallback));
}

function stringList(value, maxItems = 64) {
  const arr = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[\n,]+/)
      : [];
  const out = [];
  const seen = new Set();
  for (const raw of arr) {
    const item = String(raw ?? "").trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= maxItems) break;
  }
  return out;
}

function validClock(value, fallback) {
  const s = String(value ?? "").trim();
  return /^\d{2}:\d{2}$/.test(s) ? s : fallback;
}

function cleanHeaders(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k ?? "").trim();
    const val = String(v ?? "").trim();
    if (!key || !val) continue;
    if (/authorization|x-api-key|api-key|cookie/i.test(key)) continue;
    out[key] = val;
  }
  return out;
}

export function sanitizeSettings(patch, current = defaultSettings()) {
  const base = { ...defaultSettings(), ...current };
  const input = patch && typeof patch === "object" ? patch : {};
  const ah = input.activeHours && typeof input.activeHours === "object" ? input.activeHours : base.activeHours;
  return {
    port: clampInt(input.port ?? base.port, 1, 65535, base.port),
    defaultThreshold: clampNumber(input.defaultThreshold ?? base.defaultThreshold, 0.1, 1.0, base.defaultThreshold),
    sampleCount: clampInt(input.sampleCount ?? base.sampleCount, 1, 3, base.sampleCount),
    parallel: clampInt(input.parallel ?? base.parallel, 1, 3, base.parallel),
    timeoutSec: clampInt(input.timeoutSec ?? base.timeoutSec, 5, 600, base.timeoutSec),
    schedulerEnabled: Boolean(input.schedulerEnabled ?? base.schedulerEnabled),
    intervalMinutes: clampInt(input.intervalMinutes ?? base.intervalMinutes, 1, 1440, base.intervalMinutes),
    jitterMinutes: clampInt(input.jitterMinutes ?? base.jitterMinutes, 0, 120, base.jitterMinutes),
    dailyCap: clampInt(input.dailyCap ?? base.dailyCap, 1, 10000, base.dailyCap),
    activeHours: {
      enabled: Boolean(ah?.enabled),
      start: validClock(ah?.start, "00:00"),
      end: validClock(ah?.end, "23:59"),
    },
    dataSource: Array.isArray(input.dataSource) ? stringList(input.dataSource, 8) : stringList(base.dataSource, 8),
    syncMiddleware: Boolean(input.syncMiddleware ?? base.syncMiddleware),
    syncCli: Boolean(input.syncCli ?? base.syncCli),
    strictSamples: Boolean(input.strictSamples ?? base.strictSamples),
  };
}

export function sanitizeCandidate(raw, index = 0) {
  const src = raw && typeof raw === "object" ? raw : {};
  const source = src.source === "manual" ? "manual" : "magpie";
  const providerId = String(src.providerId ?? "").trim();
  const model = String(src.model ?? "").trim();
  const api = APIS.includes(src.api) ? src.api : "auto";
  const baseUrl = String(src.baseUrl ?? "").trim();
  const keyId = String(src.keyId ?? "").trim();
  const label = String(src.label ?? "").trim() || (source === "magpie" ? `${providerId || "provider"}/${model || "model"}` : `候选 ${index + 1}`);
  return {
    id: typeof src.id === "string" && src.id.trim() ? src.id.trim() : newId("cand"),
    label,
    source,
    providerId,
    model,
    keyId,
    api,
    baseUrl,
    keyRef: typeof src.keyRef === "string" ? src.keyRef.trim() : "",
    headers: cleanHeaders(src.headers),
    enabled: src.enabled !== false,
  };
}

export function sanitizeRule(raw, existing = null, settings = defaultSettings()) {
  const src = raw && typeof raw === "object" ? raw : {};
  const base = existing || {};
  const expectedModel = String(src.expectedModel ?? base.expectedModel ?? "").trim();
  const matchMode = MATCH_MODES.includes(src.matchMode ?? base.matchMode) ? (src.matchMode ?? base.matchMode) : "alias";
  const fallbackMode = FALLBACK_MODES.includes(src.fallbackMode ?? base.fallbackMode) ? (src.fallbackMode ?? base.fallbackMode) : "keep_original";
  const selectionMode = src.selectionMode ?? base.selectionMode;
  const effort = String(src.effort ?? base.effort ?? "").trim().toLowerCase();
  const rawAliases = src.expectedAliases !== undefined ? src.expectedAliases : base.expectedAliases;
  const expectedAliases = stringList(rawAliases, 32);
  if (expectedModel && !expectedAliases.includes(expectedModel)) {
    expectedAliases.unshift(expectedModel);
  }
  const triggers = src.triggers !== undefined ? stringList(src.triggers, 64) : stringList(base.triggers, 64);
  const candidatesInput = Array.isArray(src.candidates) ? src.candidates : Array.isArray(base.candidates) ? base.candidates : [];
  const candidates = candidatesInput.map((c, idx) => sanitizeCandidate(c, idx));
  const groupSyncMode = GROUP_SYNC_MODES.includes(src.groupSyncMode ?? base.groupSyncMode)
    ? (src.groupSyncMode ?? base.groupSyncMode)
    : "single_lock";

  let checkIntervalMinutes = base.checkIntervalMinutes ?? null;
  if (src.checkIntervalMinutes !== undefined) {
    if (src.checkIntervalMinutes === null || src.checkIntervalMinutes === "") {
      checkIntervalMinutes = null;
    } else {
      checkIntervalMinutes = clampInt(src.checkIntervalMinutes, 0, 10080, null);
    }
  }
  const autoHuntOnScheduled =
    checkIntervalMinutes === 0
      ? false
      : src.autoHuntOnScheduled !== undefined
        ? Boolean(src.autoHuntOnScheduled)
        : checkIntervalMinutes !== null
          ? true
          : base.autoHuntOnScheduled !== false;

  const rawGroupId = String(src.syncGroupId ?? base.syncGroupId ?? "")
    .trim()
    .replace(/^group\//i, "");

  return {
    id: typeof base.id === "string" && base.id ? base.id : typeof src.id === "string" && src.id.trim() ? src.id.trim() : newId("rule"),
    name: String(src.name ?? base.name ?? expectedModel ?? "未命名规则").trim() || "未命名规则",
    enabled: src.enabled !== undefined ? Boolean(src.enabled) : base.enabled !== false,
    expectedModel,
    expectedAliases,
    matchMode,
    threshold: clampNumber(src.threshold ?? base.threshold ?? settings.defaultThreshold, 0.1, 1.0, settings.defaultThreshold),
    triggers,
    rewriteEnabled: src.rewriteEnabled !== undefined ? Boolean(src.rewriteEnabled) : base.rewriteEnabled !== false,
    restoreModelName: src.restoreModelName !== undefined ? Boolean(src.restoreModelName) : base.restoreModelName !== false,
    syncGroupId: rawGroupId,
    groupSyncMode,
    autoCreateGroup: src.autoCreateGroup !== undefined ? Boolean(src.autoCreateGroup) : base.autoCreateGroup !== false,
    takeoverCandidates: src.takeoverCandidates !== undefined ? Boolean(src.takeoverCandidates) : Boolean(base.takeoverCandidates),
    fallbackMode,
    autoHuntOnScheduled,
    checkIntervalMinutes,
    selectionMode: SELECTION_MODES.includes(selectionMode) ? selectionMode : "first_match",
    recheckWinnerFirst: src.recheckWinnerFirst !== undefined ? Boolean(src.recheckWinnerFirst) : base.recheckWinnerFirst !== false,
    cooldownMinutes: clampInt(src.cooldownMinutes ?? base.cooldownMinutes ?? 10, 0, 1440, 10),
    sampleCount: clampInt(src.sampleCount ?? base.sampleCount ?? settings.sampleCount, 1, 3, settings.sampleCount),
    parallel: clampInt(src.parallel ?? base.parallel ?? settings.parallel, 1, 3, settings.parallel),
    timeoutSec: clampInt(src.timeoutSec ?? base.timeoutSec ?? settings.timeoutSec, 5, 600, settings.timeoutSec),
    strictSamples: src.strictSamples !== undefined ? Boolean(src.strictSamples) : Boolean(base.strictSamples ?? settings.strictSamples),
    // 兼容通过 API 保存的 Gemini 数字思考预算。
    effort: EFFORT_LEVELS.includes(effort) || /^(-1|\d+)$/.test(effort) ? effort : "",
    applyEffortToRequests: Boolean(src.applyEffortToRequests ?? base.applyEffortToRequests),
    serviceTier: ["default", "flex", "fast", "ultrafast"].includes(src.serviceTier ?? base.serviceTier)
      ? (src.serviceTier ?? base.serviceTier)
      : "default",
    candidates,
    // 运行态字段（由 hunter 维护，外部更新候选时保留仍存在的候选状态）
    activeCandidateId: base.activeCandidateId ?? null,
    activeRoute: base.activeRoute ?? null,
    activeReason: base.activeReason ?? "",
    activeProbability: typeof base.activeProbability === "number" ? base.activeProbability : null,
    activeScore: typeof base.activeScore === "number" ? base.activeScore : null,
    activeUpdatedAt: base.activeUpdatedAt ?? null,
    status: base.status ?? "idle",
    lastHuntAt: base.lastHuntAt ?? null,
    lastSummary: base.lastSummary ?? "",
    lastGroupSync: base.lastGroupSync ?? null,
    candidateStates: base.candidateStates && typeof base.candidateStates === "object" ? base.candidateStates : {},
  };
}

function emptyState() {
  return {
    version: SCHEMA_VERSION,
    settings: defaultSettings(),
    rules: [],
    history: [],
    usage: { date: todayKey(), probes: 0 },
    lastSync: null,
  };
}

function readJsonSafe(file, fallback) {
  try {
    if (!existsSync(file)) return fallback;
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, data, mode = 0o600) {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode });
  try {
    chmodSync(tmp, mode);
  } catch {
    // 部分文件系统（如 Android FUSE / Windows）不支持 chmod。
  }
  renameSync(tmp, file);
  try {
    chmodSync(file, mode);
  } catch {
    // 同上。
  }
}

export function createLock() {
  let chain = Promise.resolve();
  return function runExclusive(fn) {
    const next = chain.then(fn, fn);
    chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
}

export function openStore(dataDir = defaultDataDir()) {
  const stateFile = join(dataDir, "state.json");
  const secretsFile = join(dataDir, "secrets.json");
  const runLock = createLock();

  function loadRaw() {
    const raw = readJsonSafe(stateFile, null);
    if (!raw || typeof raw !== "object") return emptyState();
    const settings = sanitizeSettings(raw.settings, defaultSettings());
    const rules = Array.isArray(raw.rules)
      ? raw.rules.map((r) => sanitizeRule(r, r, settings))
      : [];
    const history = Array.isArray(raw.history) ? raw.history.slice(0, MAX_HISTORY) : [];
    const usage =
      raw.usage && typeof raw.usage === "object" && typeof raw.usage.date === "string"
        ? { date: raw.usage.date, probes: clampInt(raw.usage.probes, 0, 1000000, 0) }
        : { date: todayKey(), probes: 0 };
    return {
      version: SCHEMA_VERSION,
      settings,
      rules,
      history,
      usage,
      lastSync: raw.lastSync ?? null,
    };
  }

  let state = loadRaw();

  function loadSecrets() {
    const raw = readJsonSafe(secretsFile, {});
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  }

  function save() {
    writeJsonAtomic(stateFile, state, 0o600);
  }

  return {
    dataDir,
    stateFile,
    secretsFile,
    get() {
      return state;
    },
    getSettings() {
      return state.settings;
    },
    getRules() {
      return state.rules;
    },
    getRule(id) {
      return state.rules.find((r) => r.id === id) || null;
    },
    getHistory(limit = 50, ruleId = "") {
      const list = ruleId ? state.history.filter((h) => h.ruleId === ruleId) : state.history;
      return list.slice(0, Math.max(1, Math.min(MAX_HISTORY, Number(limit) || 50)));
    },
    getDailyProbes(now = new Date()) {
      const key = todayKey(now);
      if (state.usage.date !== key) {
        state.usage = { date: key, probes: 0 };
      }
      return state.usage.probes;
    },
    async mutate(fn) {
      return runLock(async () => {
        const result = await fn(state);
        save();
        return result;
      });
    },
    async updateSettings(patch) {
      return this.mutate((s) => {
        s.settings = sanitizeSettings(patch, s.settings);
        return s.settings;
      });
    },
    async upsertRule(payload) {
      return this.mutate((s) => {
        const idx = payload?.id ? s.rules.findIndex((r) => r.id === payload.id) : -1;
        const existing = idx >= 0 ? s.rules[idx] : null;
        const next = sanitizeRule(payload, existing, s.settings);
        // 清理已删除候选的运行态；如果当前锁定候选被删或禁用则重置锁定状态。
        const liveIds = new Set(next.candidates.map((c) => c.id));
        const keptStates = {};
        for (const [cid, st] of Object.entries(next.candidateStates)) {
          if (liveIds.has(cid)) keptStates[cid] = st;
        }
        next.candidateStates = keptStates;
        if (next.activeCandidateId) {
          const active = next.candidates.find((c) => c.id === next.activeCandidateId);
          if (!active || !active.enabled) {
            next.activeCandidateId = null;
            next.activeRoute = null;
            next.activeProbability = null;
            next.activeScore = null;
            next.activeReason = "当前锁定候选已移除或停用";
            next.status = "idle";
          }
        }
        if (idx >= 0) {
          s.rules[idx] = next;
        } else {
          s.rules.push(next);
        }
        return next;
      });
    },
    async deleteRule(id) {
      return this.mutate((s) => {
        const idx = s.rules.findIndex((r) => r.id === id);
        if (idx < 0) return false;
        s.rules.splice(idx, 1);
        return true;
      });
    },
    async addHistory(entry) {
      return this.mutate((s) => {
        s.history.unshift(entry);
        if (s.history.length > MAX_HISTORY) s.history.length = MAX_HISTORY;
        return entry;
      });
    },
    async incrementProbes(count = 1, now = new Date(), enforceCap = false) {
      return this.mutate((s) => {
        const key = todayKey(now);
        if (s.usage.date !== key) {
          s.usage = { date: key, probes: 0 };
        }
        // 检查与预留在同一把写锁内执行，避免多个池并行超额。
        const amount = Math.max(0, Number(count) || 0);
        if (enforceCap && s.usage.probes + amount > s.settings.dailyCap) return null;
        s.usage.probes += amount;
        return s.usage.probes;
      });
    },
    // 手动供应商密钥只写进独立的 secrets.json（0600），绝不进 state.json / API 响应。
    getSecret(candidateId) {
      const secrets = loadSecrets();
      const val = secrets[candidateId];
      return typeof val === "string" ? val : "";
    },
    hasSecret(candidateId) {
      return Boolean(this.getSecret(candidateId));
    },
    async setSecret(candidateId, apiKey) {
      return runLock(() => {
        const secrets = loadSecrets();
        if (typeof apiKey === "string" && apiKey.trim()) {
          secrets[candidateId] = apiKey.trim();
        } else {
          delete secrets[candidateId];
        }
        writeJsonAtomic(secretsFile, secrets, 0o600);
        return Boolean(secrets[candidateId]);
      });
    },
    publicState(now = new Date()) {
      const rules = state.rules.map((r) => ({
        ...r,
        candidates: r.candidates.map((c) => ({
          ...c,
          hasSecret: c.source === "manual" ? Boolean(c.keyRef || this.hasSecret(c.id)) : true,
        })),
      }));
      return {
        version: state.version,
        settings: state.settings,
        rules,
        history: state.history.slice(0, 50),
        usage: {
          date: todayKey(now),
          probes: this.getDailyProbes(now),
          dailyCap: state.settings.dailyCap,
        },
        lastSync: state.lastSync,
      };
    },
  };
}
