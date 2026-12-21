// 默认首个达标即停；首字优选模式并发问候，再并发验证指纹。
// 只在本轮结束时提交候选状态和锁定，避免临时探测状态影响正在使用的路由。

import { compareTtft, formatPercent, evaluateMatch } from "./matcher.mjs";
import { resolveCandidate } from "./providers.mjs";
import { routeOfCandidate } from "./sync.mjs";
import { newId } from "./store.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function triggerOverlaps(route, triggers = []) {
  if (!route) return false;
  const r = route.toLowerCase();
  return triggers.some((t) => String(t).trim().toLowerCase() === r);
}

function buildProbeOrder(rule, { reason = "manual", forceFullScan = false } = {}) {
  const enabled = (Array.isArray(rule.candidates) ? rule.candidates : []).filter((c) => c.enabled);
  if (enabled.length === 0) return [];
  const activeIdx = rule.activeCandidateId ? enabled.findIndex((c) => c.id === rule.activeCandidateId) : -1;

  if ((reason === "recheck" || reason === "scheduled") && rule.recheckWinnerFirst && activeIdx >= 0 && !forceFullScan) {
    // 当前锁定候选放第一位；其余按其后的循环顺序排列，锁定模型若失效无缝接力下一家。
    return [...enabled.slice(activeIdx), ...enabled.slice(0, activeIdx)];
  }
  return enabled;
}

// 限制并发的是候选数，不是单个候选内部的指纹采样数。
const MODEL_CONCURRENCY = 10;

async function parallelModels(tasks, signal, work) {
  let cursor = 0;
  async function worker() {
    while (!signal.aborted && cursor < tasks.length) {
      await work(tasks[cursor++]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(tasks.length, MODEL_CONCURRENCY) }, worker));
}

function fingerprintResult({ candidate, resolved }, probeRes, rule) {
  const checkedAt = new Date().toISOString();
  const responseModel = probeRes.samples?.find((s) => s.response_model)?.response_model || null;

  let entry;
  if (!probeRes.analysis) {
    const cooldownUntil =
      rule.cooldownMinutes > 0
        ? new Date(Date.now() + rule.cooldownMinutes * 60 * 1000).toISOString()
        : null;
    entry = {
      candidateId: candidate.id,
      label: candidate.label,
      route: resolved.route,
      viaGateway: resolved.viaGateway,
      keyHint: resolved.keyHint,
      status: "error",
      probability: null,
      score: null,
      rank: null,
      topModel: null,
      topModelName: null,
      topProbability: null,
      top5: [],
      usedOutputs: probeRes.samples?.filter((s) => s.state === "complete" || s.state === "truncated").length || 0,
      sampleCount: rule.sampleCount,
      decision: "error",
      responseModel,
      latencyMs: probeRes.latencyMs || 0,
      error: probeRes.error || "探测失败",
      reason: `探测失败：${probeRes.error || "无有效响应"}`,
      checkedAt,
      cooldownUntil,
    };
  } else {
    const verdict = evaluateMatch(probeRes.analysis, rule);
    const status = verdict.matched ? "matched" : "mismatch";
    const cooldownUntil =
      !verdict.matched && rule.cooldownMinutes > 0
        ? new Date(Date.now() + rule.cooldownMinutes * 60 * 1000).toISOString()
        : null;
    entry = {
      candidateId: candidate.id,
      label: candidate.label,
      route: resolved.route,
      viaGateway: resolved.viaGateway,
      keyHint: resolved.keyHint,
      status,
      probability: verdict.probability,
      score: verdict.score,
      rank: verdict.rank,
      matchedModel: verdict.matchedModel,
      matchedDisplayName: verdict.matchedDisplayName,
      topModel: verdict.topModel,
      topModelName: verdict.topModelName,
      topProbability: verdict.topProbability,
      topFamily: verdict.topFamily,
      top5: verdict.top5,
      usedOutputs: verdict.usedOutputs,
      sampleCount: rule.sampleCount,
      decision: verdict.decision,
      probabilityStatus: verdict.probabilityStatus,
      modelLike: verdict.modelLike,
      responseModel,
      latencyMs: probeRes.latencyMs || 0,
      error: null,
      reason: verdict.reason,
      checkedAt,
      cooldownUntil,
    };
  }
  return entry;
}

