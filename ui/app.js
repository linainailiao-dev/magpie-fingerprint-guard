(() => {
  const token = document.querySelector('meta[name="fpguard-key"]')?.content || "";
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
  let liveProbe = new Map(); // ruleId -> { candidateId, sampleText }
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

  function fmtTime(iso) {
    if (!iso) return "—";
    try {
      const d = new Date(iso);
      return d.toLocaleString("zh-CN", { hour12: false });
    } catch {
      return iso;
    }
  }

  function fmtShortTime(iso) {
    if (!iso) return "";
    try {
      const d = new Date(iso);
      return d.toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" });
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

  async function api(path, options = {}) {
    const res = await fetch(path, {
      ...options,
      headers: {
        "Content-Type": "application/json",
        "x-fpguard-key": token,
        ...(options.headers || {}),
      },
    });
    let data = {};
    try {
      data = await res.json();
    } catch {
      // ignore empty body
    }
    if (!res.ok) {
      throw new Error(data.error || `请求失败 (${res.status})`);
    }
    return data;
  }

  function statusMeta(status) {
    const map = {
      locked: { text: "已单锁定达标", cls: "pill-ok" },
      hunting: { text: "逐个检测中…", cls: "pill-accent" },
      fallback: { text: "降级单锁", cls: "pill-warn" },
      no_match: { text: "全部未达标", cls: "pill-bad" },
      error: { text: "异常", cls: "pill-bad" },
      idle: { text: "待检测", cls: "pill-muted" },
    };
    return map[status] || map.idle;
  }

  function candStatusBadge(st, isProbing, liveText) {
    if (isProbing) return `<span class="pill pill-accent">探测中 ${esc(liveText || "")}</span>`;
    if (!st) return `<span class="pill pill-muted">未检测</span>`;
    if (st.status === "matched") return `<span class="pill pill-ok">命中 ${pct(st.probability)}</span>`;
    if (st.status === "mismatch") {
      return st.probability !== null
        ? `<span class="pill pill-warn">未达标 ${pct(st.probability)}</span>`
        : `<span class="pill pill-warn">未命中</span>`;
    }
    if (st.status === "skipped_cooldown") return `<span class="pill pill-muted">冷却跳过</span>`;
    if (st.status === "error") return `<span class="pill pill-bad">请求失败</span>`;
    return `<span class="pill pill-muted">${esc(st.status)}</span>`;
  }

  function fallbackLabel(mode) {
    if (mode === "best_candidate") return "降级最高分";
    if (mode === "reject") return "严格拒绝 503";
    return "保留原分组";
  }

  function scheduleTextForRule(rule) {
    const sched = appState?.scheduler;
    const settings = appState?.settings;
    if (!rule.autoHuntOnScheduled || rule.checkIntervalMinutes === 0) {
      return "质检：仅手动";
    }
    const mins =
      typeof rule.checkIntervalMinutes === "number" && rule.checkIntervalMinutes > 0
        ? rule.checkIntervalMinutes
        : settings?.intervalMinutes || 30;
    const base = `质检：${fmtInterval(mins)}`;
    if (!settings?.schedulerEnabled) return `${base}（全局已暂停）`;
    const nextIso = sched?.nextByRule?.[rule.id];
    const nextStr = nextIso ? fmtShortTime(nextIso) : "";
    return nextStr ? `${base} · 下次 ${nextStr}` : base;
  }

  function renderHeader() {
    const gw = $("#gw-pill");
    if (magpieInfo.gatewayOnline) {
      gw.className = "pill pill-ok";
      gw.textContent = `网关在线 · ${magpieInfo.gatewayAddr}`;
    } else {
      gw.className = "pill pill-warn";
      gw.textContent = `未连上网关 · ${magpieInfo.gatewayAddr}`;
    }
    const usage = appState?.usage || { probes: 0, dailyCap: 60 };
    $("#quota-pill").textContent = `今日 ${usage.probes}/${usage.dailyCap}`;
  }

  function renderKpis() {
    const rules = appState?.rules || [];
    const enabledCount = rules.filter((r) => r.enabled).length;
    const lockedCount = rules.filter((r) => r.status === "locked").length;
    $("#kpi-rules").textContent = `${enabledCount}/${rules.length}`;
    $("#kpi-locked").textContent = String(lockedCount);
    $("#kpi-models").textContent = String((magpieInfo.models || []).length);
    $("#kpi-probes").textContent = `${appState?.usage?.probes || 0}/${appState?.usage?.dailyCap || 60}`;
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
      <div class="suggested-head">发现 Magpie 中存在同名多渠道模型，可直接勾选创建优选分组：</div>
      <div class="suggested-items">
        ${list
          .slice(0, 8)
          .map(
            (sp) => `
            <div class="suggested-chip">
              <strong>${esc(sp.expectedModel)}</strong>
              <span class="pill pill-muted">${sp.count} 个候选</span>
              <button class="btn btn-primary btn-xs" type="button" data-suggest="${esc(sp.key)}">一键建池</button>
            </div>`,
          )
          .join("")}
      </div>
    `;
  }

  function renderRules() {
    const box = $("#rules-list");
    const rules = appState?.rules || [];
    const runningSet = new Set(appState?.runningRules || []);

    if (rules.length === 0) {
      box.innerHTML = `
        <div class="empty">
          <h3>还没有创建模型优选池</h3>
          <p>直接从 Magpie 现有模型中勾选多个候选（例如 10 个 <code>gpt-6.3a</code>），设定对外分组名与定时质检间隔：命中 ≥80% 自动单锁定并更新分组，客户端只需固定选 <code>group/&lt;分组名&gt;</code> 即可持续使用。</p>
          <div class="btn-group">
            <button id="empty-import" class="btn btn-secondary" type="button">导入已有分组</button>
            <button id="empty-create" class="btn btn-primary" type="button">选择模型创建优选池</button>
          </div>
        </div>
      `;
      $("#empty-import")?.addEventListener("click", openImportModal);
      $("#empty-create")?.addEventListener("click", () => openRuleModal(null));
      return;
    }

    box.innerHTML = rules
      .map((rule) => {
        const isRunning = runningSet.has(rule.id) || rule.status === "hunting";
        const sm = statusMeta(isRunning ? "hunting" : rule.status);
        const activeCand = rule.activeCandidateId
          ? rule.candidates.find((c) => c.id === rule.activeCandidateId)
          : null;
        const barPct = typeof rule.activeProbability === "number" ? Math.min(100, Math.round(rule.activeProbability * 100)) : 0;
        const barLow = typeof rule.activeProbability === "number" && rule.activeProbability < rule.threshold;
        const probeInfo = liveProbe.get(rule.id);

        const exposedModel = rule.syncGroupId ? `group/${rule.syncGroupId}` : "";
        const gs = rule.lastGroupSync;
        let gsBadge = "";
        if (!exposedModel) {
          gsBadge = `<span class="pill pill-muted">未绑定分组</span>`;
        } else if (gs?.ok) {
          const actionText = gs.action === "created" ? "已自动创建分组" : "已同步分组";
          const lockText = gs.singleLocked ? " · 单锁定" : "";
          gsBadge = `<span class="pill pill-ok">${actionText}${lockText}</span>`;
        } else if (gs && !gs.ok && !gs.skipped) {
          gsBadge = `<span class="pill pill-bad">分组同步失败</span>`;
        } else {
          gsBadge = `<span class="pill pill-muted">待同步分组</span>`;
        }

        const bannerCls = rule.status === "locked" ? "is-locked" : rule.status === "fallback" ? "is-fallback" : rule.status === "no_match" ? "is-no_match" : "";
        const bannerText = activeCand
          ? `当前单锁定：<strong>${esc(activeCand.label)}</strong> (<code>${esc(rule.activeRoute)}</code>)${
              typeof rule.activeProbability === "number"
                ? ` · 匹配度 <strong>${pct(rule.activeProbability)}</strong><span class="meter ${barLow ? "is-low" : ""}"><span style="width:${barPct}%"></span></span>`
                : ""
            }`
          : esc(rule.lastSummary || "尚未锁定达标模型，点击「立即检测」开始顺序探测。");

        const candRows = (rule.candidates || [])
          .map((c, idx) => {
            const st = rule.candidateStates?.[c.id];
            const isActive = rule.activeCandidateId === c.id;
            const isProbing = isRunning && probeInfo?.candidateId === c.id;
            const route = c.providerId ? `${c.providerId}/${c.model}` : c.model;
            const topInfo = st?.topModel
              ? `最高：${st.topModelName || st.topModel}${st.topProbability !== null ? ` (${pct(st.topProbability)})` : ""}`
              : st?.error
                ? st.error
                : "等待探测";
            const latency = st?.latencyMs ? `${(st.latencyMs / 1000).toFixed(1)}s` : "—";
            return `
              <div class="cand-row ${isActive ? "is-active" : ""} ${isProbing ? "is-probing" : ""} ${!c.enabled ? "is-disabled" : ""}">
                <div class="cand-idx">${idx + 1}</div>
                <div>
                  <div class="cand-name">${esc(c.label)} ${isActive ? "🔒" : ""}</div>
                  <div class="cand-sub"><code>${esc(route)}</code>${c.keyId ? ` · ${esc(c.keyId)}` : ""} · ${esc(c.api)}</div>
                </div>
                <div>${candStatusBadge(st, isProbing, probeInfo?.sampleText)}</div>
                <div class="cand-sub">耗时 ${esc(latency)}<br>样本 ${esc(st ? `${st.usedOutputs ?? 0}/${st.sampleCount ?? rule.sampleCount}` : "—")}</div>
                <div class="cand-sub" title="${esc(st?.reason || "")}">${esc(topInfo)}</div>
                <div class="cand-actions">
                  <button class="btn btn-ghost btn-xs" type="button" data-act="up" data-rule="${esc(rule.id)}" data-cand="${esc(c.id)}" ${idx === 0 ? "disabled" : ""} title="上移优先级">↑</button>
                  <button class="btn btn-ghost btn-xs" type="button" data-act="down" data-rule="${esc(rule.id)}" data-cand="${esc(c.id)}" ${idx === rule.candidates.length - 1 ? "disabled" : ""} title="下移优先级">↓</button>
                  <button class="btn btn-secondary btn-xs" type="button" data-act="lock" data-rule="${esc(rule.id)}" data-cand="${esc(c.id)}" ${isActive ? "disabled" : ""}>单锁定</button>
                </div>
              </div>
            `;
          })
          .join("");

        return `
          <article class="card rule-card" data-rule-id="${esc(rule.id)}">
            <div class="rule-head">
              <div>
                <div class="rule-title-line">
                  <h2>${esc(rule.name)}</h2>
                  <span class="pill ${sm.cls}">${sm.text}</span>
                  ${!rule.enabled ? '<span class="pill pill-muted">已停用</span>' : ""}
                  <span class="pill pill-muted">目标 ${esc(rule.expectedModel || "—")} ≥ ${pct(rule.threshold)}</span>
                </div>
                <div class="rule-meta">
                  <span>${esc(scheduleTextForRule(rule))}</span>
                  <span>兜底：${fallbackLabel(rule.fallbackMode)}</span>
                  <span>候选模型：${rule.candidates.length} 个</span>
                  <span>上次检测：${fmtTime(rule.lastHuntAt)}</span>
                </div>
              </div>
              <div class="btn-group">
                ${
                  isRunning
                    ? `<button class="btn btn-danger btn-sm" type="button" data-act="cancel" data-rule="${esc(rule.id)}">停止检测</button>`
                    : `<button class="btn btn-primary btn-sm" type="button" data-act="hunt" data-rule="${esc(rule.id)}">立即检测</button>
                       <button class="btn btn-secondary btn-sm" type="button" data-act="hunt-full" data-rule="${esc(rule.id)}" title="忽略冷却并从第 1 个重新开始">重扫</button>`
                }
                <button class="btn btn-secondary btn-sm" type="button" data-act="edit" data-rule="${esc(rule.id)}">选模型 / 设置</button>
                ${
                  rule.activeCandidateId
                    ? `<button class="btn btn-ghost btn-sm" type="button" data-act="unlock" data-rule="${esc(rule.id)}">解锁</button>`
                    : ""
                }
                <button class="btn btn-ghost btn-sm" type="button" data-act="delete" data-rule="${esc(rule.id)}">删除</button>
              </div>
            </div>

            ${
              exposedModel
                ? `<div class="exposed-bar">
                     <div class="exposed-left">
                       <span class="muted">在 Magpie / 客户端中选择此模型：</span>
                       <code class="exposed-model">${esc(exposedModel)}</code>
                       <button class="btn btn-secondary btn-xs" type="button" data-copy="${esc(exposedModel)}">复制模型名</button>
                       ${gsBadge}
                     </div>
                     <div class="btn-group">
                       <button class="btn btn-ghost btn-xs" type="button" data-act="sync-group" data-rule="${esc(rule.id)}">立即同步分组</button>
                     </div>
                     ${
                       gs && !gs.ok && !gs.skipped
                         ? `<div class="exposed-err">
                              <span>分组同步未成功：${esc(gs.error || "未知错误")}</span>
                              ${
                                gs.fallbackCommand
                                  ? `<button class="btn btn-ghost btn-xs" type="button" data-copy="${esc(gs.fallbackCommand)}">复制手动命令</button>`
                                  : ""
                              }
                            </div>`
                         : ""
                     }
                   </div>`
                : ""
            }

            <div class="active-banner ${bannerCls}">
              <div>${bannerText}</div>
              <div class="muted">${esc(rule.lastSummary && activeCand ? rule.lastSummary : "")}</div>
            </div>

            <div class="cand-table">${candRows || '<div class="muted">暂无候选模型，请点击「选模型 / 设置」勾选。</div>'}</div>
          </article>
        `;
      })
      .join("");
  }

  function renderHistory(items = []) {
    const box = $("#history-list");
    if (!items.length) {
      box.innerHTML = `<div class="empty"><h3>暂无检测记录</h3><p>点击任一优选池的「立即检测」即可查看完整指纹比对与分组切换轨迹。</p></div>`;
      return;
    }
    box.innerHTML = items
      .map((item) => {
        const sm = statusMeta(item.status);
        const rows = (item.results || [])
          .map(
            (r, i) => `
            <div class="cand-sub">
              #${i + 1} <strong>${esc(r.label)}</strong> (<code>${esc(r.route)}</code>) ·
              ${esc(r.status)} · 匹配度 ${pct(r.probability)} · ${esc(r.reason || r.error || "")}
            </div>`,
          )
          .join("");
        return `
          <div class="card hist-card">
            <div class="hist-top">
              <div class="rule-title-line">
                <strong>${esc(item.ruleName)}</strong>
                <span class="pill ${sm.cls}">${sm.text}</span>
                <span class="pill pill-muted">探测 ${item.probesUsed}/${item.totalCandidates}</span>
                <span class="pill pill-muted">${esc(item.reason)}</span>
              </div>
              <span class="muted">${fmtTime(item.finishedAt)} · ${((item.durationMs || 0) / 1000).toFixed(1)}s</span>
            </div>
            <div>${esc(item.summary)}</div>
            ${
              item.switched
                ? `<div class="cand-sub">单锁定切换：<code>${esc(item.switchedFrom || "无")}</code> → <code>${esc(item.switchedTo || "无")}</code></div>`
                : ""
            }
            <details class="hist-details">
              <summary>查看本轮 ${item.results?.length || 0} 个候选明细</summary>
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
      .map((g) => `<option value="${esc(g.id)}">${esc(g.name)} (${g.members.length} 个成员)</option>`)
      .join("");
  }

  function renderProviderFilterOptions() {
    const sel = $("#mp-provider");
    const cur = sel.value;
    const providers = magpieInfo.providers || [];
    sel.innerHTML =
      `<option value="">全部来源 (${(magpieInfo.models || []).length})</option>` +
      providers
        .map((p) => `<option value="${esc(p.id)}" ${p.id === cur ? "selected" : ""}>${esc(p.name)} (${esc(p.id)})</option>`)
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
      el.innerHTML = "留空则不创建 Magpie 分组（仅按高级设置中的触发规则切换）";
      return;
    }
    const exists = (magpieInfo.groups || []).some((g) => g.id.toLowerCase() === raw.toLowerCase());
    el.innerHTML = exists
      ? `将更新已有分组 <code>group/${esc(raw)}</code>，客户端直接选此模型即可`
      : `将自动创建新分组 <code>group/${esc(raw)}</code>，检测达标后单锁定并供客户端选用`;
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
    $("#mp-selected-badge").textContent = `已选 ${draftCandidates.length} 个`;

    const allModels = magpieInfo.models || [];
    if (allModels.length === 0) {
      listEl.innerHTML = `
        <div class="muted" style="padding:12px;text-align:center;">
          暂未从 Magpie 读取到模型列表（请确认 Magpie 网关正在运行或已配置供应商，点右上角「刷新列表」重试；也可在下方「高级选项」添加外部端点）。
        </div>
      `;
      return;
    }

    const filtered = getFilteredMagpieModels();
    if (filtered.length === 0) {
      listEl.innerHTML = `<div class="muted" style="padding:12px;text-align:center;">没有匹配的模型，请调整搜索关键词或来源筛选。</div>`;
      return;
    }

    listEl.innerHTML = filtered
      .map((m) => {
        const checked = selectedSet.has(m.uid);
        return `
          <label class="model-pick-row ${checked ? "is-selected" : ""}">
            <div class="model-pick-main">
              <input type="checkbox" data-pick-uid="${esc(m.uid)}" ${checked ? "checked" : ""}>
              <div>
                <div class="model-pick-name">${esc(m.model)}</div>
                <div class="cand-sub"><code>${esc(m.route)}</code>${m.keyName ? ` · ${esc(m.keyName)}` : ""}</div>
              </div>
            </div>
            <div class="model-pick-tags">
              <span class="pill pill-muted">${esc(m.providerName)}</span>
              ${m.isAccount ? `<span class="pill pill-accent">订阅账号</span>` : m.keyHint ? `<span class="pill pill-muted">${esc(m.keyHint)}</span>` : ""}
            </div>
          </label>
        `;
      })
      .join("");
  }

  function renderDraftCandidates() {
    const box = $("#rf-candidates");
    $("#mp-selected-badge").textContent = `已选 ${draftCandidates.length} 个`;
    if (draftCandidates.length === 0) {
      box.innerHTML = `<div class="muted">尚未选择任何候选模型。请在上方搜索并勾选要参与指纹检测的模型。</div>`;
      return;
    }

    box.innerHTML = draftCandidates
      .map((c, idx) => {
        if (c.source === "manual") {
          return `
            <div class="cand-edit-item" data-cidx="${idx}">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                <strong>#${idx + 1} 外部自定义端点</strong>
                <div class="btn-group">
                  <label class="check"><input type="checkbox" data-field="enabled" ${c.enabled !== false ? "checked" : ""}> 启用</label>
                  <button class="btn btn-ghost btn-xs" type="button" data-cact="up" ${idx === 0 ? "disabled" : ""}>↑</button>
                  <button class="btn btn-ghost btn-xs" type="button" data-cact="down" ${idx === draftCandidates.length - 1 ? "disabled" : ""}>↓</button>
                  <button class="btn btn-danger btn-xs" type="button" data-cact="rm">移除</button>
                </div>
              </div>
              <div class="cand-edit-grid">
                <label class="field">
                  <span>显示名称</span>
                  <input type="text" data-field="label" value="${esc(c.label)}" placeholder="外部中转">
                </label>
                <label class="field">
                  <span>Base URL</span>
                  <input type="text" data-field="baseUrl" value="${esc(c.baseUrl)}" placeholder="https://api.example.com/v1">
                </label>
                <label class="field">
                  <span>API Key（仅写 secrets.json，留空保留）</span>
                  <input type="password" data-field="apiKey" value="${esc(c.apiKey || "")}" placeholder="${c.hasSecret ? "已保存密钥" : "sk-..."}" autocomplete="off">
                </label>
                <label class="field">
                  <span>模型 ID</span>
                  <input type="text" data-field="model" value="${esc(c.model)}" placeholder="gpt-6.3a">
                </label>
                <label class="field">
                  <span>协议</span>
                  <select data-field="api">
                    <option value="auto" ${c.api === "auto" ? "selected" : ""}>自动</option>
                    <option value="responses" ${c.api === "responses" ? "selected" : ""}>Responses</option>
                    <option value="chat_completions" ${c.api === "chat_completions" ? "selected" : ""}>Chat Completions</option>
                    <option value="messages" ${c.api === "messages" ? "selected" : ""}>Anthropic Messages</option>
                    <option value="gemini" ${c.api === "gemini" ? "selected" : ""}>Gemini</option>
                  </select>
                </label>
              </div>
            </div>
          `;
        }

        const route = c.providerId ? `${c.providerId}/${c.model}` : c.model;
        return `
          <div class="cand-edit-item" data-cidx="${idx}">
            <div class="cand-edit-compact">
              <div class="cand-edit-compact-left">
                <span class="cand-idx">${idx + 1}</span>
                <div>
                  <div class="cand-name">${esc(c.label)}</div>
                  <div class="cand-sub"><code>${esc(route)}</code>${c.keyId ? ` · ${esc(c.keyId)}` : ""}</div>
                </div>
              </div>
              <div class="btn-group">
                <select class="api-mini" data-field="api" title="检测协议">
                  <option value="auto" ${c.api === "auto" ? "selected" : ""}>协议: 自动</option>
                  <option value="responses" ${c.api === "responses" ? "selected" : ""}>Responses</option>
                  <option value="chat_completions" ${c.api === "chat_completions" ? "selected" : ""}>Chat</option>
                  <option value="messages" ${c.api === "messages" ? "selected" : ""}>Anthropic</option>
                  <option value="gemini" ${c.api === "gemini" ? "selected" : ""}>Gemini</option>
                </select>
                <label class="check"><input type="checkbox" data-field="enabled" ${c.enabled !== false ? "checked" : ""}> 启用</label>
                <button class="btn btn-ghost btn-xs" type="button" data-cact="up" ${idx === 0 ? "disabled" : ""} title="上移">↑</button>
                <button class="btn btn-ghost btn-xs" type="button" data-cact="down" ${idx === draftCandidates.length - 1 ? "disabled" : ""} title="下移">↓</button>
                <button class="btn btn-danger btn-xs" type="button" data-cact="rm">移除</button>
              </div>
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
    preset.options[0].textContent = `跟随全局默认（${fmtInterval(globalMins)}）`;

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

  function openRuleModal(rule = null, prefill = null) {
    const isEdit = Boolean(rule);
    groupIdDirty = isEdit;
    $("#rule-modal-title").textContent = isEdit ? `编辑模型优选 · ${rule.name}` : "新建模型优选（选择 Magpie 已有模型）";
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
    if (!rule && !prefill && focusProvider) {
      $("#mp-provider").value = focusProvider;
    } else {
      $("#mp-provider").value = "";
    }
    updateGroupPreview();
    renderModelPicker();
    renderDraftCandidates();
    $("#rule-modal").hidden = false;
  }

  function openImportModal() {
    const groups = magpieInfo.groups || [];
    if (groups.length === 0) {
      toast("未在 Magpie 中发现可导入的已有分组（可直接点击「新建模型优选」，保存时会自动创建分组）。", "error");
      return;
    }
    $("#imp-group").innerHTML = groups
      .map((g) => `<option value="${esc(g.id)}">${esc(g.name)} (${g.members.length} 个成员)</option>`)
      .join("");
    $("#imp-expected").value = groups[0].members[0]?.model || "";
    $("#imp-threshold").value = String(Math.round((appState?.settings?.defaultThreshold ?? 0.8) * 100));
    $("#imp-interval").value = "";
    $("#imp-hunt-now").checked = true;
    $("#import-modal").hidden = false;
  }

  async function refreshAll() {
    const [state, providers] = await Promise.all([api("/api/state"), api("/api/providers")]);
    appState = state;
    magpieInfo = providers;
    renderHeader();
    renderKpis();
    renderSuggestedPools();
    renderRules();
    renderSettings();
  }

  async function refreshHistory() {
    const data = await api("/api/history?limit=100");
    renderHistory(data.items || []);
  }

  async function loadCatalog() {
    try {
      const data = await api("/api/catalog");
      catalogModels = data.models || [];
      renderCatalog();
    } catch {
      // 离线无参考库清单时仍允许手填模型名
    }
  }

  function connectEvents() {
    if (eventSource) eventSource.close();
    eventSource = new EventSource(`/api/events?key=${encodeURIComponent(token)}`);
    const refreshSoon = () => refreshAll().catch(() => {});
    eventSource.addEventListener("state:changed", refreshSoon);
    eventSource.addEventListener("hunt:start", () => refreshSoon());
    eventSource.addEventListener("hunt:probing", (ev) => {
      const d = JSON.parse(ev.data);
      liveProbe.set(d.ruleId, { candidateId: d.candidateId, sampleText: `${d.index + 1}/${d.total}` });
      renderRules();
    });
    eventSource.addEventListener("hunt:sample", (ev) => {
      const d = JSON.parse(ev.data);
      const cur = liveProbe.get(d.ruleId) || { candidateId: d.candidateId, sampleText: "" };
      cur.candidateId = d.candidateId;
      cur.sampleText = `样本#${d.sampleIndex + 1} ${d.count}/${d.expectedCount}`;
      liveProbe.set(d.ruleId, cur);
      renderRules();
    });
    eventSource.addEventListener("hunt:candidate", (ev) => {
      const d = JSON.parse(ev.data);
      if (d.status === "matched") toast(`命中 ${d.label} (${pct(d.probability)})，已单锁定并自动更新分组`, "ok");
      refreshSoon();
    });
    eventSource.addEventListener("hunt:complete", (ev) => {
      const d = JSON.parse(ev.data);
      liveProbe.delete(d.ruleId);
      toast(d.summary || "检测完成", d.status === "locked" ? "ok" : "error");
      refreshSoon();
      refreshHistory().catch(() => {});
    });
  }

  // 标签切换
  $$(".tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      $$(".tab").forEach((t) => {
        const active = t === btn;
        t.classList.toggle("active", active);
        t.setAttribute("aria-selected", String(active));
      });
      const tab = btn.dataset.tab;
      $("#tab-rules").hidden = tab !== "rules";
      $("#tab-history").hidden = tab !== "history";
      $("#tab-settings").hidden = tab !== "settings";
      if (tab === "history") refreshHistory().catch(() => {});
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
      toast(`已刷新，共发现 ${(magpieInfo.models || []).length} 个 Magpie 模型`, "ok");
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
          name: `${sp.expectedModel} 指纹优选`,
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
        await api(`/api/rules/${encodeURIComponent(ruleId)}/hunt`, { method: "POST", body: JSON.stringify({}) });
        toast(`已启动「${rule.name}」顺序指纹检测`);
        await refreshAll();
      } else if (act === "hunt-full") {
        await api(`/api/rules/${encodeURIComponent(ruleId)}/hunt`, {
          method: "POST",
          body: JSON.stringify({ forceFullScan: true }),
        });
        toast(`已启动「${rule.name}」全量重扫`);
        await refreshAll();
      } else if (act === "cancel") {
        await api(`/api/rules/${encodeURIComponent(ruleId)}/cancel`, { method: "POST", body: JSON.stringify({}) });
        toast("正在取消检测…");
      } else if (act === "edit") {
        openRuleModal(rule);
      } else if (act === "sync-group") {
        const res = await api(`/api/rules/${encodeURIComponent(ruleId)}/sync-group`, {
          method: "POST",
          body: JSON.stringify({}),
        });
        if (res.ok) {
          const actionText = res.sync?.cli?.action === "created" ? "已自动创建分组" : "已同步更新分组";
          toast(`${actionText}：${res.sync?.cli?.exposedModel || ""}`, "ok");
        } else {
          toast(`分组同步失败：${res.sync?.cli?.error || "请检查 magpie CLI"}`, "error");
        }
        await refreshAll();
      } else if (act === "delete") {
        if (!confirm(`确定删除优选池「${rule.name}」吗？`)) return;
        await api(`/api/rules/${encodeURIComponent(ruleId)}`, { method: "DELETE" });
        toast("已删除优选池", "ok");
        await refreshAll();
      } else if (act === "lock") {
        await api(`/api/rules/${encodeURIComponent(ruleId)}/lock`, {
          method: "POST",
          body: JSON.stringify({ candidateId: candId }),
        });
        toast("已手动单锁定并同步分组", "ok");
        await refreshAll();
      } else if (act === "unlock") {
        await api(`/api/rules/${encodeURIComponent(ruleId)}/lock`, {
          method: "POST",
          body: JSON.stringify({ candidateId: null }),
        });
        toast("已解除锁定", "ok");
        await refreshAll();
      } else if (act === "up" || act === "down") {
        const order = rule.candidates.map((c) => c.id);
        const idx = order.indexOf(candId);
        const swap = act === "up" ? idx - 1 : idx + 1;
        if (idx >= 0 && swap >= 0 && swap < order.length) {
          [order[idx], order[swap]] = [order[swap], order[idx]];
          await api(`/api/rules/${encodeURIComponent(ruleId)}/candidates/reorder`, {
            method: "POST",
            body: JSON.stringify({ order }),
          });
          await refreshAll();
        }
      }
    } catch (err) {
      toast(err.message, "error");
    }
  });

  // 弹窗交互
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
      magpieInfo = await api("/api/providers");
      renderExistingGroupsDatalist();
      renderProviderFilterOptions();
      renderModelPicker();
      toast(`已刷新模型列表（共 ${(magpieInfo.models || []).length} 个）`, "ok");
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
    const item = ev.target.closest(".cand-edit-item");
    if (!item) return;
    const idx = Number(item.dataset.cidx);
    const field = ev.target.dataset.field;
    if (!field || !draftCandidates[idx]) return;
    if (field === "enabled") draftCandidates[idx].enabled = ev.target.checked;
    else draftCandidates[idx][field] = ev.target.value;
  });

  $("#rf-candidates").addEventListener("input", (ev) => {
    const item = ev.target.closest(".cand-edit-item");
    if (!item) return;
    const idx = Number(item.dataset.cidx);
    const field = ev.target.dataset.field;
    if (!field || !draftCandidates[idx] || field === "enabled") return;
    draftCandidates[idx][field] = ev.target.value;
  });

  $("#rf-candidates").addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-cact]");
    const item = ev.target.closest(".cand-edit-item");
    if (!btn || !item) return;
    const idx = Number(item.dataset.cidx);
    const act = btn.dataset.cact;
    if (act === "rm") draftCandidates.splice(idx, 1);
    else if (act === "up" && idx > 0) [draftCandidates[idx], draftCandidates[idx - 1]] = [draftCandidates[idx - 1], draftCandidates[idx]];
    else if (act === "down" && idx < draftCandidates.length - 1) [draftCandidates[idx], draftCandidates[idx + 1]] = [draftCandidates[idx + 1], draftCandidates[idx]];
    renderModelPicker();
    renderDraftCandidates();
  });

  $("#rule-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (draftCandidates.length === 0) {
      toast("请至少勾选 1 个候选模型", "error");
      return;
    }
    const id = $("#rf-id").value.trim();
    const expectedModel = $("#rf-expected").value.trim();
    const syncGroupId = $("#rf-sync-group").value.trim().replace(/^group\//i, "");
    const name = $("#rf-name").value.trim() || `${expectedModel || syncGroupId || "模型"} 指纹优选`;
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
      candidates: draftCandidates,
      huntNow: !id && $("#rf-hunt-now").checked,
    };

    try {
      if (id) {
        const res = await api(`/api/rules/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(payload) });
        const gMsg = res.sync?.cli?.ok ? ` · 已同步 ${res.sync.cli.exposedModel}` : "";
        toast(`已更新优选池${gMsg}`, "ok");
      } else {
        const res = await api("/api/rules", { method: "POST", body: JSON.stringify(payload) });
        const gMsg = res.sync?.cli?.ok
          ? ` · ${res.sync.cli.action === "created" ? "已自动创建" : "已更新"} ${res.sync.cli.exposedModel}`
          : "";
        toast(`已创建优选池${gMsg}${res.huntStarted ? "，正在检测…" : ""}`, "ok");
      }
      $("#rule-modal").hidden = true;
      await refreshAll();
    } catch (err) {
      toast(err.message, "error");
    }
  });

  $("#imp-group").addEventListener("change", () => {
    const g = (magpieInfo.groups || []).find((x) => x.id === $("#imp-group").value);
    if (g?.members?.[0]?.model) $("#imp-expected").value = g.members[0].model;
  });

  $("#import-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const rawInt = $("#imp-interval").value;
    const checkIntervalMinutes = rawInt === "" ? null : Number(rawInt);
    try {
      await api("/api/rules/import-group", {
        method: "POST",
        body: JSON.stringify({
          groupId: $("#imp-group").value,
          expectedModel: $("#imp-expected").value.trim(),
          threshold: Number($("#imp-threshold").value) / 100,
          checkIntervalMinutes,
          huntNow: $("#imp-hunt-now").checked,
        }),
      });
      $("#import-modal").hidden = true;
      toast("已导入路由分组并启用单锁定同步", "ok");
      await refreshAll();
    } catch (err) {
      toast(err.message, "error");
    }
  });

  $("#settings-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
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
    try {
      await api("/api/settings", { method: "PUT", body: JSON.stringify(payload) });
      toast("设置已保存并更新质检调度", "ok");
      await refreshAll();
    } catch (err) {
      toast(err.message, "error");
    }
  });

  $("#btn-force-sync").addEventListener("click", async () => {
    try {
      const res = await api("/api/sync", { method: "POST", body: JSON.stringify({}) });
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
      toast(`初始化失败：${err.message}`, "error");
    });
})();
