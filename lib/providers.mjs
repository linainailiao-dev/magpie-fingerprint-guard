// Magpie 供应商与路由分组读取 + 目标凭据解析。
// 安全约定：明文 API Key 仅在 resolveCandidate() 的返回值里短时出现，绝不进入状态、日志、响应或历史记录。

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeLoose, stripProviderPrefix } from "./matcher.mjs";
import { defaultConfigDir, slugifyGroupId } from "./store.mjs";

export const DEFAULT_GATEWAY = "127.0.0.1:3425";
export const GROUP_PREFIX = "group/";
export const ACCOUNT_PREFIX = "acct:";
export const ACCOUNT_HEADER = "X-Magpie-Account";
export const API_ORDER = ["responses", "chat_completions", "messages", "gemini"];

const MAGPIE_FIELDS = {
  chat: "chat_completions",
  responses: "responses",
  anthropic: "messages",
  gemini: "gemini",
};
const NATIVE_PATHS = {
  "/v1/chat/completions": "chat_completions",
  "/v1/responses": "responses",
  "/v1/messages": "messages",
};

export function maskKey(key) {
  const s = String(key ?? "");
  if (!s) return "";
  if (s.length < 12) return `…${s.slice(-2)}`;
  return `${s.slice(0, 3)}…${s.slice(-4)}`;
}

