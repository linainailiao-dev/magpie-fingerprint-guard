// 双通道切换同步：
//   1. 原子更新 guard.middleware.js 中的 /*__GUARD_STATE_BEGIN__*/ ... /*__GUARD_STATE_END__*/ 状态块，
//      触发 Magpie gateway middleware 的 stamp() 在 1 秒内热重载，无需重启 Bun 宿主。
//   2. 默认开启 Magpie 原生分组更新模式（groupSyncMode="single_lock"）：
//      自动将检测达标并单锁定的模型写入 Magpie 路由分组（若分组不存在则自动 magpie group add 创建，
//      已存在则 magpie group set 更新），使该分组直接出现在 Magpie 模型列表和 /v1/models 中。

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readlinkSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ACCOUNT_PREFIX, readMagpieGroupIds } from "./providers.mjs";
import { defaultConfigDir, EFFORT_LEVELS } from "./store.mjs";
import { compareTtft } from "./matcher.mjs";

export const STATE_BEGIN = "/*__GUARD_STATE_BEGIN__*/";
export const STATE_END = "/*__GUARD_STATE_END__*/";

const here = fileURLToPath(new URL(".", import.meta.url));
export const DEFAULT_MIDDLEWARE_PATH = join(here, "..", "guard.middleware.js");

const GROUP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const NOT_FOUND_RE = /not found|no such|does not exist|doesn't exist|unknown group|找不到|不存在/i;
const ALREADY_EXISTS_RE = /already exists|duplicate|已存在|重复|\bexists\b/i;
const CLI_MISSING_RE = /ENOENT|EACCES|Executable not found|not found in \$?PATH|command not found|not recognized|No such file/i;

function isCliMissingError(err, msg = "") {
  if (err && (err.code === "ENOENT" || err.code === "EACCES")) return true;
  return CLI_MISSING_RE.test(String(msg || err?.message || ""));
}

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

