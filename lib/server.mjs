// 本地 HTTP + SSE 服务：托管 ui/ 和 /api/*。
// 安全边界：
//   - 仅监听 127.0.0.1；校验 Host 防 DNS 重绑定。
//   - /api/*（除 /api/ping）需携带随机启动口令 x-fpguard-key（或 EventSource 使用的 ?key= 参数）。
//   - Origin 仅允许：无、null（Magpie 沙盒 iframe）、自身回环来源。
//   - 任何 API 密钥绝不进入响应、SSE 事件或日志。

import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { createDetectorService } from "./detector.mjs";
import { createHunter } from "./hunter.mjs";
import { discoverMagpie, GROUP_PREFIX } from "./providers.mjs";
import { createScheduler } from "./scheduler.mjs";
import { defaultConfigDir, defaultDataDir, newId, openStore } from "./store.mjs";
import { buildGuardState, createSyncService } from "./sync.mjs";

export const DEFAULT_PORT = 3498;
export const KEY_HEADER = "x-fpguard-key";
const MAX_BODY = 1024 * 1024;

const here = fileURLToPath(new URL(".", import.meta.url));
const UI_ROOT = resolve(here, "..", "ui");
const VERSION = (() => {
  try {
    return String(JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")).version || "0.1.0");
  } catch {
    return "0.1.0";
  }
})();

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, x-fpguard-key",
  "Access-Control-Max-Age": "600",
};

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...CORS_HEADERS,
    ...extraHeaders,
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        rejectBody(Object.assign(new Error("请求体过大"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolveBody({});
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text.trim()) return resolveBody({});
      try {
        resolveBody(JSON.parse(text));
      } catch {
        rejectBody(Object.assign(new Error("JSON 格式无效"), { status: 400 }));
      }
    });
    req.on("error", rejectBody);
  });
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  if (ba.length !== bb.length || ba.length === 0) return false;
  return timingSafeEqual(ba, bb);
}

function isAllowedHost(hostHeader, port) {
  const h = String(hostHeader || "").trim().toLowerCase();
  return (
    h === `127.0.0.1:${port}` ||
    h === `localhost:${port}` ||
    h === `[::1]:${port}` ||
    h === "127.0.0.1" ||
    h === "localhost" ||
    h === "[::1]"
  );
}

function isLoopbackOrigin(originHeader) {
  if (!originHeader || originHeader === "null") return true;
  const o = String(originHeader).trim().toLowerCase();
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/.test(o);
}

function extractManualSecrets(rawRule) {
  const secrets = [];
  if (!Array.isArray(rawRule?.candidates)) return { cleanRule: rawRule, secrets };
  const candidates = rawRule.candidates.map((c) => {
    if (!c || typeof c !== "object") return c;
    const id = typeof c.id === "string" && c.id.trim() ? c.id.trim() : newId("cand");
    const copy = { ...c, id };
    if (typeof copy.apiKey === "string") {
      if (copy.apiKey.trim()) {
        secrets.push({ candidateId: id, apiKey: copy.apiKey.trim() });
      }
      delete copy.apiKey;
    }
    return copy;
  });
  return { cleanRule: { ...rawRule, candidates }, secrets };
}

function loadOrCreateToken(dataDir) {
  const file = join(dataDir, "service.key");
  try {
    if (existsSync(file)) {
      const existing = readFileSync(file, "utf8").trim();
      if (/^[0-9a-f]{32,128}$/i.test(existing)) return existing;
    }
  } catch {
    // ignore read error
  }
  const created = randomBytes(24).toString("hex");
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(file, created + "\n", { encoding: "utf8", mode: 0o600 });
  } catch {
    // ignore write error
  }
  return created;
}