export function keyId(key) {
  return createHash("sha256").update(String(key)).digest("hex").slice(0, 10);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function strings(v) {
  return Array.isArray(v) ? v.filter((x) => typeof x === "string" && x) : [];
}

function isHttpUrl(v) {
  if (typeof v !== "string" || !v.trim()) return false;
  try {
    const u = new URL(v.trim());
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

function normalizeGatewayAddr(rawAddr) {
  let addr = typeof rawAddr === "string" ? rawAddr.trim() : "";
  addr = addr.replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  if (!/^[A-Za-z0-9.\-[\]:]+:\d{1,5}$/.test(addr)) return "";
  return addr.replace(/^0\.0\.0\.0:/, "127.0.0.1:").replace(/^\[::\]:/, "[::1]:");
}

export function gatewayAddr(configDir = defaultConfigDir()) {
  const fromEnv = normalizeGatewayAddr(process.env.MAGPIE_ADDR);
  if (fromEnv) return fromEnv;
  const raw = readJson(join(configDir, "gateway.json"), null);
  const fromFile = normalizeGatewayAddr(raw?.addr);
  return fromFile || DEFAULT_GATEWAY;
}

export function gatewayBase(configDir = defaultConfigDir()) {
  return `http://${gatewayAddr(configDir)}/v1`;
}

export function readMagpieGroupIds(configDir = defaultConfigDir()) {
  const file = readJson(join(configDir, "providers.json"), null);
  if (!file || typeof file !== "object") return null;
  const groups = Array.isArray(file.groups) ? file.groups : [];
  return new Set(
    groups
      .filter((g) => g && typeof g === "object" && typeof g.id === "string" && g.id.trim())
      .map((g) => g.id.trim().toLowerCase()),
  );
}

function readMagpieFiles(configDir) {
  const file = readJson(join(configDir, "providers.json"), null);
  const plugin = readJson(join(configDir, "plugin-providers.json"), null);
  return {
    providers: Array.isArray(file?.providers) ? file.providers.filter((p) => p && typeof p.id === "string" && p.id) : [],
    groups: Array.isArray(file?.groups) ? file.groups.filter((g) => g && typeof g === "object" && typeof g.id === "string" && g.id) : [],
    plugins: Array.isArray(plugin) ? plugin.filter((p) => p && typeof p.id === "string" && p.id) : [],
  };
}

function extractKeys(raw) {
  const out = [];
  const seen = new Set();
  const add = (name, key, off) => {
    if (typeof key !== "string" || !key) return;
    const id = keyId(key);
    if (seen.has(id)) return;
    seen.add(id);
    out.push({ id, name, key, off: Boolean(off) });
  };
  add(typeof raw.keyName === "string" && raw.keyName ? raw.keyName : "默认", raw.key, false);
  (Array.isArray(raw.keys) ? raw.keys : []).forEach((item, idx) => {
    if (item && typeof item === "object") {
      add(typeof item.name === "string" && item.name ? item.name : `密钥 ${idx + 1}`, item.key, item.off);
    }
  });
  return out;
}

function extractEndpoints(raw) {
  const out = {};
  for (const [field, api] of Object.entries(MAGPIE_FIELDS)) {
    if (isHttpUrl(raw[field])) out[api] = raw[field].trim();
  }
  return out;
}

function stripKeySuffix(ref) {
  const idx = ref.lastIndexOf("#");
  return idx > 0 ? ref.slice(0, idx) : ref;
}

export async function fetchGatewayModels(addr, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(`http://${addr}/v1/models`, {
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    });
    if (!res.ok) return null;
    const body = await res.json();
    if (!Array.isArray(body?.data)) return null;
    const models = new Map();
    const groupIds = new Set();
    for (const item of body.data) {
      if (!item || typeof item.id !== "string") continue;
      if (item.id.startsWith(GROUP_PREFIX)) {
        const gid = item.id.slice(GROUP_PREFIX.length);
        if (gid) groupIds.add(gid);
        continue;
      }
      const slash = item.id.indexOf("/");
      const owner = typeof item.owned_by === "string" && item.owned_by ? item.owned_by : slash > 0 ? item.id.slice(0, slash) : "";
      if (!owner) continue;
      const id = item.id.startsWith(`${owner}/`) ? item.id.slice(owner.length + 1) : item.id;
      if (!id) continue;
      const entry = {
        id,
        name: typeof item.display_name === "string" && item.display_name ? item.display_name : id,
        apis: [...new Set(strings(item.native_endpoints).map((p) => NATIVE_PATHS[p]).filter(Boolean))],
      };
      if (!models.has(owner)) models.set(owner, []);
      models.get(owner).push(entry);
    }
    return { models, groupIds };
  } catch {
    return null;
  }
}

export async function fetchGatewayAccounts(addr, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(`http://${addr}/v1/magpie/quotas`, {
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    });
    if (!res.ok) return null;
    const body = await res.json();
    if (!Array.isArray(body?.data)) return null;
    const out = new Map();
    for (const item of body.data) {
      if (!item || item.kind !== "subscription" || typeof item.provider !== "string" || typeof item.user !== "string" || !item.user) continue;
      if (!out.has(item.provider)) out.set(item.provider, []);
      const list = out.get(item.provider);
      if (!list.some((a) => a.user === item.user)) {
        list.push({ user: item.user, plan: typeof item.plan === "string" ? item.plan : "" });
      }
    }
    return out;
  } catch {
    return null;
  }
}

export async function discoverMagpie({ configDir = defaultConfigDir(), fetchImpl = fetch } = {}) {
  const addr = gatewayAddr(configDir);
  const files = readMagpieFiles(configDir);
  const [gwModels, gwAccounts] = await Promise.all([
    fetchGatewayModels(addr, fetchImpl),
    fetchGatewayAccounts(addr, fetchImpl),
  ]);

  const providers = [];
  const seen = new Set();

  for (const raw of files.providers) {
    if (raw.off === true || raw.disabled === true) continue;
    const id = raw.id;
    seen.add(id);
    const keys = extractKeys(raw).map(({ id: kid, name, key, off }) => ({ id: kid, name, hint: maskKey(key), off }));
    const accounts = (gwAccounts?.get(id) || []).map((a) => ({
      id: `${ACCOUNT_PREFIX}${a.user}`,
      name: a.user,
      hint: a.user,
      account: true,
      plan: a.plan,
      off: false,
    }));
    const endpoints = extractEndpoints(raw);
    const liveModels = gwModels?.models.get(id) || [];
    const fileModels = strings(raw.models).map((m) => ({ id: m, name: m, apis: Object.keys(endpoints) }));
    const modelMap = new Map();
    for (const m of [...liveModels, ...fileModels]) {
      if (!modelMap.has(m.id)) modelMap.set(m.id, m);
    }
    providers.push({
      id,
      name: typeof raw.name === "string" && raw.name ? raw.name : id,
      kind: keys.length > 0 ? "api" : "gateway",
      endpoints,
      keys: [...keys, ...accounts],
      models: [...modelMap.values()],
    });
  }

  for (const raw of files.plugins) {
    const id = raw.id;
    if (seen.has(id) || raw.off === true) continue;
    seen.add(id);
    const accounts = (gwAccounts?.get(id) || []).map((a) => ({
      id: `${ACCOUNT_PREFIX}${a.user}`,
      name: a.user,
      hint: a.user,
      account: true,
      plan: a.plan,
      off: false,
    }));
    const liveModels = gwModels?.models.get(id) || [];
    providers.push({
      id,
      name: typeof raw.name === "string" && raw.name ? raw.name : id,
      kind: "plugin",
      endpoints: {},
      keys: accounts,
      models: liveModels,
    });
  }

  if (gwModels) {
    for (const [id, liveModels] of gwModels.models.entries()) {
      if (seen.has(id)) continue;
      seen.add(id);
      const accounts = (gwAccounts?.get(id) || []).map((a) => ({
        id: `${ACCOUNT_PREFIX}${a.user}`,
        name: a.user,
        hint: a.user,
        account: true,
        plan: a.plan,
        off: false,
      }));
      providers.push({
        id,
        name: id,
        kind: accounts.length > 0 ? "subscription" : "gateway",
        endpoints: {},
        keys: accounts,
        models: liveModels,
      });
    }
  }

  const byId = new Map(providers.map((p) => [p.id, p]));
  const groups = [];
  for (const raw of files.groups) {
    if (raw.hidden === true) continue;
    const refs = strings(raw.members);
    if (!refs.length) continue;
    const offList = Array.isArray(raw.off) ? strings(raw.off) : [];
    const offExact = new Set(offList);
    const offBare = new Set(offList.map(stripKeySuffix));
    const members = refs.map((ref) => {
      const bare = stripKeySuffix(ref);
      const keyRef = bare.length < ref.length ? ref.slice(bare.length + 1) : "";
      const slash = bare.indexOf("/");
      const providerId = slash > 0 ? bare.slice(0, slash) : "";
      const model = slash > 0 ? bare.slice(slash + 1) : bare;
      const provider = byId.get(providerId) || null;
      const key = keyRef && provider ? provider.keys.find((k) => k.id === keyRef || (k.account && k.name === keyRef)) : null;
      return {
        ref,
        providerId,
        providerName: provider?.name || providerId,
        model,
        keyId: key ? key.id : keyRef || "",
        keyHint: key?.hint || "",
        off: offExact.has(ref) || offBare.has(bare),
      };
    });
    groups.push({
      id: raw.id,
      name: typeof raw.name === "string" && raw.name ? raw.name : raw.id,
      model: `${GROUP_PREFIX}${raw.id}`,
      routing: typeof raw.routing === "string" ? raw.routing : "",
      off: raw.off === true,
      inGateway: Boolean(gwModels?.groupIds.has(raw.id)),
      members,
    });
  }

  const models = [];
  const seenModelUid = new Set();
  for (const p of providers) {
    const activeKeys = (p.keys || []).filter((k) => !k.off);
    const accounts = activeKeys.filter((k) => k.account);
    const apiKeys = activeKeys.filter((k) => !k.account);
    const slots = [];
    if (accounts.length > 0 || apiKeys.length > 1) {
      for (const k of apiKeys) {
        slots.push({ keyId: k.id, keyName: k.name || k.hint, keyHint: k.hint, isAccount: false });
      }
      for (const a of accounts) {
        slots.push({ keyId: a.id, keyName: a.name, keyHint: a.hint, isAccount: true });
      }
    } else {
      slots.push({
        keyId: "",
        keyName: "",
        keyHint: apiKeys[0]?.hint || "",
        isAccount: false,
      });
    }

    for (const m of p.models || []) {
      const apis = Array.isArray(m.apis) && m.apis.length > 0 ? m.apis : Object.keys(p.endpoints || {});
      for (const slot of slots) {
        const uid = `${p.id}/${m.id}#${slot.keyId || "default"}`;
        if (seenModelUid.has(uid)) continue;
        seenModelUid.add(uid);
        const memberSuffix = slot.keyId
          ? slot.keyId.startsWith(ACCOUNT_PREFIX)
            ? slot.keyId.slice(ACCOUNT_PREFIX.length)
            : slot.keyId
          : "";
        models.push({
          uid,
          route: `${p.id}/${m.id}`,
          memberRef: memberSuffix ? `${p.id}/${m.id}#${memberSuffix}` : `${p.id}/${m.id}`,
          providerId: p.id,
          providerName: p.name,
          providerKind: p.kind,
          model: m.id,
          modelName: m.name || m.id,
          keyId: slot.keyId,
          keyName: slot.keyName,
          keyHint: slot.keyHint,
          isAccount: slot.isAccount,
          label: slot.keyName ? `${p.name} (${slot.keyName}) · ${m.id}` : `${p.name} · ${m.id}`,
          apis,
        });
      }
    }
  }

  // 自动聚合同名多渠道模型，便于在界面一键创建优选池
  const buckets = new Map();
  for (const item of models) {
    const bare = stripProviderPrefix(item.model);
    const key = normalizeLoose(bare);
    if (!key) continue;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(item);
  }
  const suggestedPools = [];
  for (const [key, items] of buckets.entries()) {
    if (items.length < 2) continue;
    const freq = new Map();
    for (const it of items) {
      const bare = stripProviderPrefix(it.model);
      freq.set(bare, (freq.get(bare) || 0) + 1);
    }
    const expectedModel = [...freq.entries()].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)[0][0];
    suggestedPools.push({
      key,
      expectedModel,
      suggestedGroupId: slugifyGroupId(`fp-${expectedModel}`),
      count: items.length,
      items,
    });
  }
  suggestedPools.sort((a, b) => b.count - a.count || a.expectedModel.localeCompare(b.expectedModel));

  return {
    configDir,
    gatewayAddr: addr,
    gatewayOnline: Boolean(gwModels),
    providers,
    models,
    suggestedPools,
    groups,
  };
}