export function toGroupMember(candidate) {
  if (!candidate || candidate.source !== "magpie" || !candidate.providerId || !candidate.model) return "";
  const base = `${candidate.providerId}/${candidate.model}`;
  if (!candidate.keyId) return base;
  if (candidate.keyId.startsWith(ACCOUNT_PREFIX)) {
    return `${base}#${candidate.keyId.slice(ACCOUNT_PREFIX.length)}`;
  }
  return `${base}#${candidate.keyId}`;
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

      const triggerSet = new Set(
        (Array.isArray(r.triggers) ? r.triggers : []).map((t) => String(t).trim()).filter(Boolean),
      );
      if (r.syncGroupId) {
        triggerSet.add(`group/${r.syncGroupId}`);
      }
      if (r.takeoverCandidates) {
        if (r.expectedModel) triggerSet.add(String(r.expectedModel).trim());
        for (const c of candidates) {
          const rt = routeOfCandidate(c);
          if (rt) triggerSet.add(rt);
        }
      }
      const triggers = [...triggerSet];

      return {
        id: r.id,
        name: r.name,
        enabled: true,
        expectedModel: r.expectedModel,
        threshold: r.threshold,
        triggers,
        rewriteEnabled: r.rewriteEnabled !== false,
        restoreModelName: r.restoreModelName !== false,
        requestEffort: r.applyEffortToRequests && EFFORT_LEVELS.includes(r.effort) ? r.effort : "",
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
  const enabled = (Array.isArray(rule?.candidates) ? rule.candidates : []).filter(
    (c) => c.enabled && c.source === "magpie" && c.providerId && c.model,
  );
  if (enabled.length === 0) return [];
  const activeId = rule.activeCandidateId;
  const states = rule.candidateStates || {};
  const ordered = [...enabled].sort((a, b) => {
    if (a.id === activeId) return -1;
    if (b.id === activeId) return 1;
    const sa = states[a.id]?.status === "matched" ? 0 : states[a.id]?.status === "idle" || !states[a.id] ? 1 : 2;
    const sb = states[b.id]?.status === "matched" ? 0 : states[b.id]?.status === "idle" || !states[b.id] ? 1 : 2;
    if (sa !== sb) return sa - sb;
    if (sa === 0 && rule.selectionMode === "fastest_ttft") return compareTtft(states[a.id], states[b.id]);
    const pa = typeof states[a.id]?.probability === "number" ? states[a.id].probability : -1;
    const pb = typeof states[b.id]?.probability === "number" ? states[b.id].probability : -1;
    return pb - pa;
  });
  return [...new Set(ordered.map(toGroupMember).filter(Boolean))];
}

// 默认采用 single_lock（单模型纯净锁定）：
//   - 已锁定（或降级选中最高分）时，分组仅写入这 1 个达标模型，避免 Magpie 误故障转移到假冒/未测模型。
//   - 尚未检测（idle）或全部未达标时，若需初始化分组，写入第 1 个启用模型占位（严格模式下由中间件返回 503）。
export function buildGroupModels(rule) {
  if (rule?.groupSyncMode === "ordered_pool") {
    return buildGroupModelsOrder(rule);
  }
  const enabled = (Array.isArray(rule?.candidates) ? rule.candidates : []).filter(
    (c) => c.enabled && c.source === "magpie" && c.providerId && c.model,
  );
  if (enabled.length === 0) return [];
  if (rule.activeCandidateId) {
    const active = enabled.find((c) => c.id === rule.activeCandidateId);
    if (active) {
      const ref = toGroupMember(active);
      if (ref) return [ref];
    }
  }
  const first = toGroupMember(enabled[0]);
  return first ? [first] : [];
}

function resolveMagpieBinary(preferred = "magpie") {
  if (preferred && preferred !== "magpie") return preferred;
  if (process.env.MAGPIE_BIN && existsSync(process.env.MAGPIE_BIN)) return process.env.MAGPIE_BIN;
  // Linux：插件宿主通常由 magpie 主进程直接拉起，可通过 /proc/<ppid>/exe 精准定位当前运行的 magpie
  if (process.platform === "linux" && process.ppid > 1) {
    try {
      const parentExe = readlinkSync(`/proc/${process.ppid}/exe`);
      if (parentExe && /^magpie/i.test(basename(parentExe)) && existsSync(parentExe)) {
        return parentExe;
      }
    } catch {
      // ignore
    }
  }
  const home = os.homedir();
  const execDir = process.execPath ? dirname(process.execPath) : "";
  const candidates = [
    ...(execDir ? [join(execDir, "magpie"), join(execDir, "..", "magpie")] : []),
    "/Applications/Magpie.app/Contents/MacOS/magpie",
    join(home, "Applications", "Magpie.app", "Contents", "MacOS", "magpie"),
    join(home, ".local", "bin", "magpie"),
    join(home, ".bun", "bin", "magpie"),
    "/opt/homebrew/bin/magpie",
    "/usr/local/bin/magpie",
    "/usr/bin/magpie",
    "/data/data/com.termux/files/usr/bin/magpie",
  ];
  for (const bin of candidates) {
    if (existsSync(bin)) return bin;
  }
  return "magpie";
}

function resolveMagpieConfigDir(preferred) {
  const candidates = [
    preferred,
    defaultConfigDir(),
    join(os.homedir(), ".config", "magpie"),
    join(os.homedir(), "Library", "Application Support", "magpie"),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (
      existsSync(join(dir, "providers.json")) ||
      existsSync(join(dir, "plugins.json")) ||
      existsSync(join(dir, "gateway.json"))
    ) {
      return dir;
    }
  }
  return preferred || defaultConfigDir();
}

function stripMemberSuffix(ref) {
  const idx = String(ref || "").lastIndexOf("#");
  return idx > 0 ? ref.slice(0, idx) : ref;
}

// 当本机找不到 magpie CLI 时，使用原子临时文件 + renameSync 安全写回 providers.json，
// 避免原地截断触发 Magpie 文件监听误报损坏，同时完整保留其余供应商与分组字段。
export function upsertGroupInProvidersFile(configDir, { groupId, name, members, autoCreate = true }) {
  const file = join(configDir, "providers.json");
  let doc = { providers: [], groups: [] };
  if (existsSync(file)) {
    const raw = readFileSync(file, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("providers.json 格式无效");
    }
    doc = parsed;
  }
  if (!Array.isArray(doc.groups)) doc.groups = [];
  const idx = doc.groups.findIndex(
    (g) => g && typeof g === "object" && typeof g.id === "string" && g.id.toLowerCase() === groupId.toLowerCase(),
  );
  if (idx < 0 && !autoCreate) {
    return { ok: false, skipped: true, reason: "group_missing" };
  }
  let action;
  if (idx >= 0) {
    doc.groups[idx] = {
      ...doc.groups[idx],
      routing: doc.groups[idx].routing || "order",
      members: [...members],
    };
    action = "updated";
  } else {
    doc.groups.push({
      id: groupId,
      name: name || groupId,
      routing: "order",
      members: [...members],
    });
    action = "created";
  }
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // ignore on FUSE / Windows
  }
  renameSync(tmp, file);
  return { ok: true, action };
}