export async function startService(options = {}) {
  const configDir = options.configDir || defaultConfigDir();
  const dataDir = options.dataDir || defaultDataDir(configDir);
  const log = typeof options.log === "function" ? options.log : () => {};
  const token = options.token || loadOrCreateToken(dataDir);
  const fetchImpl = options.fetchImpl || fetch;

  const store = openStore(dataDir);
  const detector = options.detector || createDetectorService({
    dataDir,
    getDataSource: () => store.getSettings().dataSource,
    fetchImpl,
  });
  const sync = options.sync || createSyncService({
    configDir,
    middlewarePath: options.middlewarePath,
    execImpl: options.execImpl,
    log,
  });

  // SSE 订阅者
  const clients = new Set();
  function emit(event, payload) {
    const line = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of clients) {
      try {
        res.write(line);
      } catch {
        clients.delete(res);
      }
    }
  }

  let scheduler = null;

  const hunter = createHunter({
    store,
    detector,
    sync,
    configDir,
    emit: (event, payload) => {
      if (event === "hunt:complete" && payload?.ruleId) {
        scheduler?.reschedule(payload.ruleId);
      }
      emit(event, payload);
    },
    bypassWaitMs: options.bypassWaitMs,
    log,
  });

  scheduler = createScheduler({
    store,
    hunter,
    log,
    onTick: (info) => emit("scheduler:tick", info),
  });

  // 启动时确保 guard.middleware.js 与当前规则一致
  if (store.getSettings().syncMiddleware) {
    sync.writeGuardState(store.getRules());
  }

  const requestedPort = options.port !== undefined ? Number(options.port) : store.getSettings().port || DEFAULT_PORT;

  const server = createServer(async (req, res) => {
    const actualPort = server.address()?.port || requestedPort;
    const host = req.headers.host;
    if (!isAllowedHost(host, actualPort)) {
      return sendJson(res, 403, { error: "非法 Host 请求头" });
    }

    let urlObj;
    try {
      urlObj = new URL(req.url || "/", `http://127.0.0.1:${actualPort}`);
    } catch {
      return sendJson(res, 400, { error: "无效请求路径" });
    }
    const pathname = urlObj.pathname;
    const method = (req.method || "GET").toUpperCase();

    // CORS 预检（Magpie 沙盒 iframe 为 opaque origin "null"，需要显式响应 OPTIONS）
    if (method === "OPTIONS") {
      res.writeHead(204, { ...CORS_HEADERS, "Cache-Control": "no-store" });
      return res.end();
    }

    const origin = req.headers.origin;
    const providedKey = req.headers[KEY_HEADER] || urlObj.searchParams.get("key") || "";
    const hasValidKey = safeEqual(providedKey, token);

    if (!isLoopbackOrigin(origin) && !hasValidKey) {
      return sendJson(res, 403, { error: "非法 Origin 来源" });
    }

    // API 路由
    if (pathname.startsWith("/api/")) {
      if (pathname === "/api/ping" && method === "GET") {
        return sendJson(res, 200, { ok: true, service: "magpie-fingerprint-guard", version: VERSION });
      }

      if (!hasValidKey) {
        return sendJson(res, 401, { error: "缺少或无效的访问口令" });
      }

      try {
        if (pathname === "/api/events" && method === "GET") {
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            "X-Content-Type-Options": "nosniff",
            ...CORS_HEADERS,
          });
          res.write(`event: hello\ndata: ${JSON.stringify({ ok: true, version: VERSION })}\n\n`);
          clients.add(res);
          const ping = setInterval(() => {
            try {
              res.write(": ping\n\n");
            } catch {
              clearInterval(ping);
              clients.delete(res);
            }
          }, 15000);
          if (typeof ping.unref === "function") ping.unref();
          req.on("close", () => {
            clearInterval(ping);
            clients.delete(res);
          });
          return;
        }

        if (pathname === "/api/state" && method === "GET") {
          return sendJson(res, 200, {
            ...store.publicState(),
            version: VERSION,
            runningRules: hunter.runningIds(),
            scheduler: scheduler.status(),
            middlewareState: buildGuardState(store.getRules(), sync.activeBypasses()),
          });
        }

        if (pathname === "/api/providers" && method === "GET") {
          const data = await discoverMagpie({ configDir, fetchImpl });
          return sendJson(res, 200, data);
        }

        if (pathname === "/api/catalog" && method === "GET") {
          const refresh = urlObj.searchParams.get("refresh") === "1";
          const catalog = await detector.getCatalog(refresh);
          return sendJson(res, 200, catalog);
        }

        if (pathname === "/api/history" && method === "GET") {
          const limit = Number(urlObj.searchParams.get("limit") || 50);
          const ruleId = urlObj.searchParams.get("ruleId") || "";
          return sendJson(res, 200, { items: store.getHistory(limit, ruleId) });
        }

        if (pathname === "/api/middleware-state" && method === "GET") {
          return sendJson(res, 200, buildGuardState(store.getRules(), sync.activeBypasses()));
        }

        if ((pathname === "/api/settings" && method === "PUT") || (pathname === "/api/settings/update" && method === "POST")) {
          const body = await readBody(req);
          const settings = await store.updateSettings(body);
          scheduler.reschedule();
          const syncResult = await sync.syncAll(store);
          emit("state:changed", { reason: "settings" });
          return sendJson(res, 200, { settings, scheduler: scheduler.status(), sync: syncResult });
        }

        if (pathname === "/api/sync" && method === "POST") {
          const syncResult = await sync.syncAll(store, { syncAllGroups: true });
          emit("state:changed", { reason: "manual_sync" });
          return sendJson(res, 200, { ok: true, sync: syncResult });
        }

        if (pathname === "/api/rules" && method === "POST") {
          const body = await readBody(req);
          const huntNow = Boolean(body.huntNow);
          const { cleanRule, secrets } = extractManualSecrets(body);
          const saved = await store.upsertRule(cleanRule);
          for (const sec of secrets) {
            await store.setSecret(sec.candidateId, sec.apiKey);
          }
          const syncResult = await sync.syncAll(store, { changedRule: saved });
          scheduler.reschedule(saved.id);
          emit("state:changed", { reason: "rule_created", ruleId: saved.id });
          if (huntNow && saved.candidates.length > 0 && !hunter.isRunning(saved.id)) {
            void hunter
              .huntRule(saved.id, {
                reason: "manual",
                ignoreCooldown: true,
                ignoreDailyCap: true,
              })
              .catch((err) => log("error", `创建后自动检测异常：${String(err?.message || err)}`));
          }
          return sendJson(res, 201, { rule: store.getRule(saved.id) || saved, sync: syncResult, huntStarted: huntNow });
        }

        if (pathname === "/api/rules/import-group" && method === "POST") {
          const body = await readBody(req);
          const groupId = String(body.groupId || "").trim();
          const data = await discoverMagpie({ configDir, fetchImpl });
          const group = data.groups.find((g) => g.id === groupId);
          if (!group) return sendJson(res, 404, { error: `未找到路由分组：${groupId}` });
          const expectedModel = String(body.expectedModel || group.members[0]?.model || group.name).trim();
          const candidates = group.members.map((m, idx) => ({
            id: newId("cand"),
            label: `${m.providerName || m.providerId}${m.keyHint ? ` (${m.keyHint})` : ""} · ${m.model}`,
            source: "magpie",
            providerId: m.providerId,
            model: m.model,
            keyId: m.keyId || "",
            api: "auto",
            enabled: !m.off,
          }));
          const rule = await store.upsertRule({
            name: String(body.name || `${group.name} 指纹优选`).trim(),
            expectedModel,
            expectedAliases: body.expectedAliases || [expectedModel],
            matchMode: body.matchMode || "alias",
            selectionMode: body.selectionMode,
            effort: body.effort,
            applyEffortToRequests: body.applyEffortToRequests,
            threshold: body.threshold ?? store.getSettings().defaultThreshold,
            triggers: [GROUP_PREFIX + group.id],
            syncGroupId: group.id,
            groupSyncMode: "single_lock",
            autoCreateGroup: true,
            checkIntervalMinutes: body.checkIntervalMinutes ?? null,
            rewriteEnabled: true,
            restoreModelName: true,
            fallbackMode: body.fallbackMode || "keep_original",
            candidates,
          });
          const syncResult = await sync.syncAll(store, { changedRule: rule });
          scheduler.reschedule(rule.id);
          emit("state:changed", { reason: "rule_imported", ruleId: rule.id });
          if (body.huntNow && rule.candidates.length > 0 && !hunter.isRunning(rule.id)) {
            void hunter
              .huntRule(rule.id, { reason: "manual", ignoreCooldown: true, ignoreDailyCap: true })
              .catch((err) => log("error", `导入后自动检测异常：${String(err?.message || err)}`));
          }
          return sendJson(res, 201, { rule: store.getRule(rule.id) || rule, sync: syncResult });
        }

        const ruleUpdateMatch = /^\/api\/rules\/([^/]+)\/update$/.exec(pathname);
        const ruleDeleteMatch = /^\/api\/rules\/([^/]+)\/delete$/.exec(pathname);
        const ruleMatch = /^\/api\/rules\/([^/]+)$/.exec(pathname);
        if (ruleMatch || (ruleUpdateMatch && method === "POST") || (ruleDeleteMatch && method === "POST")) {
          const ruleId = decodeURIComponent((ruleUpdateMatch || ruleDeleteMatch || ruleMatch)[1]);
          if (method === "PUT" || (ruleUpdateMatch && method === "POST")) {
            const existing = store.getRule(ruleId);
            if (!existing) return sendJson(res, 404, { error: "未找到该规则" });
            const body = await readBody(req);
            const { cleanRule, secrets } = extractManualSecrets({ ...body, id: ruleId });
            const saved = await store.upsertRule(cleanRule);
            for (const sec of secrets) {
              await store.setSecret(sec.candidateId, sec.apiKey);
            }
            const syncResult = await sync.syncAll(store, { changedRule: saved });
            scheduler.reschedule(saved.id);
            emit("state:changed", { reason: "rule_updated", ruleId: saved.id });
            return sendJson(res, 200, { rule: store.getRule(saved.id) || saved, sync: syncResult });
          }
          if (method === "DELETE" || (ruleDeleteMatch && method === "POST")) {
            hunter.cancel(ruleId);
            const deleted = await store.deleteRule(ruleId);
            if (!deleted) return sendJson(res, 404, { error: "未找到该规则" });
            const syncResult = await sync.syncAll(store);
            scheduler.reschedule();
            emit("state:changed", { reason: "rule_deleted", ruleId });
            return sendJson(res, 200, { ok: true, sync: syncResult });
          }
        }

        const syncGroupMatch = /^\/api\/rules\/([^/]+)\/sync-group$/.exec(pathname);
        if (syncGroupMatch && method === "POST") {
          const ruleId = decodeURIComponent(syncGroupMatch[1]);
          const rule = store.getRule(ruleId);
          if (!rule) return sendJson(res, 404, { error: "未找到该规则" });
          const syncResult = await sync.syncAll(store, { changedRule: rule });
          emit("state:changed", { reason: "group_synced", ruleId });
          return sendJson(res, 200, { ok: Boolean(syncResult.cli?.ok), rule: store.getRule(ruleId), sync: syncResult });
        }

        const huntMatch = /^\/api\/rules\/([^/]+)\/hunt$/.exec(pathname);
        if (huntMatch && method === "POST") {
          const ruleId = decodeURIComponent(huntMatch[1]);
          const rule = store.getRule(ruleId);
          if (!rule) return sendJson(res, 404, { error: "未找到该规则" });
          const body = await readBody(req);
          if (hunter.isRunning(ruleId)) {
            return sendJson(res, 409, { error: "该规则正在检测中", busy: true });
          }
          if (body.wait === true) {
            const result = await hunter.huntRule(ruleId, {
              reason: body.reason || "api",
              forceFullScan: Boolean(body.forceFullScan),
              ignoreCooldown: body.ignoreCooldown !== false,
              ignoreDailyCap: true,
            });
            return sendJson(res, 200, result);
          }
          // 异步启动并通过 SSE 推送进度，避免长检测请求超时
          void hunter
            .huntRule(ruleId, {
              reason: "manual",
              forceFullScan: Boolean(body.forceFullScan),
              ignoreCooldown: true,
              ignoreDailyCap: true,
            })
            .catch((err) => log("error", `手动检测异常：${String(err?.message || err)}`));
          return sendJson(res, 202, { started: true, ruleId });
        }

        const cancelMatch = /^\/api\/rules\/([^/]+)\/cancel$/.exec(pathname);
        if (cancelMatch && method === "POST") {
          const ruleId = decodeURIComponent(cancelMatch[1]);
          const cancelled = hunter.cancel(ruleId);
          return sendJson(res, 200, { ok: true, cancelled });
        }

        const lockMatch = /^\/api\/rules\/([^/]+)\/lock$/.exec(pathname);
        if (lockMatch && method === "POST") {
          const ruleId = decodeURIComponent(lockMatch[1]);
          const rule = store.getRule(ruleId);
          if (!rule) return sendJson(res, 404, { error: "未找到该规则" });
          const body = await readBody(req);
          const candidateId = body.candidateId ? String(body.candidateId) : null;
          const updated = await store.mutate((s) => {
            const r = s.rules.find((x) => x.id === ruleId);
            if (!r) return null;
            if (!candidateId) {
              r.activeCandidateId = null;
              r.activeRoute = null;
              r.activeProbability = null;
              r.activeScore = null;
              r.status = "idle";
              r.activeReason = "已手动解除锁定";
              r.lastSummary = r.activeReason;
              r.activeUpdatedAt = new Date().toISOString();
              return r;
            }
            const cand = r.candidates.find((c) => c.id === candidateId);
            if (!cand) throw Object.assign(new Error("未找到指定候选"), { status: 404 });
            const st = r.candidateStates[candidateId];
            r.activeCandidateId = cand.id;
            r.activeRoute = cand.providerId ? `${cand.providerId}/${cand.model}` : cand.model;
            r.activeProbability = typeof st?.probability === "number" ? st.probability : null;
            r.activeScore = typeof st?.score === "number" ? st.score : null;
            r.status = "locked";
            r.activeReason = `已手动锁定「${cand.label}」`;
            r.lastSummary = r.activeReason;
            r.activeUpdatedAt = new Date().toISOString();
            return r;
          });
          const syncResult = await sync.syncAll(store, { changedRule: updated });
          emit("state:changed", { reason: "rule_locked", ruleId });
          return sendJson(res, 200, { rule: updated, sync: syncResult });
        }

        const reorderMatch = /^\/api\/rules\/([^/]+)\/candidates\/reorder$/.exec(pathname);
        if (reorderMatch && method === "POST") {
          const ruleId = decodeURIComponent(reorderMatch[1]);
          const body = await readBody(req);
          const order = Array.isArray(body.order) ? body.order.map(String) : [];
          const updated = await store.mutate((s) => {
            const r = s.rules.find((x) => x.id === ruleId);
            if (!r) throw Object.assign(new Error("未找到该规则"), { status: 404 });
            const byId = new Map(r.candidates.map((c) => [c.id, c]));
            const next = [];
            for (const id of order) {
              if (byId.has(id)) {
                next.push(byId.get(id));
                byId.delete(id);
              }
            }
            for (const rest of byId.values()) next.push(rest);
            r.candidates = next;
            return r;
          });
          emit("state:changed", { reason: "candidates_reordered", ruleId });
          return sendJson(res, 200, { rule: updated });
        }

        return sendJson(res, 404, { error: "未知 API 路径" });
      } catch (err) {
        const status = Number(err?.status) || 500;
        return sendJson(res, status, { error: String(err?.message || err) });
      }
    }

    // 静态页面托管
    if (method !== "GET" && method !== "HEAD") {
      return sendJson(res, 405, { error: "不支持的请求方法" });
    }

    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const abs = resolve(UI_ROOT, rel);
    if (abs !== UI_ROOT && !abs.startsWith(UI_ROOT + sep)) {
      return sendJson(res, 403, { error: "禁止访问" });
    }

    try {
      const info = await stat(abs);
      if (!info.isFile()) return sendJson(res, 404, { error: "文件不存在" });
      const ext = extname(abs).toLowerCase();
      const mime = MIME[ext] || "application/octet-stream";

      if (ext === ".html") {
        let html = await readFile(abs, "utf8");
        html = html.replace("__FPGUARD_KEY__", token).replaceAll("__FPGUARD_VERSION__", encodeURIComponent(VERSION));
        res.writeHead(200, {
          "Content-Type": mime,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          ...CORS_HEADERS,
          "Content-Security-Policy":
            "default-src 'self' data: blob:; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src *;",
        });
        return res.end(method === "HEAD" ? "" : html);
      }

      const buf = await readFile(abs);
      res.writeHead(200, {
        "Content-Type": mime,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(method === "HEAD" ? undefined : buf);
    } catch {
      return sendJson(res, 404, { error: "文件不存在" });
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(requestedPort, "127.0.0.1", () => {
      server.removeListener("error", rejectListen);
      resolveListen();
    });
  });

  if (options.startScheduler !== false) {
    scheduler.start();
  }

  const port = server.address().port;
  const url = `http://127.0.0.1:${port}`;

  return {
    port,
    url,
    token,
    store,
    hunter,
    sync,
    scheduler,
    detector,
    async close() {
      scheduler.stop();
      for (const res of clients) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
      clients.clear();
      await new Promise((resolveClose) => server.close(() => resolveClose()));
    },
  };
}