function chooseApi(preferred, availableApis) {
  if (preferred && preferred !== "auto") return preferred;
  for (const api of API_ORDER) {
    if (availableApis.includes(api)) return api;
  }
  return "chat_completions";
}

function normalizeBaseUrl(rawUrl) {
  return String(rawUrl ?? "").trim().replace(/\/+$/, "");
}

// 解析候选目标的实际请求地址、协议与密钥（密钥仅在内存中流转）。
export function resolveCandidate(candidate, { configDir = defaultConfigDir(), store } = {}) {
  if (!candidate || typeof candidate !== "object") {
    throw new Error("无效的候选配置");
  }
  if (!candidate.model) {
    throw new Error(`候选「${candidate.label || candidate.id}」未填写模型名`);
  }

  if (candidate.source === "manual") {
    const baseUrl = normalizeBaseUrl(candidate.baseUrl);
    if (!isHttpUrl(baseUrl)) {
      throw new Error(`候选「${candidate.label}」的 baseUrl 无效`);
    }
    let apiKey = "";
    if (candidate.keyRef && candidate.keyRef.startsWith("env:")) {
      apiKey = process.env[candidate.keyRef.slice(4)] || "";
    } else if (store) {
      apiKey = store.getSecret(candidate.id);
    }
    const api = chooseApi(candidate.api, ["chat_completions", "responses", "messages", "gemini"]);
    return {
      baseUrl,
      apiKey,
      api,
      model: candidate.model,
      route: `${candidate.providerId || "manual"}/${candidate.model}`,
      headers: { ...(candidate.headers || {}) },
      viaGateway: false,
      accountUser: "",
      keyHint: maskKey(apiKey),
    };
  }

  // Magpie 供应商候选
  const addr = gatewayAddr(configDir);
  const gwBase = `http://${addr}/v1`;
  const files = readMagpieFiles(configDir);
  const raw = files.providers.find((p) => p.id === candidate.providerId) || null;
  const route = candidate.providerId ? `${candidate.providerId}/${candidate.model}` : candidate.model;
  const headers = { ...(candidate.headers || {}) };

  const wantsAccount = typeof candidate.keyId === "string" && candidate.keyId.startsWith(ACCOUNT_PREFIX);
  if (raw && !wantsAccount) {
    const endpoints = extractEndpoints(raw);
    const keys = extractKeys(raw).filter((k) => !k.off);
    const selectedKey = candidate.keyId
      ? extractKeys(raw).find((k) => k.id === candidate.keyId)
      : keys[0] || null;
    const availApis = Object.keys(endpoints);
    if (availApis.length > 0 && selectedKey?.key) {
      const api = chooseApi(candidate.api, availApis);
      if (endpoints[api]) {
        return {
          baseUrl: normalizeBaseUrl(endpoints[api]),
          apiKey: selectedKey.key,
          api,
          model: candidate.model,
          route,
          headers,
          viaGateway: false,
          accountUser: "",
          keyHint: maskKey(selectedKey.key),
        };
      }
    }
  }

  // 订阅账号 / 插件供应商 / 无直连端点供应商：通过本地 Magpie 网关调用
  let accountUser = "";
  if (wantsAccount) {
    accountUser = candidate.keyId.slice(ACCOUNT_PREFIX.length);
    headers[ACCOUNT_HEADER] = accountUser;
  }
  const api = chooseApi(candidate.api, ["responses", "chat_completions", "messages"]);
  return {
    baseUrl: gwBase,
    apiKey: "magpie-local",
    api,
    model: route,
    route,
    headers,
    viaGateway: true,
    accountUser,
    keyHint: accountUser || "gateway",
  };
}
