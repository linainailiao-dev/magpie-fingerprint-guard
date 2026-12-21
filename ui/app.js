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
  let magpieInfo = { providers: [], groups: [], gatewayOnline: false, gatewayAddr: "127.0.0.1:3425" };
  let catalogModels = [];
  let draftCandidates = [];
  let liveProbe = new Map(); // ruleId -> { candidateId, sampleText }
  let eventSource = null;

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
      locked: { text: "已锁定达标", cls: "pill-ok" },
      hunting: { text: "逐个检测中…", cls: "pill-accent" },
      fallback: { text: "降级选用", cls: "pill-warn" },
      no_match: { text: "未达标", cls: "pill-bad" },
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
    return "保留原路由";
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
    $("#kpi-probes").textContent = `${appState?.usage?.probes || 0}/${appState?.usage?.dailyCap || 60}`;
    const mw = appState?.lastSync?.middleware;
    const syncEl = $("#kpi-sync");
    if (!mw) {
      syncEl.textContent = "待同步";
      syncEl.className = "";
    } else if (mw.ok) {
      syncEl.textContent = mw.skipped ? "已关闭" : "已热同步";
      syncEl.className = mw.skipped ? "" : "text-ok";
    } else {
      syncEl.textContent = "同步失败";
      syncEl.className = "";
    }
  }

  function renderRules() {
    const box = $("#rules-list");
    const rules = appState?.rules || [];
    const runningSet = new Set(appState?.runningRules || []);

    if (rules.length === 0) {
      box.innerHTML = `
        <div class="empty">
          <h3>还没有创建模型指纹优选池</h3>
          <p>例如你有 10 个 <code>gpt-6.3a</code> 候选供应商，把它们放进一个优选池，设定匹配度阈值 80%：检测时按顺序逐个探活，第一个达标即自动锁定切换。</p>
          <div class="btn-group">
            <button id="empty-import" class="btn btn-secondary" type="button">从路由分组一键导入</button>
            <button id="empty-create" class="btn btn-primary" type="button">新建优选池</button>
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

        const bannerCls = rule.status === "locked" ? "is-locked" : rule.status === "fallback" ? "is-fallback" : rule.status === "no_match" ? "is-no_match" : "";
        const bannerText = activeCand
          ? `当前锁定：<strong>${esc(activeCand.label)}</strong> (<code>${esc(rule.activeRoute)}</code>)${
              typeof rule.activeProbability === "number"
                ? ` · 匹配度 <strong>${pct(rule.activeProbability)}</strong><span class="meter ${barLow ? "is-low" : ""}"><span style="width:${barPct}%"></span></span>`
                : ""
            }`
          : esc(rule.lastSummary || "尚未锁定候选模型，点击「立即检测切换」开始按顺序探测。");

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
                  <div class="cand-sub"><code>${esc(route)}</code> · ${esc(c.api)} ${c.keyId ? `· ${esc(c.keyId)}` : ""}</div>
                </div>
                <div>${candStatusBadge(st, isProbing, probeInfo?.sampleText)}</div>
                <div class="cand-sub">耗时 ${esc(latency)}<br>样本 ${esc(st ? `${st.usedOutputs ?? 0}/${st.sampleCount ?? rule.sampleCount}` : "—")}</div>
                <div class="cand-sub" title="${esc(st?.reason || "")}">${esc(topInfo)}</div>
                <div class="cand-actions">
                  <button class="btn btn-ghost btn-xs" type="button" data-act="up" data-rule="${esc(rule.id)}" data-cand="${esc(c.id)}" ${idx === 0 ? "disabled" : ""} title="上移优先级">↑</button>
                  <button class="btn btn-ghost btn-xs" type="button" data-act="down" data-rule="${esc(rule.id)}" data-cand="${esc(c.id)}" ${idx === rule.candidates.length - 1 ? "disabled" : ""} title="下移优先级">↓</button>
                  <button class="btn btn-secondary btn-xs" type="button" data-act="lock" data-rule="${esc(rule.id)}" data-cand="${esc(c.id)}" ${isActive ? "disabled" : ""}>锁定</button>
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
                  <span>触发：<code>${esc((rule.triggers || []).join(", ") || "未设置")}</code></span>
                  <span>兜底：${fallbackLabel(rule.fallbackMode)}</span>
                  <span>候选数：${rule.candidates.length}</span>
                  <span>上次检测：${fmtTime(rule.lastHuntAt)}</span>
                </div>
              </div>
              <div class="btn-group">
                ${
                  isRunning
                    ? `<button class="btn btn-danger btn-sm" type="button" data-act="cancel" data-rule="${esc(rule.id)}">停止检测</button>`
                    : `<button class="btn btn-primary btn-sm" type="button" data-act="hunt" data-rule="${esc(rule.id)}">立即检测切换</button>
                       <button class="btn btn-secondary btn-sm" type="button" data-act="hunt-full" data-rule="${esc(rule.id)}" title="忽略冷却并从第 1 个重新开始">重扫</button>`
                }
                <button class="btn btn-secondary btn-sm" type="button" data-act="edit" data-rule="${esc(rule.id)}">编辑</button>
                ${
                  rule.activeCandidateId
                    ? `<button class="btn btn-ghost btn-sm" type="button" data-act="unlock" data-rule="${esc(rule.id)}">解锁</button>`
                    : ""
                }
                <button class="btn btn-ghost btn-sm" type="button" data-act="delete" data-rule="${esc(rule.id)}">删除</button>
              </div>
            </div>

            <div class="active-banner ${bannerCls}">
              <div>${bannerText}</div>
              <div class="muted">${esc(rule.lastSummary && activeCand ? rule.lastSummary : "")}</div>
            </div>

            <div class="cand-table">${candRows || '<div class="muted">暂无候选模型，请点击「编辑」添加。</div>'}</div>
          </article>
        `;
      })
      .join("");
  }

  function renderHistory(items = []) {
    const box = $("#history-list");
    if (!items.length) {
      box.innerHTML = `<div class="empty"><h3>暂无检测记录</h3><p>点击任一优选池的「立即检测切换」即可查看完整指纹比对与切换轨迹。</p></div>`;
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
            </div>`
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
                ? `<div class="cand-sub">路由切换：<code>${esc(item.switchedFrom || "原路由")}</code> → <code>${esc(item.switchedTo || "无")}</code></div>`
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

  function renderDraftCandidates() {
    const box = $("#rf-candidates");
    if (draftCandidates.length === 0) {
      box.innerHTML = `<div class="muted">还没有候选模型。点击右上角添加 Magpie 供应商或自定义端点。</div>`;
      return;
    }
    const provOptions = (selectedId) =>
      (magpieInfo.providers || [])
        .map(
          (p) =>
            `<option value="${esc(p.id)}" ${p.id === selectedId ? "selected" : ""}>${esc(p.name)} (${esc(p.id)})</option>`
        )
        .join("");

    box.innerHTML = draftCandidates
      .map((c, idx) => {
        const prov = (magpieInfo.providers || []).find((p) => p.id === c.providerId);
        const keyOpts = (prov?.keys || [])
          .map(
            (k) =>
              `<option value="${esc(k.id)}" ${k.id === c.keyId ? "selected" : ""}>${esc(k.name)} (${esc(k.hint)})</option>`
          )
          .join("");
        const modelDatalistId = `models-dl-${idx}`;
        const modelOpts = (prov?.models || [])
          .map((m) => `<option value="${esc(m.id)}">${esc(m.name || m.id)}</option>`)
          .join("");

        return `
          <div class="cand-edit-item" data-cidx="${idx}">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
              <strong>#${idx + 1} ${c.source === "manual" ? "自定义端点" : "Magpie 供应商"}</strong>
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
                <input type="text" data-field="label" value="${esc(c.label)}" placeholder="中转站 A">
              </label>
              ${
                c.source === "magpie"
                  ? `<label class="field">
                       <span>供应商</span>
                       <select data-field="providerId">
                         <option value="">请选择…</option>
                         ${provOptions(c.providerId)}
                       </select>
                     </label>
                     <label class="field">
                       <span>固定密钥 / 账号（可选）</span>
                       <select data-field="keyId">
                         <option value="">默认</option>
                         ${keyOpts}
                       </select>
                     </label>`
                  : `<label class="field">
                       <span>Base URL</span>
                       <input type="text" data-field="baseUrl" value="${esc(c.baseUrl)}" placeholder="https://api.example.com/v1">
                     </label>
                     <label class="field">
                       <span>API Key（仅写 secrets.json，留空保留）</span>
                       <input type="password" data-field="apiKey" value="${esc(c.apiKey || "")}" placeholder="${c.hasSecret ? "已保存密钥" : "sk-..."}" autocomplete="off">
                     </label>`
              }
              <label class="field">
                <span>模型 ID</span>
                <input type="text" data-field="model" list="${modelDatalistId}" value="${esc(c.model)}" placeholder="gpt-6.3a">
                <datalist id="${modelDatalistId}">${modelOpts}</datalist>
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
      })
      .join("");
  }

  function openRuleModal(rule = null) {
    $("#rule-modal-title").textContent = rule ? `编辑优选池 · ${rule.name}` : "新建优选池";
    $("#rf-id").value = rule?.id || "";
    $("#rf-name").value = rule?.name || "";
    $("#rf-expected").value = rule?.expectedModel || "";
    const thrPct = Math.round((rule?.threshold ?? appState?.settings?.defaultThreshold ?? 0.8) * 100);
    $("#rf-threshold").value = String(thrPct);
    $("#rf-threshold-label").textContent = `${thrPct}%`;
    $("#rf-match-mode").value = rule?.matchMode || "alias";
    $("#rf-triggers").value = (rule?.triggers || []).join(", ");
    $("#rf-aliases").value = (rule?.expectedAliases || []).filter((a) => a !== rule?.expectedModel).join(", ");
    $("#rf-sync-group").value = rule?.syncGroupId || "";
    $("#rf-fallback").value = rule?.fallbackMode || "keep_original";
    $("#rf-cooldown").value = rule?.cooldownMinutes ?? 10;
    $("#rf-samples").value = rule?.sampleCount ?? appState?.settings?.sampleCount ?? 3;
    $("#rf-enabled").checked = rule ? rule.enabled !== false : true;
    $("#rf-rewrite").checked = rule ? rule.rewriteEnabled !== false : true;
    $("#rf-restore").checked = rule ? rule.restoreModelName !== false : true;
    $("#rf-recheck-first").checked = rule ? rule.recheckWinnerFirst !== false : true;
    $("#rf-auto-sched").checked = rule ? rule.autoHuntOnScheduled !== false : true;

    draftCandidates = rule
      ? (rule.candidates || []).map((c) => ({ ...c, apiKey: "" }))
      : focusProvider
        ? [{ source: "magpie", label: focusProvider, providerId: focusProvider, keyId: "", model: "", api: "auto", enabled: true }]
        : [];
    renderDraftCandidates();
    $("#rule-modal").hidden = false;
  }

  function openImportModal() {
    const groups = magpieInfo.groups || [];
    if (groups.length === 0) {
      toast("未在 Magpie 中发现可导入的路由分组（可先在 Magpie 添加分组，或直接新建优选池）。", "error");
      return;
    }
    $("#imp-group").innerHTML = groups
      .map((g) => `<option value="${esc(g.id)}">${esc(g.name)} (${g.members.length} 个成员)</option>`)
      .join("");
    $("#imp-expected").value = groups[0].members[0]?.model || "";
    $("#imp-threshold").value = String(Math.round((appState?.settings?.defaultThreshold ?? 0.8) * 100));
    $("#import-modal").hidden = false;
  }

  async function refreshAll() {
    const [state, providers] = await Promise.all([api("/api/state"), api("/api/providers")]);
    appState = state;
    magpieInfo = providers;
    renderHeader();
    renderKpis();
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
      if (d.status === "matched") toast(`命中 ${d.label} (${pct(d.probability)})，已停止继续检测并准备切换`, "ok");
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

  // 事件绑定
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

  $("#btn-new-rule").addEventListener("click", () => openRuleModal(null));
  $("#btn-import-group").addEventListener("click", openImportModal);
  $("#btn-refresh-history").addEventListener("click", () => refreshHistory().catch((e) => toast(e.message, "error")));

  document.addEventListener("click", async (ev) => {
    const closer = ev.target.closest("[data-close]");
    if (closer) {
      document.getElementById(closer.dataset.close).hidden = true;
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
        toast("已手动锁定并同步切换", "ok");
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

  $("#rf-threshold").addEventListener("input", (ev) => {
    $("#rf-threshold-label").textContent = `${ev.target.value}%`;
  });

  $("#btn-add-magpie-cand").addEventListener("click", () => {
    const first = magpieInfo.providers?.[0];
    draftCandidates.push({
      source: "magpie",
      label: first ? `${first.name} #${draftCandidates.length + 1}` : `候选 #${draftCandidates.length + 1}`,
      providerId: first?.id || "",
      keyId: "",
      model: $("#rf-expected").value.trim() || first?.models?.[0]?.id || "",
      api: "auto",
      enabled: true,
    });
    renderDraftCandidates();
  });

  $("#btn-add-manual-cand").addEventListener("click", () => {
    draftCandidates.push({
      source: "manual",
      label: `自定义 #${draftCandidates.length + 1}`,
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
    if (field === "providerId") {
      draftCandidates[idx].keyId = "";
      renderDraftCandidates();
    }
  });

  $("#rf-candidates").addEventListener("input", (ev) => {
    const item = ev.target.closest(".cand-edit-item");
    if (!item) return;
    const idx = Number(item.dataset.cidx);
    const field = ev.target.dataset.field;
    if (!field || !draftCandidates[idx] || field === "enabled" || field === "providerId") return;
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
    renderDraftCandidates();
  });

  $("#rule-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const id = $("#rf-id").value.trim();
    const payload = {
      name: $("#rf-name").value.trim(),
      expectedModel: $("#rf-expected").value.trim(),
      expectedAliases: $("#rf-aliases").value.split(/[,，\n]+/).map((s) => s.trim()).filter(Boolean),
      matchMode: $("#rf-match-mode").value,
      threshold: Number($("#rf-threshold").value) / 100,
      triggers: $("#rf-triggers").value.split(/[,，\n]+/).map((s) => s.trim()).filter(Boolean),
      syncGroupId: $("#rf-sync-group").value.trim(),
      fallbackMode: $("#rf-fallback").value,
      cooldownMinutes: Number($("#rf-cooldown").value),
      sampleCount: Number($("#rf-samples").value),
      enabled: $("#rf-enabled").checked,
      rewriteEnabled: $("#rf-rewrite").checked,
      restoreModelName: $("#rf-restore").checked,
      recheckWinnerFirst: $("#rf-recheck-first").checked,
      autoHuntOnScheduled: $("#rf-auto-sched").checked,
      candidates: draftCandidates,
    };
    try {
      if (id) {
        await api(`/api/rules/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(payload) });
        toast("已更新优选池并同步中间件", "ok");
      } else {
        await api("/api/rules", { method: "POST", body: JSON.stringify(payload) });
        toast("已创建优选池并同步中间件", "ok");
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
    try {
      await api("/api/rules/import-group", {
        method: "POST",
        body: JSON.stringify({
          groupId: $("#imp-group").value,
          expectedModel: $("#imp-expected").value.trim(),
          threshold: Number($("#imp-threshold").value) / 100,
        }),
      });
      $("#import-modal").hidden = true;
      toast("已导入路由分组为优选池", "ok");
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
      toast("设置已保存并重新调度", "ok");
      await refreshAll();
    } catch (err) {
      toast(err.message, "error");
    }
  });

  $("#btn-force-sync").addEventListener("click", async () => {
    try {
      const res = await api("/api/sync", { method: "POST", body: JSON.stringify({}) });
      toast(res.sync?.middleware?.ok ? "已同步 guard.middleware.js" : `同步失败：${res.sync?.middleware?.error || ""}`, res.sync?.middleware?.ok ? "ok" : "error");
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