function defaultExecFile(cmd, args) {
  const actualCmd = cmd === "magpie" ? resolveMagpieBinary(cmd) : cmd;
  return new Promise((resolve, reject) => {
    execFile(actualCmd, args, { timeout: 10000 }, (err, stdout, stderr) => {
      if (err) {
        const wrapped = new Error(String(stderr || stdout || err.message).trim());
        if (err.code) wrapped.code = err.code;
        reject(wrapped);
      } else {
        resolve(String(stdout || "").trim());
      }
    });
  });
}

export function createSyncService({
  configDir = defaultConfigDir(),
  middlewarePath = DEFAULT_MIDDLEWARE_PATH,
  execImpl = defaultExecFile,
  magpieBin = "magpie",
  allowFileFallback = true,
  log = () => {},
} = {}) {
  const bypasses = new Map(); // 同一模型可能被多个并发优选池同时探测。

  function activeBypasses(nowMs = Date.now()) {
    const out = [];
    for (const [model, { expiresAt }] of bypasses.entries()) {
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
    const groupId = String(rule?.syncGroupId || "")
      .trim()
      .replace(/^group\//i, "");
    const syncedAt = new Date().toISOString();
    if (!groupId) return { ok: false, skipped: true, reason: "no_group", syncedAt };
    const exposedModel = `group/${groupId}`;
    if (!GROUP_ID_RE.test(groupId)) {
      return { ok: false, skipped: true, groupId, exposedModel, error: `非法分组 ID：${groupId}`, syncedAt };
    }
    const members = buildGroupModels(rule);
    if (members.length === 0) {
      return { ok: false, skipped: true, reason: "no_magpie_candidates", groupId, exposedModel, syncedAt };
    }

    const autoCreate = rule?.autoCreateGroup !== false;
    const singleLocked = rule?.groupSyncMode !== "ordered_pool" && Boolean(rule?.activeCandidateId);
    const knownGroups = configDir ? readMagpieGroupIds(configDir) : null;
    const exists = knownGroups ? knownGroups.has(groupId.toLowerCase()) : null;

    const formatCmd = (args) =>
      `magpie ${args.map((a) => (/[#\s]/.test(a) ? `'${a}'` : a)).join(" ")}`;

    async function runCliForMembers(targetMembers) {
      const addArgs = ["group", "add", groupId, `models=${targetMembers.join(",")}`, "routing=order"];
      const setArgs = ["group", "set", groupId, `models=${targetMembers.join(",")}`];

      if (exists === false && !autoCreate) {
        return {
          ok: false,
          skipped: true,
          reason: "group_missing",
          groupId,
          exposedModel,
          members: targetMembers,
          singleLocked,
          fallbackCommand: formatCmd(addArgs),
          error: `Magpie 中尚不存在分组「${groupId}」，且已关闭自动创建`,
          syncedAt,
        };
      }

      if (exists === false) {
        try {
          const output = await execImpl(magpieBin, addArgs);
          return { ok: true, action: "created", via: "cli", groupId, exposedModel, members: targetMembers, singleLocked, output, syncedAt };
        } catch (err) {
          const msg = String(err?.message || err);
          const missing = isCliMissingError(err, msg);
          if (!missing && !NOT_FOUND_RE.test(msg) && ALREADY_EXISTS_RE.test(msg)) {
            try {
              const output = await execImpl(magpieBin, setArgs);
              return { ok: true, action: "updated", via: "cli", groupId, exposedModel, members: targetMembers, singleLocked, output, syncedAt };
            } catch (err2) {
              const msg2 = String(err2?.message || err2);
              return {
                ok: false,
                action: "error",
                cliMissing: isCliMissingError(err2, msg2),
                groupId,
                exposedModel,
                members: targetMembers,
                singleLocked,
                fallbackCommand: formatCmd(setArgs),
                error: msg2,
                syncedAt,
              };
            }
          }
          return {
            ok: false,
            action: "error",
            cliMissing: missing,
            groupId,
            exposedModel,
            members: targetMembers,
            singleLocked,
            fallbackCommand: formatCmd(addArgs),
            error: msg,
            syncedAt,
          };
        }
      }

      try {
        const output = await execImpl(magpieBin, setArgs);
        return { ok: true, action: "updated", via: "cli", groupId, exposedModel, members: targetMembers, singleLocked, output, syncedAt };
      } catch (err) {
        const msg = String(err?.message || err);
        const missing = isCliMissingError(err, msg);
        if (!missing && autoCreate && NOT_FOUND_RE.test(msg)) {
          try {
            const output = await execImpl(magpieBin, addArgs);
            return { ok: true, action: "created", via: "cli", groupId, exposedModel, members: targetMembers, singleLocked, output, syncedAt };
          } catch (err2) {
            const msg2 = String(err2?.message || err2);
            return {
              ok: false,
              action: "error",
              cliMissing: isCliMissingError(err2, msg2),
              groupId,
              exposedModel,
              members: targetMembers,
              singleLocked,
              fallbackCommand: formatCmd(addArgs),
              error: msg2,
              syncedAt,
            };
          }
        }
        return {
          ok: false,
          action: "error",
          cliMissing: missing,
          groupId,
          exposedModel,
          members: targetMembers,
          singleLocked,
          fallbackCommand: formatCmd(autoCreate ? addArgs : setArgs),
          error: msg,
          syncedAt,
        };
      }
    }

    let res = await runCliForMembers(members);

    // 若 CLI 存在但拒绝带 #账号 后缀的成员写法，自动降级用纯 provider/model 重试（具体账号由中间件 onAccount 单锁定）
    if (!res.ok && !res.skipped && !res.cliMissing) {
      const bareMembers = [...new Set(members.map(stripMemberSuffix).filter(Boolean))];
      if (bareMembers.length > 0 && bareMembers.join(",") !== members.join(",")) {
        const retry = await runCliForMembers(bareMembers);
        if (retry.ok) return retry;
      }
    }

    // 若因找不到 magpie 可执行文件失败（兼容 Node ENOENT 与 Bun "Executable not found in $PATH"），原子写入 providers.json 兜底
    if (!res.ok && !res.skipped && allowFileFallback && res.cliMissing) {
      const targetDir = resolveMagpieConfigDir(configDir);
      try {
        const direct = upsertGroupInProvidersFile(targetDir, {
          groupId,
          name: rule?.name || groupId,
          members,
          autoCreate,
        });
        if (direct.ok) {
          return {
            ok: true,
            action: direct.action,
            via: "providers.json",
            groupId,
            exposedModel,
            members,
            singleLocked,
            syncedAt,
          };
        }
      } catch (err) {
        log("warn", `providers.json 兜底写入分组 ${groupId} 失败：${String(err?.message || err)}`);
      }
    }

    if (!res.ok && !res.skipped) {
      log("warn", `同步路由分组 ${groupId} 失败：${res.error}`);
    }
    return res;
  }

  async function syncAll(store, { changedRule = null, syncAllGroups = false } = {}) {
    const settings = store.getSettings();
    const rules = store.getRules();
    const result = {
      middleware: null,
      cli: null,
      groups: {},
      syncedAt: new Date().toISOString(),
    };
    if (settings.syncMiddleware) {
      result.middleware = writeGuardState(rules);
    } else {
      result.middleware = { ok: true, skipped: true, reason: "disabled" };
    }

    const targets = [];
    if (settings.syncCli) {
      if (syncAllGroups) {
        for (const r of rules) {
          if (r.enabled && r.syncGroupId) targets.push(r);
        }
      } else if (changedRule?.syncGroupId) {
        targets.push(changedRule);
      }
    }

    for (const target of targets) {
      const res = await syncGroupCli(target);
      result.groups[target.id] = res;
      if (changedRule && target.id === changedRule.id) {
        result.cli = res;
      }
    }
    if (!result.cli && targets.length > 0) {
      result.cli = result.groups[targets[0].id] || null;
    }

    await store.mutate((s) => {
      s.lastSync = result;
      for (const [ruleId, gRes] of Object.entries(result.groups)) {
        const r = s.rules.find((x) => x.id === ruleId);
        if (r) r.lastGroupSync = gRes;
      }
    });
    return result;
  }

  function setBypass(model, rules, ttlMs = 150000) {
    if (!model) return;
    const current = bypasses.get(model);
    const now = Date.now();
    const refs = current && current.expiresAt > now ? current.refs : 0;
    const expiresAt = Math.max(current?.expiresAt || 0, now + Math.max(5000, ttlMs));
    bypasses.set(model, { refs: refs + 1, expiresAt });
    writeGuardState(rules);
  }

  function clearBypass(model, rules) {
    if (!model) return;
    const current = bypasses.get(model);
    if (current && --current.refs > 0) return;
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
