// 默认首个达标即停；全检则比较本轮所有达标候选的可见首字中位数。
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

    const candidateResults = [];
    let winner = null;
    let cancelled = false;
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

    try {
      for (let i = 0; i < ordered.length; i++) {
        if (abort.signal.aborted) {
          cancelled = true;
          break;
        }
        if (store.getRule(ruleId) !== rule || rule.activeUpdatedAt !== prevUpdatedAt) {
          cancelled = true;
          break;
        }
        const candidate = ordered[i];
        const prevState = rule.candidateStates?.[candidate.id] || null;
        const nowMs = Date.now();

        // 冷却中的候选（仅定时巡检且不是当前锁定模型时跳过）
        if (
          !ignoreCooldown &&
          candidate.id !== prevActiveId &&
          prevState?.cooldownUntil &&
          Date.parse(prevState.cooldownUntil) > nowMs
        ) {
          candidateResults.push({
            candidateId: candidate.id,
            label: candidate.label,
            route: routeOfCandidate(candidate),
            status: "skipped_cooldown",
            probability: prevState.probability ?? null,
            score: prevState.score ?? null,
            reason: `冷却中至 ${prevState.cooldownUntil}`,
          });
          emit("hunt:skip", {
            runId,
            ruleId,
            candidateId: candidate.id,
            label: candidate.label,
            index: i,
            reason: "cooldown",
          });
          continue;
        }

        // 每日探测上限（仅定时任务受限制）
        const settings = store.getSettings();
        if (!ignoreDailyCap && store.getDailyProbes() >= settings.dailyCap) {
          stoppedByCap = true;
          emit("hunt:cap", { runId, ruleId, dailyCap: settings.dailyCap });
          break;
        }

        let resolved;
        try {
          resolved = resolveCandidate(candidate, { configDir, store });
        } catch (err) {
          const msg = String(err?.message || err);
          const checkedAt = new Date().toISOString();
          const cooldownUntil =
            rule.cooldownMinutes > 0
              ? new Date(Date.now() + rule.cooldownMinutes * 60 * 1000).toISOString()
              : null;
          const entry = {
            candidateId: candidate.id,
            label: candidate.label,
            route: routeOfCandidate(candidate),
            status: "error",
            probability: null,
            score: null,
            topModel: null,
            topModelName: null,
            usedOutputs: 0,
            decision: "error",
            latencyMs: 0,
            ttftMs: null,
            error: msg,
            reason: `配置解析失败：${msg}`,
            checkedAt,
            cooldownUntil,
          };
          candidateResults.push(entry);
          emit("hunt:candidate", { runId, ruleId, index: i, total: ordered.length, ...entry });
          continue;
        }

        const needsBypass =
          resolved.viaGateway &&
          rule.rewriteEnabled &&
          (Boolean(resolved.accountUser) || rule.takeoverCandidates || triggerOverlaps(resolved.route, rule.triggers));

        emit("hunt:probing", {
          runId,
          ruleId,
          candidateId: candidate.id,
          label: candidate.label,
          route: resolved.route,
          viaGateway: resolved.viaGateway,
          index: i,
          total: ordered.length,
        });

        let probeRes;
        try {
          if (needsBypass && sync) {
            sync.setBypass(resolved.route, store.getRules(), (rule.timeoutSec + 30) * 1000);
            if (bypassWaitMs > 0) await sleep(bypassWaitMs);
          }

          if (abort.signal.aborted) {
            cancelled = true;
            break;
          }
          await store.incrementProbes(1);
          probesUsed += 1;

          probeRes = await detector.probe(resolved, {
            sampleCount: rule.sampleCount,
            parallel: rule.parallel,
            timeoutSec: rule.timeoutSec,
            strictSamples: rule.strictSamples,
            effort: rule.effort,
            serviceTier: rule.serviceTier,
            signal: abort.signal,
            onSample: (sampleIdx, sample) => {
              emit("hunt:sample", {
                runId,
                ruleId,
                candidateId: candidate.id,
                sampleIndex: sampleIdx,
                state: sample.state,
                count: sample.count,
                expectedCount: sample.expected_count,
                firstByteMs: sample.first_byte_ms,
                ttftMs: sample.ttft_ms ?? null,
                error: sample.error,
              });
            },
          });
        } catch (err) {
          probeRes = { error: String(err?.message || err), samples: [], analysis: null };
        } finally {
          if (needsBypass && sync) {
            sync.clearBypass(resolved.route, store.getRules());
          }
        }

        if (abort.signal.aborted) {
          cancelled = true;
          break;
        }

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

        entry.ttftMs = Number.isFinite(probeRes.ttftMs) && probeRes.ttftMs >= 0 ? probeRes.ttftMs : null;
        candidateResults.push(entry);

        emit("hunt:candidate", { runId, ruleId, index: i, total: ordered.length, ...entry });

        if (entry.status === "matched") {
          if (!winner || compareTtft(entry, winner) < 0) winner = entry;
          if (!forceFullScan) break;
        }
      }

      const finishedAt = new Date();
      let outcome;
      let summary = "";

      // 中途取消、定时额度不足或用户改了配置/手动锁定时，不能拿半轮结果更新路由。
      const latest = store.getRule(ruleId);
      const changed = latest !== rule || latest?.activeUpdatedAt !== prevUpdatedAt;
      cancelled = cancelled || abort.signal.aborted || changed;
      if (cancelled || stoppedByCap) {
        summary = changed
          ? "配置或锁定已更改，已放弃本轮结果"
          : stoppedByCap
            ? `已达今日探测上限（${store.getSettings().dailyCap} 次），保留当前状态`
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
          const matched = candidateResults.filter((r) => r.status === "matched").length;
          const speed = winner.ttftMs === null ? "无可用首字数据，按候选顺序" : `首字 ${winner.ttftMs} ms`;
          summary = `全检 ${ordered.length} 个，${matched} 个达标 · ${speed} · ${switched ? "锁定" : "继续使用"}「${winner.label}」(${pct})`;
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
        if (!r || changed) return null;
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