export function createHunter({
  store,
  detector,
  sync,
  configDir,
  emit = () => {},
  bypassWaitMs = 1150,
  log = () => {},
} = {}) {
  const activeRuns = new Map(); // ruleId -> { abort, runId }

  function isRunning(ruleId) {
    return activeRuns.has(ruleId);
  }

  function runningIds() {
    return [...activeRuns.keys()];
  }

  function cancel(ruleId) {
    const run = activeRuns.get(ruleId);
    if (!run) return false;
    run.abort.abort();
    return true;
  }

  function chooseFallback(rule, candidateResults) {
    if (rule.fallbackMode === "best_candidate") {
      const scored = candidateResults.filter((r) => typeof r.probability === "number" && Number.isFinite(r.probability));
      scored.sort((a, b) => b.probability - a.probability);
      if (scored.length > 0) {
        return {
          candidateId: scored[0].candidateId,
          route: scored[0].route,
          probability: scored[0].probability,
          score: scored[0].score,
          status: "fallback",
          reason: `全部候选均未达到 ${formatPercent(rule.threshold)}，降级选用最高匹配 ${scored[0].label} (${formatPercent(scored[0].probability)})`,
        };
      }
      const ranked = candidateResults.filter((r) => typeof r.score === "number" && Number.isFinite(r.score));
      ranked.sort((a, b) => b.score - a.score);
      if (ranked.length > 0) {
        return {
          candidateId: ranked[0].candidateId,
          route: ranked[0].route,
          probability: null,
          score: ranked[0].score,
          status: "fallback",
          reason: `全部候选均未取得校准达标，降级选用评分最高候选 ${ranked[0].label}`,
        };
      }
    }
    if (rule.fallbackMode === "reject") {
      return {
        candidateId: null,
        route: null,
        probability: null,
        score: null,
        status: "no_match",
        reason: `全部候选均未达到 ${formatPercent(rule.threshold)}，严格模式已拦截后续请求 (503)`,
      };
    }
    return {
      candidateId: null,
      route: null,
      probability: null,
      score: null,
      status: "no_match",
      reason: `全部候选均未达到 ${formatPercent(rule.threshold)}，保留原路由（fail-open）并告警`,
    };
  }

  async function huntRule(ruleId, options = {}) {
    const rule = store.getRule(ruleId);
    if (!rule) throw new Error(`未找到规则：${ruleId}`);
    if (activeRuns.has(ruleId)) {
      return { busy: true, ruleId, runId: activeRuns.get(ruleId).runId };
    }

    const reason = options.reason || "manual";
    const forceFullScan = rule.selectionMode === "fastest_ttft" || options.forceFullScan === true;
    const selectionMode = forceFullScan ? "fastest_ttft" : "first_match";
    const ignoreCooldown = forceFullScan || (options.ignoreCooldown ?? (reason === "manual" || reason === "api"));
    const ignoreDailyCap = options.ignoreDailyCap ?? (reason === "manual" || reason === "api");

    const runId = newId("run");
    const abort = new AbortController();
    activeRuns.set(ruleId, { abort, runId });

    const startedAt = new Date();
    const prevActiveId = rule.activeCandidateId;
    const prevActiveRoute = rule.activeRoute;
    const prevUpdatedAt = rule.activeUpdatedAt;
    const ordered = buildProbeOrder(rule, { reason, forceFullScan });

    let winner = null;
    let stoppedByCap = false;
    let probesUsed = 0;

    emit("hunt:start", {
      runId,
      ruleId,
      ruleName: rule.name,
      expectedModel: rule.expectedModel,
      threshold: rule.threshold,
      selectionMode,
      effort: rule.effort,
      reason,
      totalCandidates: ordered.length,
      startedAt: startedAt.toISOString(),
    });

    let greetingsUsed = 0;
    const interrupted = () => abort.signal.aborted || store.getRule(ruleId) !== rule || rule.activeUpdatedAt !== prevUpdatedAt;
    const commonOptions = { timeoutSec: rule.timeoutSec, effort: rule.effort, serviceTier: rule.serviceTier };
    const baseEvent = { runId, ruleId, total: ordered.length };
    const results = new Map();

    function publish(task, entry) {
      results.set(task.index, entry);
      emit("hunt:candidate", { ...baseEvent, index: task.index, ...entry });
    }

    function initialEntry(task, status, message) {
      const { candidate, ttftMs } = task;
      return {
        candidateId: candidate.id, label: candidate.label, route: routeOfCandidate(candidate),
        probability: null, score: null, ttftMs, status, reason: message,
        error: status === "error" ? message : null, checkedAt: new Date().toISOString(),
        cooldownUntil: status === "error" && rule.cooldownMinutes > 0
          ? new Date(Date.now() + rule.cooldownMinutes * 60000).toISOString() : null,
      };
    }

    function prepare(candidate, index) {
      const task = { candidate, index, ttftMs: null };
      try {
        task.resolved = resolveCandidate(candidate, { configDir, store });
        return task;
      } catch (err) {
        publish(task, initialEntry(task, "error", `配置解析失败：${err?.message || err}`));
        return null;
      }
    }

    // 同一路由下的多个订阅账号共享一次热更新，整组结束才清理。
    async function withTargets(tasks, run) {
      if (!tasks.length || interrupted()) return;
      const routes = new Set();
      try {
        for (const { resolved } of tasks) {
          if (!sync || !resolved.viaGateway || !rule.rewriteEnabled || routes.has(resolved.route)) continue;
          if (resolved.accountUser || rule.takeoverCandidates || triggerOverlaps(resolved.route, rule.triggers)) {
            routes.add(resolved.route);
            sync.setBypass(resolved.route, store.getRules(), (rule.timeoutSec + 30) * 1000);
          }
        }
        if (routes.size && bypassWaitMs > 0) await sleep(bypassWaitMs);
        if (interrupted()) return;
        // 每候选每轮只计一次，包括问候和该候选后续的指纹采样。
        if (await store.incrementProbes(tasks.length, new Date(), !ignoreDailyCap) === null) {
          stoppedByCap = true;
          emit("hunt:cap", { runId, ruleId, dailyCap: store.getSettings().dailyCap });
          return;
        }
        if (!interrupted()) await run();
      } finally {
        for (const route of routes) sync.clearBypass(route, store.getRules());
      }
    }

    function probing(task, phase) {
      const { candidate, resolved, index, ttftMs } = task;
      emit("hunt:probing", {
        ...baseEvent, index, phase, ttftMs, candidateId: candidate.id, label: candidate.label,
        route: resolved.route, viaGateway: resolved.viaGateway,
      });
    }

    async function greet(task) {
      if (interrupted()) return;
      probing(task, "greeting");
      greetingsUsed++;
      try {
        const speed = await detector.measureGreeting(task.resolved, { ...commonOptions, signal: abort.signal });
        if (interrupted()) return;
        if (speed.error) throw new Error(speed.error);
        if (Number.isFinite(speed.ttftMs) && speed.ttftMs >= 0) task.ttftMs = speed.ttftMs;
        emit("hunt:speed", { ...baseEvent, candidateId: task.candidate.id, ttftMs: task.ttftMs });
      } catch (err) {
        if (!interrupted()) publish(task, initialEntry(task, "error", `问候测速失败：${err?.message || err}`));
      }
    }

    async function verify(task, signal) {
      if (signal.aborted || interrupted()) return;
      probing(task, "fingerprint");
      probesUsed++;
      let probeRes;
      const lastProgress = [];
      try {
        probeRes = await detector.probe(task.resolved, {
          ...commonOptions, signal, sampleCount: rule.sampleCount, parallel: rule.parallel, strictSamples: rule.strictSamples,
          onSample: (sampleIdx, sample) => {
            if (signal.aborted) return;
            const now = Date.now();
            if (sample.state === "streaming" && now - (lastProgress[sampleIdx] || 0) < 120) return;
            lastProgress[sampleIdx] = now;
            emit("hunt:sample", {
              runId, ruleId, candidateId: task.candidate.id, sampleIndex: sampleIdx,
              sampleCount: rule.sampleCount,
              state: sample.state, count: sample.count, expectedCount: sample.expected_count,
              firstByteMs: sample.first_byte_ms, ttftMs: sample.ttft_ms ?? null, error: sample.error,
            });
          },
        });
      } catch (err) {
        probeRes = { error: String(err?.message || err), samples: [], analysis: null };
      }
      if (signal.aborted || interrupted()) return;
      const entry = fingerprintResult(task, probeRes, rule);
      // 比速时仅使用问候首字，绝不拿数字采样的响应时长填补缺失值。
      entry.ttftMs = forceFullScan ? task.ttftMs : probeRes.ttftMs ?? null;
      publish(task, entry);
      return entry;
    }

    async function race(tasks) {
      await parallelModels(tasks, abort.signal, greet);
      if (interrupted()) return;
      const ranked = tasks.filter((task) => !results.has(task.index)).sort(compareTtft);
      const done = new AbortController();
      const signal = AbortSignal.any([abort.signal, done.signal]);
      // 所有指纹请求并发启动。只按首字排名裁决，不按完整指纹返回顺序抢锁。
      let next = 0;
      await parallelModels(ranked, signal, async (task) => {
        // 每个候选独立的子信号，避免 30 个样本同时向同一信号添加监听器。
        await verify(task, AbortSignal.any([abort.signal, done.signal]));
        if (signal.aborted || interrupted()) return;
        while (next < ranked.length) {
          const entry = results.get(ranked[next].index);
          if (!entry) return; // 更快的候选尚未完成验证。
          if (entry.status === "matched") {
            winner = entry;
            done.abort(); // 结束较慢任务，不取消这一轮最终提交。
            return;
          }
          next++;
        }
      });
      if (winner) {
        for (const task of ranked) {
          if (!results.has(task.index)) publish(task, initialEntry(task, "speed_only", "更快候选已达标，停止指纹验证"));
        }
      }
    }

    try {
      if (forceFullScan) {
        const tasks = ordered.map(prepare).filter(Boolean);
        await withTargets(tasks, () => race(tasks));
      } else {
        // 省额度模式保持顺序检测，不额外发问候请求。
        for (const [index, candidate] of ordered.entries()) {
          if (interrupted() || winner || stoppedByCap) break;
          const previous = rule.candidateStates?.[candidate.id];
          if (!ignoreCooldown && candidate.id !== prevActiveId && Date.parse(previous?.cooldownUntil) > Date.now()) {
            results.set(index, { ...previous, status: "skipped_cooldown", reason: `冷却中至 ${previous.cooldownUntil}` });
            emit("hunt:skip", { runId, ruleId, candidateId: candidate.id, label: candidate.label, index, reason: "cooldown" });
            continue;
          }
          const task = prepare(candidate, index);
          if (!task) continue;
          await withTargets([task], async () => {
            const entry = await verify(task, abort.signal);
            if (entry?.status === "matched") winner = entry;
          });
        }
      }
      const candidateResults = ordered.map((_, index) => results.get(index)).filter(Boolean);
      const finishedAt = new Date();
      let outcome;
      let summary = "";

      // 中途取消、定时额度不足或用户改了配置/手动锁定时，不能拿半轮结果更新路由。
      const latest = store.getRule(ruleId);
      const changed = latest !== rule || latest?.activeUpdatedAt !== prevUpdatedAt;
      const cancelled = abort.signal.aborted || changed;
      if (cancelled || stoppedByCap) {
        summary = changed
          ? "配置或锁定已更改，已放弃本轮结果"
          : stoppedByCap
            ? `今日剩余定时探测额度不足（上限 ${store.getSettings().dailyCap} 个候选），保留当前状态`
            : `已取消本次检测（已探测 ${probesUsed} 个候选）`;
        outcome = {
          candidateId: latest?.activeCandidateId ?? null,
          route: latest?.activeRoute ?? null,
          status: latest?.status || "idle",
          reason: summary,
          keepPrevious: true,
        };
      } else if (winner) {
        const switched = winner.candidateId !== prevActiveId;
        const pct = formatPercent(winner.probability);
        if (forceFullScan) {
          const speed = winner.ttftMs === null ? "无可用首字数据，按候选顺序" : `首字 ${winner.ttftMs} ms`;
          summary = `并发问候 ${greetingsUsed} 个，发起指纹 ${probesUsed} 个 · ${speed} · ${switched ? "锁定" : "继续使用"}「${winner.label}」(${pct})`;
        } else {
          summary = switched
            ? `已切换锁定「${winner.label}」(${winner.route}) · 匹配度 ${pct}（探测 ${probesUsed}/${ordered.length} 个候选即命中）`
            : `复检通过「${winner.label}」(${winner.route}) · 匹配度 ${pct}，继续使用`;
        }
        outcome = {
          candidateId: winner.candidateId,
          route: winner.route,
          probability: winner.probability,
          score: winner.score,
          status: "locked",
          reason: summary,
          keepPrevious: false,
        };
      } else if (ordered.length === 0) {
        summary = "规则下没有启用的候选模型";
        outcome = {
          candidateId: null,
          route: null,
          probability: null,
          score: null,
          status: "idle",
          reason: summary,
          keepPrevious: false,
        };
      } else {
        const fb = chooseFallback(store.getRule(ruleId) || rule, candidateResults);
        summary = fb.reason;
        outcome = { ...fb, keepPrevious: false };
      }

      const updatedRule = await store.mutate((s) => {
        const r = s.rules.find((x) => x.id === ruleId);
        if (!r || changed || r !== rule || r.activeUpdatedAt !== prevUpdatedAt) return null;
        r.lastHuntAt = finishedAt.toISOString();
        r.lastSummary = summary;
        r.status = outcome.status;
        if (!outcome.keepPrevious) {
          for (const entry of candidateResults) {
            if (entry.status !== "skipped_cooldown") r.candidateStates[entry.candidateId] = entry;
          }
          r.activeCandidateId = outcome.candidateId;
          r.activeRoute = outcome.route;
          r.activeProbability = outcome.probability ?? null;
          r.activeScore = outcome.score ?? null;
          r.activeReason = outcome.reason;
          r.activeUpdatedAt = finishedAt.toISOString();
        }
        return r;
      });

      let syncResult = null;
      if (updatedRule && sync && !outcome.keepPrevious) {
        syncResult = await sync.syncAll(store, { changedRule: updatedRule });
      }

      const historyEntry = {
        id: runId,
        ruleId,
        ruleName: rule.name,
        expectedModel: rule.expectedModel,
        threshold: rule.threshold,
        selectionMode,
        effort: rule.effort,
        reason,
        startedAt: startedAt.toISOString(),
        finishedAt: finishedAt.toISOString(),
        durationMs: finishedAt.getTime() - startedAt.getTime(),
        totalCandidates: ordered.length,
        greetingsUsed,
        probesUsed,
        cancelled,
        stoppedByCap,
        switchedFrom: prevActiveRoute || null,
        switchedTo: outcome.route || null,
        switched: Boolean(!outcome.keepPrevious && outcome.candidateId !== prevActiveId),
        status: outcome.status,
        summary,
        results: candidateResults,
      };
      await store.addHistory(historyEntry);

      log("info", `[${rule.name}] ${summary}`);
      emit("hunt:complete", { ...historyEntry, sync: syncResult });
      return historyEntry;
    } finally {
      activeRuns.delete(ruleId);
    }
  }

  return {
    huntRule,
    cancel,
    isRunning,
    runningIds,
  };
}
