(() => {
  let token = document.querySelector('meta[name="fpguard-key"]')?.content || "";
  const params = new URLSearchParams(location.search);
  const initialTheme = params.get("theme");
  const focusProvider = params.get("provider") || "";

  if (initialTheme === "dark" || initialTheme === "light") {
    document.documentElement.dataset.theme = initialTheme;
  } else if (window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
    document.documentElement.dataset.theme = "dark";
  }

  let appState = null;
  let magpieInfo = {
    providers: [],
    models: [],
    suggestedPools: [],
    groups: [],
    gatewayOnline: false,
    gatewayAddr: "127.0.0.1:3425",
  };
  let catalogModels = [];
  let draftCandidates = [];
  const liveProbe = new Map(); // ruleId -> Map(candidateId, 该候选本轮的实时状态)
  const candidateRows = new Map(); // ruleId -> Map(candidateId, DOM 行)
  let eventSource = null;
  let groupIdDirty = false;

  const PRESET_INTERVALS = new Set([0, 15, 30, 60, 180, 360, 720, 1440]);

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => [...document.querySelectorAll(sel)];

  function esc(val) {
    return String(val ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function pct(val) {
    if (typeof val !== "number" || !Number.isFinite(val)) return "—";
    return `${(val * 100).toFixed(1)}%`;
  }

  const efforts = { "": "跟随模型默认", none: "关闭", minimal: "极低", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最高" };

  function selectionLabel(mode) {
    return mode === "fastest_ttft" ? "并发 · 首字优先" : "首个达标即停";
  }

  function fmtTtft(value) {
    return Number.isFinite(value) ? `${value} ms` : "—";
  }

  function fmtTime(iso) {
    if (!iso) return "—";
    try {
      return new Date(iso).toLocaleString("zh-CN", { hour12: false });
    } catch {
      return iso;
    }
  }

  function fmtShortTime(iso) {
    if (!iso) return "";
    try {
      return new Date(iso).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" });
    } catch {
      return "";
    }
  }

  function fmtInterval(minutes) {
    if (!minutes || minutes <= 0) return "仅手动";
    if (minutes % 1440 === 0) return `每 ${minutes / 1440} 天`;
    if (minutes % 60 === 0) return `每 ${minutes / 60} 小时`;
    return `每 ${minutes} 分钟`;
  }

  function slugifyGroupId(val) {
    const raw = String(val ?? "")
      .trim()
      .replace(/^group\//i, "")
      .toLowerCase();
    const slug = raw
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-+|-+$/g, "");
    return slug || "fp-model";
  }

  function candUid(c) {
    if (!c) return "";
    return `${c.providerId || ""}/${c.model || ""}#${c.keyId || "default"}`;
  }

  // 相对路径解析：同时兼容直连 127.0.0.1:3498 与 Magpie _magpie/service/<token>/ 反向代理，
  // 且所有浏览器请求均为 CORS-simple（GET 无自定义头 / POST text/plain + ?key=），避免 opaque-origin 预检失败。
  function apiUrl(path) {
    const clean = String(path || "").replace(/^\/+/, "");
    const base = new URL(window.location.href);
    if (!base.pathname.endsWith("/") && !/\.[^/]+$/.test(base.pathname)) {
      base.pathname += "/";
    }
    const u = new URL(clean, base);
    if (token) u.searchParams.set("key", token);
    return u.href;
  }

  let toastTimer = null;
  function toast(msg, kind = "info") {
    const el = $("#toast-bar");
    el.textContent = msg;
    el.className = `toast ${kind === "error" ? "is-error" : kind === "ok" ? "is-ok" : ""}`;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.hidden = true;
    }, 4500);
  }

  async function copyText(text, label = "已复制") {
    try {
      await navigator.clipboard.writeText(text);
      toast(`${label}：${text}`, "ok");
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      toast(`${label}：${text}`, "ok");
    }
  }

  async function refreshTokenOnce() {
    try {
      const base = new URL(window.location.href);
      if (!base.pathname.endsWith("/") && !/\.[^/]+$/.test(base.pathname)) {
        base.pathname += "/";
      }
      base.searchParams.set("_rt", String(Date.now()));
      const res = await fetch(base.href, { method: "GET", cache: "no-store" });
      if (!res.ok) return false;
      const html = await res.text();
      const m = /<meta\s+name=["']fpguard-key["']\s+content=["']([^"']+)["']/i.exec(html);
      if (m && m[1] && m[1] !== "__FPGUARD_KEY__" && m[1] !== token) {
        token = m[1];
        const meta = document.querySelector('meta[name="fpguard-key"]');
        if (meta) meta.content = token;
        connectEvents();
        return true;
      }
    } catch {
      // ignore
    }
    return false;
  }

  async function apiGet(path, retried = false) {
    const url = apiUrl(path);
    let res;
    try {
      res = await fetch(url, { method: "GET", cache: "no-store" });
    } catch (err) {
      throw new Error(`无法连接本地服务（${err?.message || "网络异常"}），请确认插件后台服务正在运行`);
    }
    if (res.status === 401 && !retried) {
      if (await refreshTokenOnce()) return apiGet(path, true);
    }
    let data = {};
    try {
      data = await res.json();
    } catch {
      // ignore empty body
    }
    if (!res.ok) {
      throw new Error(data.error || `请求失败 (HTTP ${res.status})`);
    }
    return data;
  }

  async function apiPost(path, payload = {}, retried = false) {
    const url = apiUrl(path);
    let res;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=UTF-8" },
        body: JSON.stringify(payload),
        cache: "no-store",
      });
    } catch (err) {
      throw new Error(`无法连接本地服务（${err?.message || "网络异常"}），请确认插件后台服务正在运行`);
    }
    if (res.status === 401 && !retried) {
      if (await refreshTokenOnce()) return apiPost(path, payload, true);
    }
    let data = {};
    try {
      data = await res.json();
    } catch {
      // ignore empty body
    }
    if (!res.ok) {
      throw new Error(data.error || `请求失败 (HTTP ${res.status})`);
    }
    return data;
  }

  function statusMeta(status) {
    const map = {
      locked: { text: "已单锁定", dot: "dot-ok", tag: "tag-ok" },
      hunting: { text: "检测中", dot: "dot-info", tag: "tag-info" },
      fallback: { text: "降级单锁", dot: "dot-warn", tag: "tag-warn" },
      no_match: { text: "未达标", dot: "dot-bad", tag: "tag-bad" },
      error: { text: "异常", dot: "dot-bad", tag: "tag-bad" },
      idle: { text: "待检测", dot: "dot-muted", tag: "tag-muted" },
    };
    return map[status] || map.idle;
  }

  function candidateBadge(st) {
    if (st?.sampleText) return ["info", st.sampleText];
    if (!st) return ["muted", "未测"];
    switch (st.status) {
      case "speed_only": return ["muted", "仅测速"];
      case "matched": return ["ok", `命中 ${pct(st.probability)}`];
      case "mismatch": return ["warn", st.probability != null ? `未达标 ${pct(st.probability)}` : "未命中"];
      case "skipped_cooldown": return ["muted", "冷却跳过"];
      case "error": return ["bad", "失败"];
      default: return ["muted", st.status || "未测"];
    }
  }

  // 每个候选始终使用同一组 DOM 节点，不在采样流中替换列表或按钮。
  function paintCandidate(row, st, sampleCount) {
    const [tone, label] = candidateBadge(st);
    const badge = row.querySelector(".cand-status");
    const cls = `cand-status tag tag-${tone}`;
    if (badge.className !== cls) badge.className = cls;
    const put = (el, value) => {
      if (el.textContent !== value) el.textContent = value;
    };
    put(badge, label);
    put(row.querySelector(".cand-ttft"), `首字 ${fmtTtft(st?.ttftMs)}`);
    const latency = st?.latencyMs ? `${(st.latencyMs / 1000).toFixed(1)}s` : "—";
    const samples = st && !st.sampleText && st.status !== "speed_only"
      ? `${st.usedOutputs ?? 0}/${st.sampleCount ?? sampleCount}` : "—";
    put(row.querySelector(".cand-stats"), `${latency} · ${samples}`);
    const info = row.querySelector(".cand-result");
    const reason = st?.reason || "";
    if (info.title !== reason) info.title = reason;
    if (badge.title !== reason) badge.title = reason;
    put(info, st?.topModel
      ? `${st.topModelName || st.topModel}${st.topProbability != null ? ` (${pct(st.topProbability)})` : ""}`
      : st?.error || "—");
  }

  function fallbackLabel(mode) {
    if (mode === "best_candidate") return "降级最高分";
    if (mode === "reject") return "严格 503";
    return "保留原分组";
  }

  function scheduleTextForRule(rule) {
    const sched = appState?.scheduler;
    const settings = appState?.settings;
    if (!rule.autoHuntOnScheduled || rule.checkIntervalMinutes === 0) {
      return "仅手动检测";
    }
    const mins =
      typeof rule.checkIntervalMinutes === "number" && rule.checkIntervalMinutes > 0
        ? rule.checkIntervalMinutes
        : settings?.intervalMinutes || 30;
    const base = `${fmtInterval(mins)}质检`;
    if (!settings?.schedulerEnabled) return `${base}（已暂停）`;
    const nextIso = sched?.nextByRule?.[rule.id];
    const nextStr = nextIso ? fmtShortTime(nextIso) : "";
    return nextStr ? `${base} · 下次 ${nextStr}` : base;
  }

  function renderHeader() {
    const gw = $("#gw-status");
    if (magpieInfo.gatewayOnline) {
      gw.innerHTML = `<i class="dot dot-ok"></i><span>网关在线 · ${esc(magpieInfo.gatewayAddr)}</span>`;
    } else {
      gw.innerHTML = `<i class="dot dot-warn"></i><span>网关未连接 · ${esc(magpieInfo.gatewayAddr)}</span>`;
    }

    const rules = appState?.rules || [];
    const lockedCount = rules.filter((r) => r.status === "locked").length;
    const usage = appState?.usage || { probes: 0, dailyCap: 60 };
    $("#stat-pools").textContent = `${rules.length} 个优选池（${lockedCount} 已锁定）`;
    $("#stat-models").textContent = `${(magpieInfo.models || []).length} 个 Magpie 模型`;
    $("#stat-quota").textContent = `今日探测 ${usage.probes}/${usage.dailyCap}`;
  }

  function renderSuggestedPools() {
    const box = $("#suggested-pools");
    const existingExpected = new Set(
      (appState?.rules || []).map((r) => String(r.expectedModel || "").toLowerCase().replace(/[\s_./:-]+/g, "")),
    );
    const list = (magpieInfo.suggestedPools || []).filter((sp) => !existingExpected.has(sp.key));
    if (list.length === 0) {
      box.hidden = true;
      box.innerHTML = "";
      return;
    }
    box.hidden = false;
    box.innerHTML = `
      <span class="suggest-label">检测到同类多渠道模型，一键创建优选分组：</span>
      <div class="suggest-chips">
        ${list
          .slice(0, 6)
          .map(
            (sp) => `
            <div class="suggest-chip">
              <strong>${esc(sp.expectedModel)}</strong>
              <span class="muted num">${sp.count} 个</span>
              <button class="btn btn-primary btn-xs" type="button" data-suggest="${esc(sp.key)}">建池</button>
            </div>`,
          )
          .join("")}
      </div>
    `;
  }

  function renderRules() {
    const box = $("#rules-list");
    candidateRows.clear();
    const rules = appState?.rules || [];
    const runningSet = new Set(appState?.runningRules || []);

    if (rules.length === 0) {
      box.innerHTML = `
        <div class="empty">
          <h3>还没有创建模型优选池</h3>
          <p>从 Magpie 现有模型中勾选多个候选（例如 10 个 <code>gpt-6.3a</code>），设定对外分组名与定时质检周期：可选首个达标即停，或并发问候测速、并发验指纹后锁定首字最快的达标项。</p>
          <div class="btn-group">
            <button id="empty-import" class="btn btn-secondary" type="button">导入已有分组</button>
            <button id="empty-create" class="btn btn-primary" type="button">+ 选择模型新建优选</button>
          </div>
        </div>
      `;
      $("#empty-import")?.addEventListener("click", openImportModal);
      $("#empty-create")?.addEventListener("click", () => openRuleModal(null));
      return;
    }

    box.innerHTML = rules
      .map((rule) => {
        const isRunning = liveProbe.has(rule.id) || runningSet.has(rule.id) || rule.status === "hunting";
        const sm = statusMeta(isRunning ? "hunting" : rule.status);
        const activeCand = rule.activeCandidateId
          ? rule.candidates.find((c) => c.id === rule.activeCandidateId)
          : null;
        const barPct = typeof rule.activeProbability === "number" ? Math.min(100, Math.round(rule.activeProbability * 100)) : 0;
        const barLow = typeof rule.activeProbability === "number" && rule.activeProbability < rule.threshold;
        const activeTtft = rule.candidateStates?.[rule.activeCandidateId]?.ttftMs;

        const exposedModel = rule.syncGroupId ? `group/${rule.syncGroupId}` : "";
        const gs = rule.lastGroupSync;
        let syncHint = "";
        if (exposedModel) {
          if (gs?.ok) {
            syncHint = gs.action === "created" ? "✓ 已自动创建分组" : "✓ 分组已同步";
          } else if (gs && !gs.ok && !gs.skipped) {
            syncHint = "✕ 分组同步失败";
          } else {
            syncHint = "待同步分组";
          }
        }

        const lockCls =
          rule.status === "locked"
            ? "is-locked"
            : rule.status === "fallback"
              ? "is-fallback"
              : rule.status === "no_match"
                ? "is-no_match"
                : "";

        const lockLeft = activeCand
          ? `<i class="dot dot-ok"></i>
             <span>当前单锁定</span>
             <strong>${esc(activeCand.label)}</strong>
             <span class="muted mono">${esc(rule.activeRoute)}</span>
             ${Number.isFinite(activeTtft) ? `<strong class="num">首字 ${fmtTtft(activeTtft)}</strong>` : ""}
             ${
               typeof rule.activeProbability === "number"
                 ? `<strong class="num">${pct(rule.activeProbability)}</strong><span class="meter ${barLow ? "is-low" : ""}"><span style="width:${barPct}%"></span></span>`
                 : ""
             }`
          : `<i class="dot ${sm.dot}"></i><span>${esc(rule.lastSummary || "尚未锁定模型，点击「立即检测」开始逐个验证")}</span>`;

        const candRows = (rule.candidates || [])
          .map((c, idx) => {
            const isActive = rule.activeCandidateId === c.id;
            const route = c.providerId ? `${c.providerId}/${c.model}` : c.model;
            const numStr = String(idx + 1).padStart(2, "0");

            return `
              <div data-candidate-id="${esc(c.id)}" class="cand-row ${isActive ? "is-active" : ""} ${!c.enabled ? "is-disabled" : ""}">
                <div class="cand-num">${numStr}</div>
                <div>
                  <div class="cand-title">
                    <span>${esc(c.label)}</span>
                    ${isActive ? `<span class="tag tag-ok">使用中</span>` : ""}
                  </div>
                  <div class="cand-sub mono">${esc(route)}${c.keyId ? ` · ${esc(c.keyId)}` : ""}</div>
                </div>
                <div class="cand-readout">
                  <span class="cand-status tag"></span>
                  <div class="cand-ttft cand-sub num" title="并发模式：问候首字；省额度模式：指纹样本首字中位数"></div>
                </div>
                <div class="cand-stats cand-sub num cand-hide-sm" title="探测总耗时 · 有效采样数"></div>
                <div class="cand-result cand-sub cand-hide-sm"></div>
                <div class="cand-actions">
                  <button class="btn btn-ghost btn-xs" type="button" data-act="up" data-rule="${esc(rule.id)}" data-cand="${esc(c.id)}" ${idx === 0 ? "disabled" : ""} title="上移">↑</button>
                  <button class="btn btn-ghost btn-xs" type="button" data-act="down" data-rule="${esc(rule.id)}" data-cand="${esc(c.id)}" ${idx === rule.candidates.length - 1 ? "disabled" : ""} title="下移">↓</button>
                  <button class="btn btn-secondary btn-xs" type="button" data-act="lock" data-rule="${esc(rule.id)}" data-cand="${esc(c.id)}" ${isActive ? "disabled" : ""}>锁定</button>
                </div>
              </div>
            `;
          })
          .join("");

        return `
          <article class="pool-card" data-rule-id="${esc(rule.id)}">
            <div class="pool-head">
              <div>
                <div class="pool-title-row">
                  <h2>${esc(rule.name)}</h2>
                  <span class="tag ${sm.tag}"><i class="dot ${sm.dot}"></i>${sm.text}</span>
                  ${
                    exposedModel
                      ? `<button class="model-chip" type="button" data-copy="${esc(exposedModel)}" title="点击复制并在客户端中选用此模型">
                           <span>${esc(exposedModel)}</span>
                           <span class="copy-tag">复制</span>
                         </button>`
                      : ""
                  }
                  ${!rule.enabled ? `<span class="tag tag-muted">已停用</span>` : ""}
                </div>
                <div class="pool-meta">
                  <span>目标 <strong>${esc(rule.expectedModel || "—")}</strong> ≥ ${pct(rule.threshold)}</span>
                  <span class="sep">·</span>
                  <span>${selectionLabel(rule.selectionMode)}</span>
                  <span class="sep">·</span>
                  <span>思考 ${esc(rule.effort || "默认")}${rule.effort && rule.applyEffortToRequests ? "（含路由）" : ""}</span>
                  <span class="sep">·</span>
                  <span>${esc(scheduleTextForRule(rule))}</span>
                  <span class="sep">·</span>
                  <span>兜底 ${fallbackLabel(rule.fallbackMode)}</span>
                  <span class="sep">·</span>
                  <span>${rule.candidates.length} 个候选</span>
                  ${rule.lastHuntAt ? `<span class="sep">·</span><span>上次 ${fmtShortTime(rule.lastHuntAt)}</span>` : ""}
                </div>
              </div>

              <div class="btn-group">
                ${
                  isRunning
                    ? `<button class="btn btn-danger btn-xs" type="button" data-act="cancel" data-rule="${esc(rule.id)}">停止</button>`
                    : `<button class="btn btn-primary btn-xs" type="button" data-act="hunt" data-rule="${esc(rule.id)}">立即检测</button>
                       ${rule.selectionMode === "fastest_ttft" ? "" : `<button class="btn btn-secondary btn-xs" type="button" data-act="hunt-full" data-rule="${esc(rule.id)}" title="仅本轮并发问候，再并发验证指纹。会增加请求用量。">单次并发比速</button>`}`
                }
                ${
                  exposedModel
                    ? `<button class="btn btn-ghost btn-xs" type="button" data-act="sync-group" data-rule="${esc(rule.id)}" title="同步 Magpie 分组">同步分组</button>`
                    : ""
                }
                <button class="btn btn-secondary btn-xs" type="button" data-act="edit" data-rule="${esc(rule.id)}">编辑</button>
                ${
                  rule.activeCandidateId
                    ? `<button class="btn btn-ghost btn-xs" type="button" data-act="unlock" data-rule="${esc(rule.id)}">解锁</button>`
                    : ""
                }
                <button class="btn btn-ghost btn-xs" type="button" data-act="delete" data-rule="${esc(rule.id)}">删除</button>
              </div>
            </div>

            <div class="lock-bar ${lockCls}">
              <div class="lock-left">${lockLeft}</div>
              <div class="lock-right">
                ${syncHint ? `<span>${esc(syncHint)}</span>` : ""}
              </div>
            </div>

            ${
              gs && !gs.ok && !gs.skipped
                ? `<div class="sync-error-bar">
                     <span>分组同步未成功：${esc(gs.error || "未知错误")}</span>
                     <div class="btn-group">
                       <button class="btn btn-secondary btn-xs" type="button" data-copy="${esc(gs.error || "")}">复制报错</button>
                       ${
                         gs.fallbackCommand
                           ? `<button class="btn btn-secondary btn-xs" type="button" data-copy="${esc(gs.fallbackCommand)}">复制手动命令</button>`
                           : ""
                       }
                     </div>
                   </div>`
                : ""
            }

            <div class="cand-list">${candRows || '<div class="pane-empty">暂无候选模型，点击「编辑」从 Magpie 列表勾选</div>'}</div>
          </article>
        `;
      })
      .join("");
    const cards = box.querySelectorAll(".pool-card");
    rules.forEach((rule, index) => {
      const rows = new Map();
      const entries = liveProbe.get(rule.id);
      for (const row of cards[index].querySelectorAll(".cand-row")) {
        const id = row.dataset.candidateId;
        rows.set(id, row);
        paintCandidate(row, entries?.get(id) || rule.candidateStates?.[id], rule.sampleCount);
      }
      candidateRows.set(rule.id, rows);
    });
  }

  function renderHistory(items = []) {
    const box = $("#history-list");
    if (!items.length) {
      box.innerHTML = `<div class="empty"><h3>暂无检测记录</h3><p>点击任意优选池的「立即检测」即可查看完整指纹比对与单锁定切换记录。</p></div>`;
      return;
    }
    box.innerHTML = items
      .map((item) => {
        const sm = statusMeta(item.status);
        const rows = (item.results || [])
          .map(
            (r, i) => `
            <div class="cand-sub">
              #${i + 1} <strong>${esc(r.label)}</strong> (<span class="mono">${esc(r.route)}</span>) ·
              ${esc(candidateBadge(r)[1])} · 首字 ${fmtTtft(r.ttftMs)} · ${esc(r.reason || r.error || "")}
            </div>`,
          )
          .join("");
        return `
          <div class="hist-item">
            <div class="hist-top">
              <div class="pool-title-row">
                <strong>${esc(item.ruleName)}</strong>
                <span class="tag ${sm.tag}">${sm.text}</span>
                <span class="tag tag-muted">${item.greetingsUsed ? `问候 ${item.greetingsUsed} · ` : ""}指纹 ${item.probesUsed}/${item.totalCandidates}</span>
                <span class="tag tag-muted">${esc(item.reason)}</span>
                <span class="tag tag-muted">${selectionLabel(item.selectionMode)} · 思考 ${esc(item.effort || "默认")}</span>
              </div>
              <span class="muted num">${fmtTime(item.finishedAt)} · ${((item.durationMs || 0) / 1000).toFixed(1)}s</span>
            </div>
            <div>${esc(item.summary)}</div>
            ${
              item.switched
                ? `<div class="cand-sub mono">${esc(item.switchedFrom || "无")} → ${esc(item.switchedTo || "无")}</div>`
                : ""
            }
            <details class="hist-details">
              <summary>展开本轮 ${item.results?.length || 0} 个候选明细</summary>
              <div style="margin-top:6px;display:grid;gap:4px;">${rows}</div>
            </details>
          </div>
        `;
      })
      .join("");
  }

  function renderSettings() {
    const s = appState?.settings;
    if (!s) return;
    $("#set-threshold").value = Math.round((s.defaultThreshold ?? 0.8) * 100);
    $("#set-sample-count").value = s.sampleCount ?? 3;
    $("#set-timeout").value = s.timeoutSec ?? 120;
    $("#set-interval").value = s.intervalMinutes ?? 30;
    $("#set-jitter").value = s.jitterMinutes ?? 3;
    $("#set-daily-cap").value = s.dailyCap ?? 60;
    $("#set-scheduler").checked = Boolean(s.schedulerEnabled);
    $("#set-sync-mw").checked = Boolean(s.syncMiddleware);
    $("#set-sync-cli").checked = Boolean(s.syncCli);
    $("#set-strict").checked = Boolean(s.strictSamples);
    $("#set-active-hours").checked = Boolean(s.activeHours?.enabled);
    $("#set-ah-start").value = s.activeHours?.start || "00:00";
    $("#set-ah-end").value = s.activeHours?.end || "23:59";
    $("#set-data-source").value = (s.dataSource || []).join("\n");
    $("#mw-preview").textContent = JSON.stringify(appState.middlewareState || {}, null, 2);
  }

  function renderCatalog() {
    const list = $("#catalog-list");
    list.innerHTML = (catalogModels || [])
      .map((m) => {
        const id = typeof m === "string" ? m : m.model || m.id || "";
        const label = typeof m === "string" ? m : m.display_name || m.name || id;
        return `<option value="${esc(id)}">${esc(label)}</option>`;
      })
      .join("");
  }

  function renderExistingGroupsDatalist() {
    const dl = $("#existing-groups-list");
    dl.innerHTML = (magpieInfo.groups || [])
      .map((g) => `<option value="${esc(g.id)}">${esc(g.name)} (${g.members.length})</option>`)
      .join("");
  }

  function renderProviderFilterOptions() {
    const sel = $("#mp-provider");
    const cur = sel.value;
    const providers = magpieInfo.providers || [];
    sel.innerHTML =
      `<option value="">全部来源 (${(magpieInfo.models || []).length})</option>` +
      providers
        .map((p) => `<option value="${esc(p.id)}" ${p.id === cur ? "selected" : ""}>${esc(p.name)}</option>`)
        .join("");
  }

  function getFilteredMagpieModels() {
    const kw = $("#mp-search").value.trim().toLowerCase();
    const prov = $("#mp-provider").value;
    return (magpieInfo.models || []).filter((m) => {
      if (prov && m.providerId !== prov) return false;
      if (!kw) return true;
      const hay = `${m.model} ${m.modelName} ${m.providerId} ${m.providerName} ${m.keyName} ${m.route}`.toLowerCase();
      return hay.includes(kw);
    });
  }

  function updateGroupPreview() {
    const raw = $("#rf-sync-group").value.trim().replace(/^group\//i, "");
    const el = $("#rf-group-preview");
    if (!raw) {
      el.textContent = "未填写分组 ID，保存后仅按高级设置中的触发规则切换";
      return;
    }
    const exists = (magpieInfo.groups || []).some((g) => g.id.toLowerCase() === raw.toLowerCase());
    el.innerHTML = exists
      ? `将更新现有分组 <code>group/${esc(raw)}</code>，命中阈值后单锁定模型并自动生效`
      : `分组不存在将自动创建 <code>group/${esc(raw)}</code>，客户端选此模型即可使用`;
  }

  function syncDraftDefaultsFromModel(modelId) {
    if (!modelId) return;
    const bare = modelId.includes("/") ? modelId.slice(modelId.lastIndexOf("/") + 1) : modelId;
    if (!$("#rf-expected").value.trim()) {
      $("#rf-expected").value = bare;
    }
    if (!groupIdDirty && !$("#rf-sync-group").value.trim()) {
      $("#rf-sync-group").value = slugifyGroupId(`fp-${bare}`);
      updateGroupPreview();
    }
  }

  function renderModelPicker() {
    const listEl = $("#mp-list");
    const selectedSet = new Set(draftCandidates.filter((c) => c.source !== "manual").map(candUid));
    const allModels = magpieInfo.models || [];
    if (allModels.length === 0) {
      listEl.innerHTML = `<div class="pane-empty">未从 Magpie 读取到模型，请确认网关已启动后点「刷新」；或在下方高级选项添加外部端点。</div>`;
      return;
    }

    const filtered = getFilteredMagpieModels();
    if (filtered.length === 0) {
      listEl.innerHTML = `<div class="pane-empty">无匹配模型，请调整关键词或来源筛选</div>`;
      return;
    }

    listEl.innerHTML = filtered
      .map((m) => {
        const checked = selectedSet.has(m.uid);
        return `
          <label class="pick-row ${checked ? "is-selected" : ""}">
            <div class="pick-left">
              <input type="checkbox" data-pick-uid="${esc(m.uid)}" ${checked ? "checked" : ""}>
              <div style="min-width:0;">
                <div class="pick-name">${esc(m.model)}</div>
                <div class="pick-sub mono">${esc(m.providerName)}${m.keyName ? ` · ${esc(m.keyName)}` : ""}</div>
              </div>
            </div>
            <span class="tag tag-muted">${esc(m.isAccount ? "订阅" : m.providerId)}</span>
          </label>
        `;
      })
      .join("");
  }

  function renderDraftCandidates() {
    const box = $("#rf-candidates");
    $("#mp-selected-badge").textContent = String(draftCandidates.length);
    updatePolicyHint("rf");
    if (draftCandidates.length === 0) {
      box.innerHTML = `<div class="pane-empty">请在左侧勾选需要检测的候选模型</div>`;
      return;
    }

    box.innerHTML = draftCandidates
      .map((c, idx) => {
        const numStr = String(idx + 1).padStart(2, "0");
        if (c.source === "manual") {
          return `
            <div class="manual-card" data-cidx="${idx}">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                <span class="cand-num">${numStr} · 外部端点</span>
                <div class="queue-right">
                  <button class="btn btn-ghost btn-xs" type="button" data-cact="up" ${idx === 0 ? "disabled" : ""}>↑</button>
                  <button class="btn btn-ghost btn-xs" type="button" data-cact="down" ${idx === draftCandidates.length - 1 ? "disabled" : ""}>↓</button>
                  <button class="btn btn-ghost btn-xs" type="button" data-cact="rm">✕</button>
                </div>
              </div>
              <div class="manual-grid">
                <input type="text" data-field="label" value="${esc(c.label)}" placeholder="名称">
                <input type="text" data-field="model" value="${esc(c.model)}" placeholder="模型 ID">
                <input type="text" data-field="baseUrl" value="${esc(c.baseUrl)}" placeholder="https://api.example.com/v1">
                <input type="password" data-field="apiKey" value="${esc(c.apiKey || "")}" placeholder="${c.hasSecret ? "已存密钥" : "API Key"}" autocomplete="off">
              </div>
            </div>
          `;
        }

        const route = c.providerId ? `${c.providerId}/${c.model}` : c.model;
        return `
          <div class="queue-row" data-cidx="${idx}">
            <div class="queue-left">
              <span class="cand-num">${numStr}</span>
              <div style="min-width:0;">
                <div class="pick-name">${esc(c.label)}</div>
                <div class="pick-sub mono">${esc(route)}</div>
              </div>
            </div>
            <div class="queue-right">
              <select class="api-mini" data-field="api" title="检测协议">
                <option value="auto" ${c.api === "auto" ? "selected" : ""}>自动</option>
                <option value="responses" ${c.api === "responses" ? "selected" : ""}>Resp</option>
                <option value="chat_completions" ${c.api === "chat_completions" ? "selected" : ""}>Chat</option>
                <option value="messages" ${c.api === "messages" ? "selected" : ""}>Anth</option>
                <option value="gemini" ${c.api === "gemini" ? "selected" : ""}>Gem</option>
              </select>
              <button class="btn btn-ghost btn-xs" type="button" data-cact="up" ${idx === 0 ? "disabled" : ""}>↑</button>
              <button class="btn btn-ghost btn-xs" type="button" data-cact="down" ${idx === draftCandidates.length - 1 ? "disabled" : ""}>↓</button>
              <button class="btn btn-ghost btn-xs" type="button" data-cact="rm">✕</button>
            </div>
          </div>
        `;
      })
      .join("");
  }

  function applyIntervalToForm(rule) {
    const preset = $("#rf-interval-preset");
    const custom = $("#rf-interval-custom");
    const globalMins = appState?.settings?.intervalMinutes || 30;
    preset.options[0].textContent = `跟随全局（${fmtInterval(globalMins)}）`;

    if (!rule) {
      preset.value = "inherit";
      custom.hidden = true;
      custom.value = String(globalMins);
      return;
    }
    if (rule.autoHuntOnScheduled === false || rule.checkIntervalMinutes === 0) {
      preset.value = "0";
      custom.hidden = true;
      return;
    }
    if (rule.checkIntervalMinutes === null || rule.checkIntervalMinutes === undefined) {
      preset.value = "inherit";
      custom.hidden = true;
      return;
    }
    if (PRESET_INTERVALS.has(rule.checkIntervalMinutes)) {
      preset.value = String(rule.checkIntervalMinutes);
      custom.hidden = true;
    } else {
      preset.value = "custom";
      custom.hidden = false;
      custom.value = String(rule.checkIntervalMinutes);
    }
  }

  function readIntervalFromForm() {
    const val = $("#rf-interval-preset").value;
    if (val === "inherit") return { checkIntervalMinutes: null, autoHuntOnScheduled: true };
    if (val === "0") return { checkIntervalMinutes: 0, autoHuntOnScheduled: false };
    if (val === "custom") {
      const mins = Math.max(1, Math.min(10080, Number($("#rf-interval-custom").value) || 30));
      return { checkIntervalMinutes: mins, autoHuntOnScheduled: true };
    }
    return { checkIntervalMinutes: Number(val), autoHuntOnScheduled: true };
  }

  function updatePolicyHint(prefix) {
    const full = $(`#${prefix}-selection`).value === "fastest_ttft";
    const effort = $(`#${prefix}-effort`).value;
    const editing = prefix === "rf";
    const candidates = editing ? draftCandidates : magpieInfo.groups.find((g) => g.id === $("#imp-group").value)?.members || [];
    const n = candidates.filter((c) => c.enabled !== false && !c.off).length;
    const samples = editing ? Number($("#rf-samples").value) || 3 : appState?.settings?.sampleCount || 3;
    $(`#${prefix}-scan-note`).textContent = full
      ? `先并发发「你好」，再并发验指纹（最多 10 个模型同时进行）。${n} 个候选每轮最多 ${n * (1 + samples)} 次请求，按问候首字锁定最快达标项。`
      : "按顺序逐个检测，首个达标即停并更新分组。";
    $(`#${prefix}-apply-wrap`).hidden = !effort || !(effort in efforts) || (editing && !$("#rf-rewrite").checked);
    if (editing) {
      $("#rf-recheck-first").disabled = full;
      $("#rf-cooldown").disabled = full;
    }
  }

  function setPolicyFields(prefix, rule) {
    $(`#${prefix}-selection`).value = rule?.selectionMode || "first_match";
    const select = $(`#${prefix}-effort`);
    const value = rule?.effort || "";
    select.replaceChildren();
    for (const [id, name] of Object.entries(efforts)) {
      select.add(new Option(id ? `${name} · ${id}` : name, id));
    }
    if (!(value in efforts)) select.add(new Option(`预算 · ${value}`, value));
    select.value = value;
    $(`#${prefix}-apply-effort`).checked = Boolean(rule?.applyEffortToRequests);
  }

  function policyPayload(prefix) {
    return {
      selectionMode: $(`#${prefix}-selection`).value,
      effort: $(`#${prefix}-effort`).value,
      applyEffortToRequests: !$(`#${prefix}-apply-wrap`).hidden && $(`#${prefix}-apply-effort`).checked,
    };
  }

  function openRuleModal(rule = null, prefill = null) {
    const isEdit = Boolean(rule);
    groupIdDirty = isEdit;
    $("#rule-modal-title").textContent = isEdit ? `编辑优选池 · ${rule.name}` : "新建模型优选";
    $("#rf-id").value = rule?.id || "";
    $("#rf-name").value = rule?.name || prefill?.name || "";
    $("#rf-expected").value = rule?.expectedModel || prefill?.expectedModel || "";
    $("#rf-sync-group").value = rule?.syncGroupId || prefill?.syncGroupId || "";
    const thrPct = Math.round((rule?.threshold ?? appState?.settings?.defaultThreshold ?? 0.8) * 100);
    $("#rf-threshold").value = String(thrPct);
    $("#rf-threshold-label").textContent = `${thrPct}%`;
    $("#rf-match-mode").value = rule?.matchMode || "alias";
    $("#rf-group-mode").value = rule?.groupSyncMode || "single_lock";
    $("#rf-triggers").value = (rule?.triggers || []).filter((t) => t !== `group/${rule?.syncGroupId}`).join(", ");
    $("#rf-aliases").value = (rule?.expectedAliases || []).filter((a) => a !== rule?.expectedModel).join(", ");
    $("#rf-fallback").value = rule?.fallbackMode || "keep_original";
    $("#rf-cooldown").value = rule?.cooldownMinutes ?? 10;
    $("#rf-samples").value = rule?.sampleCount ?? appState?.settings?.sampleCount ?? 3;
    $("#rf-enabled").checked = rule ? rule.enabled !== false : true;
    $("#rf-auto-create").checked = rule ? rule.autoCreateGroup !== false : true;
    $("#rf-takeover").checked = Boolean(rule?.takeoverCandidates);
    $("#rf-rewrite").checked = rule ? rule.rewriteEnabled !== false : true;
    $("#rf-restore").checked = rule ? rule.restoreModelName !== false : true;
    $("#rf-recheck-first").checked = rule ? rule.recheckWinnerFirst !== false : true;

    setPolicyFields("rf", rule);
    applyIntervalToForm(rule);

    const huntNowWrap = $("#rf-hunt-now-wrap");
    huntNowWrap.hidden = isEdit;
    $("#rf-hunt-now").checked = !isEdit;

    if (rule) {
      draftCandidates = (rule.candidates || []).map((c) => ({ ...c, apiKey: "" }));
    } else if (prefill?.candidates) {
      draftCandidates = prefill.candidates.map((c) => ({ ...c }));
    } else {
      draftCandidates = [];
    }

    $("#mp-search").value = prefill?.search || "";
    renderExistingGroupsDatalist();
    renderProviderFilterOptions();
    $("#mp-provider").value = !rule && !prefill && focusProvider ? focusProvider : "";
    updateGroupPreview();
    renderModelPicker();
    renderDraftCandidates();
    $("#rf-error").hidden = true;
    $("#rf-error").textContent = "";
    $("#rule-modal").hidden = false;
  }

  function openImportModal() {
    const groups = magpieInfo.groups || [];
    if (groups.length === 0) {
      toast("未发现可导入的已有分组，可直接点击「+ 新建优选」自动创建分组。", "error");
      return;
    }
    $("#imp-group").innerHTML = groups
      .map((g) => `<option value="${esc(g.id)}">${esc(g.name)} (${g.members.length} 个成员)</option>`)
      .join("");
    $("#imp-expected").value = groups[0].members[0]?.model || "";
    $("#imp-threshold").value = String(Math.round((appState?.settings?.defaultThreshold ?? 0.8) * 100));
    $("#imp-interval").value = "";
    setPolicyFields("imp", null);
    updatePolicyHint("imp");
    $("#imp-hunt-now").checked = true;
    $("#imp-error").hidden = true;
    $("#imp-error").textContent = "";
    $("#import-modal").hidden = false;
  }

  async function refreshAll() {
    const [state, providers] = await Promise.all([apiGet("api/state"), apiGet("api/providers")]);
    appState = state;
    magpieInfo = providers;
    renderHeader();
    renderSuggestedPools();
    renderRules();
    renderSettings();
  }

  async function refreshHistory() {
    const data = await apiGet("api/history?limit=100");
    renderHistory(data.items || []);
  }

  async function loadCatalog() {
    try {
      const data = await apiGet("api/catalog");
      catalogModels = data.models || [];
      renderCatalog();
    } catch {
      // 离线允许手填模型名
    }
  }

  function connectEvents() {
    if (eventSource) eventSource.close();
    eventSource = new EventSource(apiUrl("api/events"));
    const refreshSoon = () => refreshAll().catch(() => {});
    eventSource.addEventListener("state:changed", refreshSoon);
    // 进度按候选合并，最多每 200ms 刷新有变化的状态格。
    const dirty = new Set();
    let pending = null;
    function updateProbe(d, patch) {
      let entries = liveProbe.get(d.ruleId);
      if (!entries) liveProbe.set(d.ruleId, entries = new Map());
      const entry = entries.get(d.candidateId) || {};
      Object.assign(entry, patch);
      entries.set(d.candidateId, entry);
      dirty.add(entry);
      if (pending !== null) return;
      pending = setTimeout(() => {
        pending = null;
        for (const [ruleId, rows] of candidateRows) {
          const current = liveProbe.get(ruleId);
          if (!current) continue;
          for (const [id, row] of rows) {
            const state = current.get(id);
            if (dirty.has(state)) paintCandidate(row, state);
          }
        }
        dirty.clear();
      }, 200);
    }
    eventSource.addEventListener("hunt:start", (ev) => {
      const d = JSON.parse(ev.data);
      liveProbe.set(d.ruleId, new Map());
      renderRules();
    });
    eventSource.addEventListener("hunt:probing", (ev) => {
      const d = JSON.parse(ev.data);
      updateProbe(d, { ttftMs: d.ttftMs, sampleText: d.phase === "greeting" ? "问候测速" : "验指纹", samples: [] });
    });
    eventSource.addEventListener("hunt:speed", (ev) => {
      const d = JSON.parse(ev.data);
      updateProbe(d, { ttftMs: d.ttftMs, sampleText: "待验指纹" });
    });
    eventSource.addEventListener("hunt:sample", (ev) => {
      const d = JSON.parse(ev.data);
      // 三份样本同时返回，不再轮流显示 #1、#2、#3。
      const prev = liveProbe.get(d.ruleId)?.get(d.candidateId);
      const samples = prev?.samples || [];
      const expected = Number(d.expectedCount) || 0;
      if (!expected) return;
      const fraction = Math.max(0, Math.min(1, (Number(d.count) || 0) / expected));
      samples[d.sampleIndex] = Math.max(samples[d.sampleIndex] || 0, fraction);
      const total = d.sampleCount || appState?.rules.find((r) => r.id === d.ruleId)?.sampleCount || 3;
      const percent = Math.min(100, Math.floor(samples.reduce((a, b) => a + b, 0) * 100 / total));
      updateProbe(d, { samples, sampleText: percent === 100 ? "比对中" : `指纹 ${percent}%` });
    });
    eventSource.addEventListener("hunt:candidate", (ev) => {
      const d = JSON.parse(ev.data);
      updateProbe(d, { ...d, sampleText: "" });
    });
    eventSource.addEventListener("hunt:complete", (ev) => {
      const d = JSON.parse(ev.data);
      liveProbe.delete(d.ruleId);
      toast(d.summary || "检测完成", d.cancelled || d.stoppedByCap ? "" : d.status === "locked" ? "ok" : "error");
      refreshSoon();
      refreshHistory().catch(() => {});
    });
  }

  // 分段视图切换
  $$(".seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      $$(".seg-btn").forEach((t) => {
        const active = t === btn;
        t.classList.toggle("active", active);
        t.setAttribute("aria-selected", String(active));
      });
      const tab = btn.dataset.tab;
      $("#tab-rules").hidden = tab !== "rules";
      $("#tab-history").hidden = tab !== "history";
      $("#tab-settings").hidden = tab !== "settings";
      if (tab === "history") refreshHistory().catch((e) => toast(e.message, "error"));
      if (tab === "settings") renderSettings();
    });
  });

  $("#btn-theme").addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
  });

  $("#btn-refresh-models").addEventListener("click", async () => {
    try {
      await refreshAll();
      toast(`已刷新，发现 ${(magpieInfo.models || []).length} 个 Magpie 模型`, "ok");
    } catch (e) {
      toast(e.message, "error");
    }
  });

  $("#btn-new-rule").addEventListener("click", () => openRuleModal(null));
  $("#btn-import-group").addEventListener("click", openImportModal);
  $("#btn-refresh-history").addEventListener("click", () => refreshHistory().catch((e) => toast(e.message, "error")));

  document.addEventListener("click", async (ev) => {
    const closer = ev.target.closest("[data-close]");
    if (closer) {
      document.getElementById(closer.dataset.close).hidden = true;
      return;
    }

    const copyBtn = ev.target.closest("[data-copy]");
    if (copyBtn) {
      await copyText(copyBtn.dataset.copy);
      return;
    }

    const suggestBtn = ev.target.closest("[data-suggest]");
    if (suggestBtn) {
      const sp = (magpieInfo.suggestedPools || []).find((x) => x.key === suggestBtn.dataset.suggest);
      if (sp) {
        const candidates = sp.items.map((m) => ({
          source: "magpie",
          label: m.label,
          providerId: m.providerId,
          model: m.model,
          keyId: m.keyId || "",
          api: "auto",
          enabled: true,
        }));
        openRuleModal(null, {
          name: `${sp.expectedModel} 优选`,
          expectedModel: sp.expectedModel,
          syncGroupId: sp.suggestedGroupId,
          search: sp.expectedModel,
          candidates,
        });
      }
      return;
    }

    const btn = ev.target.closest("[data-act]");
    if (!btn) return;
    const act = btn.dataset.act;
    const ruleId = btn.dataset.rule;
    const candId = btn.dataset.cand;
    const rule = appState?.rules?.find((r) => r.id === ruleId);
    if (!rule) return;

    try {
      if (act === "hunt") {
        await apiPost(`api/rules/${encodeURIComponent(ruleId)}/hunt`, {});
        toast(`已启动「${rule.name}」${selectionLabel(rule.selectionMode)}`);
        if (eventSource?.readyState !== EventSource.OPEN) await refreshAll();
      } else if (act === "hunt-full") {
        await apiPost(`api/rules/${encodeURIComponent(ruleId)}/hunt`, { forceFullScan: true });
        toast(`已启动「${rule.name}」单次并发比速`);
        if (eventSource?.readyState !== EventSource.OPEN) await refreshAll();
      } else if (act === "cancel") {
        await apiPost(`api/rules/${encodeURIComponent(ruleId)}/cancel`, {});
        toast("正在停止检测…");
      } else if (act === "edit") {
        openRuleModal(rule);
      } else if (act === "sync-group") {
        const res = await apiPost(`api/rules/${encodeURIComponent(ruleId)}/sync-group`, {});
        if (res.ok) {
          const verb = res.sync?.cli?.action === "created" ? "已自动创建分组" : "已同步更新分组";
          toast(`${verb}：${res.sync?.cli?.exposedModel || ""}`, "ok");
        } else {
          toast(`分组同步失败：${res.sync?.cli?.error || "请检查 magpie CLI"}`, "error");
        }
        await refreshAll();
      } else if (act === "delete") {
        // 沙盒 iframe 无 allow-modals，避免使用 window.confirm；改为按钮二次确认
        if (btn.dataset.armed !== "1") {
          btn.dataset.armed = "1";
          btn.textContent = "确认删除?";
          btn.classList.remove("btn-ghost");
          btn.classList.add("btn-danger");
          setTimeout(() => {
            if (btn.isConnected && btn.dataset.armed === "1") {
              btn.dataset.armed = "0";
              btn.textContent = "删除";
              btn.classList.remove("btn-danger");
              btn.classList.add("btn-ghost");
            }
          }, 4000);
          return;
        }
        await apiPost(`api/rules/${encodeURIComponent(ruleId)}/delete`, {});
        toast("已删除优选池", "ok");
        await refreshAll();
      } else if (act === "lock") {
        await apiPost(`api/rules/${encodeURIComponent(ruleId)}/lock`, { candidateId: candId });
        toast("已单锁定并同步分组", "ok");
        await refreshAll();
      } else if (act === "unlock") {
        await apiPost(`api/rules/${encodeURIComponent(ruleId)}/lock`, { candidateId: null });
        toast("已解除锁定", "ok");
        await refreshAll();
      } else if (act === "up" || act === "down") {
        const order = rule.candidates.map((c) => c.id);
        const idx = order.indexOf(candId);
        const swap = act === "up" ? idx - 1 : idx + 1;
        if (idx >= 0 && swap >= 0 && swap < order.length) {
          [order[idx], order[swap]] = [order[swap], order[idx]];
          await apiPost(`api/rules/${encodeURIComponent(ruleId)}/candidates/reorder`, { order });
          await refreshAll();
        }
      }
    } catch (err) {
      toast(err.message, "error");
    }
  });

  // 弹窗交互
  for (const prefix of ["rf", "imp"]) {
    for (const field of ["selection", "effort"]) {
      $(`#${prefix}-${field}`).addEventListener("change", () => updatePolicyHint(prefix));
    }
  }
  $("#rf-samples").addEventListener("input", () => updatePolicyHint("rf"));
  $("#rf-rewrite").addEventListener("change", () => updatePolicyHint("rf"));
  $("#rf-threshold").addEventListener("input", (ev) => {
    $("#rf-threshold-label").textContent = `${ev.target.value}%`;
  });

  $("#rf-sync-group").addEventListener("input", () => {
    groupIdDirty = true;
    updateGroupPreview();
  });

  $("#rf-expected").addEventListener("input", () => {
    const val = $("#rf-expected").value.trim();
    if (!groupIdDirty && val) {
      $("#rf-sync-group").value = slugifyGroupId(`fp-${val}`);
      updateGroupPreview();
    }
  });

  $("#rf-interval-preset").addEventListener("change", () => {
    $("#rf-interval-custom").hidden = $("#rf-interval-preset").value !== "custom";
  });

  $("#mp-search").addEventListener("input", renderModelPicker);
  $("#mp-provider").addEventListener("change", renderModelPicker);

  $("#mp-refresh").addEventListener("click", async () => {
    try {
      magpieInfo = await apiGet("api/providers");
      renderExistingGroupsDatalist();
      renderProviderFilterOptions();
      renderModelPicker();
      toast(`已刷新，共 ${(magpieInfo.models || []).length} 个模型`, "ok");
    } catch (err) {
      toast(err.message, "error");
    }
  });

  $("#mp-list").addEventListener("change", (ev) => {
    const cb = ev.target.closest("[data-pick-uid]");
    if (!cb) return;
    const uid = cb.dataset.pickUid;
    const item = (magpieInfo.models || []).find((m) => m.uid === uid);
    if (!item) return;

    if (cb.checked) {
      if (!draftCandidates.some((c) => c.source !== "manual" && candUid(c) === uid)) {
        draftCandidates.push({
          source: "magpie",
          label: item.label,
          providerId: item.providerId,
          model: item.model,
          keyId: item.keyId || "",
          api: "auto",
          enabled: true,
        });
        syncDraftDefaultsFromModel(item.model);
      }
    } else {
      draftCandidates = draftCandidates.filter((c) => c.source === "manual" || candUid(c) !== uid);
    }
    renderModelPicker();
    renderDraftCandidates();
  });

  $("#mp-select-all").addEventListener("click", () => {
    const filtered = getFilteredMagpieModels();
    const existing = new Set(draftCandidates.filter((c) => c.source !== "manual").map(candUid));
    for (const item of filtered) {
      if (existing.has(item.uid)) continue;
      draftCandidates.push({
        source: "magpie",
        label: item.label,
        providerId: item.providerId,
        model: item.model,
        keyId: item.keyId || "",
        api: "auto",
        enabled: true,
      });
      existing.add(item.uid);
      syncDraftDefaultsFromModel(item.model);
    }
    renderModelPicker();
    renderDraftCandidates();
  });

  $("#mp-clear-filtered").addEventListener("click", () => {
    const filteredUids = new Set(getFilteredMagpieModels().map((m) => m.uid));
    draftCandidates = draftCandidates.filter((c) => c.source === "manual" || !filteredUids.has(candUid(c)));
    renderModelPicker();
    renderDraftCandidates();
  });

  $("#btn-clear-cands").addEventListener("click", () => {
    draftCandidates = [];
    renderModelPicker();
    renderDraftCandidates();
  });

  $("#btn-add-manual-cand").addEventListener("click", () => {
    draftCandidates.push({
      source: "manual",
      label: `外部端点 #${draftCandidates.length + 1}`,
      providerId: "manual",
      baseUrl: "",
      apiKey: "",
      model: $("#rf-expected").value.trim(),
      api: "chat_completions",
      enabled: true,
    });
    renderDraftCandidates();
  });

  $("#rf-candidates").addEventListener("change", (ev) => {
    const item = ev.target.closest("[data-cidx]");
    if (!item) return;
    const idx = Number(item.dataset.cidx);
    const field = ev.target.dataset.field;
    if (!field || !draftCandidates[idx]) return;
    draftCandidates[idx][field] = ev.target.type === "checkbox" ? ev.target.checked : ev.target.value;
  });

  $("#rf-candidates").addEventListener("input", (ev) => {
    const item = ev.target.closest("[data-cidx]");
    if (!item) return;
    const idx = Number(item.dataset.cidx);
    const field = ev.target.dataset.field;
    if (!field || !draftCandidates[idx] || ev.target.type === "checkbox") return;
    draftCandidates[idx][field] = ev.target.value;
  });

  $("#rf-candidates").addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-cact]");
    const item = ev.target.closest("[data-cidx]");
    if (!btn || !item) return;
    const idx = Number(item.dataset.cidx);
    const act = btn.dataset.cact;
    if (act === "rm") draftCandidates.splice(idx, 1);
    else if (act === "up" && idx > 0) [draftCandidates[idx], draftCandidates[idx - 1]] = [draftCandidates[idx - 1], draftCandidates[idx]];
    else if (act === "down" && idx < draftCandidates.length - 1) [draftCandidates[idx], draftCandidates[idx + 1]] = [draftCandidates[idx + 1], draftCandidates[idx]];
    renderModelPicker();
    renderDraftCandidates();
  });

  async function saveRule() {
    const errEl = $("#rf-error");
    const btn = $("#btn-save-rule");
    const showErr = (msg) => {
      errEl.textContent = msg;
      errEl.hidden = false;
      toast(msg, "error");
    };
    errEl.hidden = true;

    if (draftCandidates.length === 0) {
      showErr("请先在左侧至少勾选 1 个候选模型");
      return;
    }

    const id = $("#rf-id").value.trim();
    const firstModel = draftCandidates[0]?.model || "";
    const firstBare = firstModel.includes("/") ? firstModel.slice(firstModel.lastIndexOf("/") + 1) : firstModel;
    const expectedModel = $("#rf-expected").value.trim() || firstBare;
    if (!expectedModel) {
      showErr("请填写期望目标指纹模型（例如 gpt-6.3a）");
      return;
    }
    $("#rf-expected").value = expectedModel;

    const syncGroupId = $("#rf-sync-group").value.trim().replace(/^group\//i, "");
    const name = $("#rf-name").value.trim() || `${expectedModel || syncGroupId || "模型"} 优选`;
    const intervalCfg = readIntervalFromForm();
    const extraTriggers = $("#rf-triggers").value.split(/[,，\n]+/).map((s) => s.trim()).filter(Boolean);
    const triggers = syncGroupId ? [...new Set([`group/${syncGroupId}`, ...extraTriggers])] : extraTriggers;

    const payload = {
      name,
      expectedModel,
      expectedAliases: $("#rf-aliases").value.split(/[,，\n]+/).map((s) => s.trim()).filter(Boolean),
      matchMode: $("#rf-match-mode").value,
      threshold: Number($("#rf-threshold").value) / 100,
      triggers,
      syncGroupId,
      groupSyncMode: $("#rf-group-mode").value,
      autoCreateGroup: $("#rf-auto-create").checked,
      takeoverCandidates: $("#rf-takeover").checked,
      fallbackMode: $("#rf-fallback").value,
      cooldownMinutes: Number($("#rf-cooldown").value),
      sampleCount: Number($("#rf-samples").value),
      enabled: $("#rf-enabled").checked,
      rewriteEnabled: $("#rf-rewrite").checked,
      restoreModelName: $("#rf-restore").checked,
      recheckWinnerFirst: $("#rf-recheck-first").checked,
      ...intervalCfg,
      ...policyPayload("rf"),
      candidates: draftCandidates,
      huntNow: !id && $("#rf-hunt-now").checked,
    };

    const prevText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "保存中…";
    try {
      if (id) {
        const res = await apiPost(`api/rules/${encodeURIComponent(id)}/update`, payload);
        const gMsg = res.sync?.cli?.ok ? ` · 已同步 ${res.sync.cli.exposedModel}` : "";
        toast(`已更新优选池${gMsg}`, "ok");
      } else {
        const res = await apiPost("api/rules", payload);
        const gMsg = res.sync?.cli?.ok
          ? ` · ${res.sync.cli.action === "created" ? "已自动创建" : "已更新"} ${res.sync.cli.exposedModel}`
          : "";
        toast(`已创建优选池${gMsg}${res.huntStarted ? "，正在检测…" : ""}`, "ok");
      }
      $("#rule-modal").hidden = true;
      await refreshAll();
    } catch (err) {
      showErr(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = prevText;
    }
  }

  $("#btn-save-rule").addEventListener("click", () => {
    void saveRule();
  });

  $("#imp-group").addEventListener("change", () => {
    const g = (magpieInfo.groups || []).find((x) => x.id === $("#imp-group").value);
    if (g?.members?.[0]?.model) $("#imp-expected").value = g.members[0].model;
    updatePolicyHint("imp");
  });

  async function saveImport() {
    const errEl = $("#imp-error");
    const btn = $("#btn-save-import");
    errEl.hidden = true;
    const groupId = $("#imp-group").value;
    const expectedModel = $("#imp-expected").value.trim();
    if (!groupId || !expectedModel) {
      errEl.textContent = "请选择分组并填写期望目标指纹模型";
      errEl.hidden = false;
      return;
    }
    const rawInt = $("#imp-interval").value;
    const checkIntervalMinutes = rawInt === "" ? null : Number(rawInt);
    const prevText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "导入中…";
    try {
      await apiPost("api/rules/import-group", {
        groupId,
        expectedModel,
        threshold: Number($("#imp-threshold").value) / 100,
        checkIntervalMinutes,
        ...policyPayload("imp"),
        huntNow: $("#imp-hunt-now").checked,
      });
      $("#import-modal").hidden = true;
      toast("已导入分组并启用单锁定同步", "ok");
      await refreshAll();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.hidden = false;
      toast(err.message, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = prevText;
    }
  }

  $("#btn-save-import").addEventListener("click", () => {
    void saveImport();
  });

  async function saveSettings() {
    const btn = $("#btn-save-settings");
    const payload = {
      defaultThreshold: Number($("#set-threshold").value) / 100,
      sampleCount: Number($("#set-sample-count").value),
      timeoutSec: Number($("#set-timeout").value),
      intervalMinutes: Number($("#set-interval").value),
      jitterMinutes: Number($("#set-jitter").value),
      dailyCap: Number($("#set-daily-cap").value),
      schedulerEnabled: $("#set-scheduler").checked,
      syncMiddleware: $("#set-sync-mw").checked,
      syncCli: $("#set-sync-cli").checked,
      strictSamples: $("#set-strict").checked,
      activeHours: {
        enabled: $("#set-active-hours").checked,
        start: $("#set-ah-start").value || "00:00",
        end: $("#set-ah-end").value || "23:59",
      },
      dataSource: $("#set-data-source").value.split(/\n+/).map((s) => s.trim()).filter(Boolean),
    };
    const prevText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "保存中…";
    try {
      await apiPost("api/settings/update", payload);
      toast("设置已保存", "ok");
      await refreshAll();
    } catch (err) {
      toast(err.message, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = prevText;
    }
  }

  $("#btn-save-settings").addEventListener("click", () => {
    void saveSettings();
  });

  $("#btn-force-sync").addEventListener("click", async () => {
    try {
      const res = await apiPost("api/sync", {});
      const groupResults = Object.values(res.sync?.groups || {});
      const okGroups = groupResults.filter((g) => g.ok).length;
      const msg = res.sync?.middleware?.ok
        ? `已同步中间件${groupResults.length ? `，分组同步 ${okGroups}/${groupResults.length} 成功` : ""}`
        : `同步失败：${res.sync?.middleware?.error || ""}`;
      toast(msg, res.sync?.middleware?.ok ? "ok" : "error");
      await refreshAll();
    } catch (err) {
      toast(err.message, "error");
    }
  });

  refreshAll()
    .then(() => {
      connectEvents();
      loadCatalog();
    })
    .catch((err) => {
      toast(err.message, "error");
    });
})();
