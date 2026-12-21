// 后台定时质检调度器：
//   - 支持每个优选池独立设定质检周期（checkIntervalMinutes：null 跟随全局、0 仅手动、1~10080 分钟）
//   - 支持随机抖动、活跃时段、每日探测上限
//   - 定时质检默认先复检当前单锁定模型，仍达标则只测 1 次省额度；失效则自动顺位检测并更新分组

const MAX_TIMEOUT_MS = 2_147_483_647;

function parseMinutes(clock) {
  const m = /^(\d{2}):(\d{2})$/.exec(String(clock || ""));
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

export function isInActiveHours(activeHours, now = new Date()) {
  if (!activeHours?.enabled) return true;
  const start = parseMinutes(activeHours.start);
  const end = parseMinutes(activeHours.end);
  if (start === null || end === null) return true;
  const cur = now.getHours() * 60 + now.getMinutes();
  if (start <= end) return cur >= start && cur <= end;
  // 跨午夜时段（如 22:00 ~ 08:00）
  return cur >= start || cur <= end;
}

export function effectiveIntervalMinutes(rule, settings) {
  if (!rule || !rule.enabled || !rule.autoHuntOnScheduled) return null;
  if (!Array.isArray(rule.candidates) || rule.candidates.length === 0) return null;
  if (rule.checkIntervalMinutes === 0) return null;
  if (typeof rule.checkIntervalMinutes === "number" && Number.isFinite(rule.checkIntervalMinutes) && rule.checkIntervalMinutes > 0) {
    return Math.round(rule.checkIntervalMinutes);
  }
  return Math.max(1, Math.round(Number(settings?.intervalMinutes || 30)));
}

export function createScheduler({
  store,
  hunter,
  log = () => {},
  onTick = () => {},
  nowFn = () => Date.now(),
  randomFn = Math.random,
} = {}) {
  let timer = null;
  let running = false;
  let started = false;
  let nextRunAt = null;
  const dueMap = new Map(); // ruleId -> dueTimestampMs
  const intervalMap = new Map(); // ruleId -> effectiveIntervalMinutes

  function computeJitterMs(intervalMs, settings) {
    const raw = Math.max(0, Number(settings?.jitterMinutes || 0)) * 60 * 1000;
    const capped = Math.min(raw, Math.floor(intervalMs * 0.25));
    return capped > 0 ? Math.floor(randomFn() * capped) : 0;
  }

  function armTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const settings = store.getSettings();
    if (!settings.schedulerEnabled || dueMap.size === 0) {
      nextRunAt = null;
      return;
    }
    let earliest = Infinity;
    for (const due of dueMap.values()) {
      if (due < earliest) earliest = due;
    }
    if (!Number.isFinite(earliest)) {
      nextRunAt = null;
      return;
    }
    nextRunAt = new Date(earliest).toISOString();
    if (!started) return;
    const delay = Math.max(250, Math.min(MAX_TIMEOUT_MS, earliest - nowFn()));
    timer = setTimeout(() => {
      void tick();
    }, delay);
    if (typeof timer.unref === "function") timer.unref();
  }

  function syncSchedules({ resetRuleId = null, resetAll = false } = {}) {
    const settings = store.getSettings();
    if (!settings.schedulerEnabled) {
      dueMap.clear();
      intervalMap.clear();
      armTimer();
      return;
    }
    const now = nowFn();
    const rules = store.getRules();
    const liveIds = new Set();

    for (const rule of rules) {
      const intervalMin = effectiveIntervalMinutes(rule, settings);
      if (intervalMin === null) continue;
      liveIds.add(rule.id);
      const prevInterval = intervalMap.get(rule.id);
      const needsCompute =
        resetAll ||
        resetRuleId === rule.id ||
        !dueMap.has(rule.id) ||
        prevInterval !== intervalMin;

      if (needsCompute) {
        const intervalMs = intervalMin * 60 * 1000;
        const jitter = computeJitterMs(intervalMs, settings);
        const lastMs = rule.lastHuntAt ? Date.parse(rule.lastHuntAt) : NaN;
        let dueAt;
        if (Number.isFinite(lastMs) && lastMs + intervalMs > now) {
          dueAt = lastMs + intervalMs + jitter;
        } else {
          dueAt = now + intervalMs + jitter;
        }
        dueMap.set(rule.id, dueAt);
        intervalMap.set(rule.id, intervalMin);
      }
    }

    for (const id of [...dueMap.keys()]) {
      if (!liveIds.has(id)) {
        dueMap.delete(id);
        intervalMap.delete(id);
      }
    }

    armTimer();
  }

  async function tick({ forceAll = false } = {}) {
    if (running) {
      armTimer();
      return;
    }
    const settings = store.getSettings();
    if (!settings.schedulerEnabled && !forceAll) {
      dueMap.clear();
      intervalMap.clear();
      armTimer();
      return;
    }

    const now = nowFn();
    if (!forceAll && !isInActiveHours(settings.activeHours, new Date(now))) {
      log("info", "定时质检跳过：不在活跃时段内");
      // 将已到期的规则顺延到下一轮检查（10 分钟后再评估活跃时段）
      for (const [ruleId, dueAt] of dueMap.entries()) {
        if (dueAt <= now + 500) {
          dueMap.set(ruleId, now + 10 * 60 * 1000);
        }
      }
      armTimer();
      return;
    }

    const rules = store.getRules();
    const dueRules = rules.filter((r) => {
      const intervalMin = effectiveIntervalMinutes(r, settings);
      if (intervalMin === null) return false;
      if (forceAll) return true;
      const dueAt = dueMap.get(r.id);
      return typeof dueAt === "number" && dueAt <= now + 1000;
    });

    if (dueRules.length === 0) {
      syncSchedules();
      return;
    }

    running = true;
    try {
      onTick({ count: dueRules.length, ruleIds: dueRules.map((r) => r.id), at: new Date(now).toISOString() });
      for (const rule of dueRules) {
        const intervalMin = effectiveIntervalMinutes(rule, settings);
        if (store.getDailyProbes() >= settings.dailyCap) {
          log("info", `定时质检已达今日上限 (${settings.dailyCap})，暂停后续规则`);
          if (intervalMin) {
            const intervalMs = intervalMin * 60 * 1000;
            dueMap.set(rule.id, nowFn() + intervalMs + computeJitterMs(intervalMs, settings));
          }
          continue;
        }
        try {
          const reason = rule.selectionMode !== "fastest_ttft" && rule.activeCandidateId && rule.recheckWinnerFirst ? "recheck" : "scheduled";
          await hunter.huntRule(rule.id, {
            reason,
            ignoreCooldown: false,
            ignoreDailyCap: false,
          });
        } catch (err) {
          log("warn", `规则「${rule.name}」定时质检异常：${String(err?.message || err)}`);
        } finally {
          if (intervalMin) {
            const intervalMs = intervalMin * 60 * 1000;
            dueMap.set(rule.id, nowFn() + intervalMs + computeJitterMs(intervalMs, settings));
            intervalMap.set(rule.id, intervalMin);
          }
        }
      }
    } finally {
      running = false;
      syncSchedules();
    }
  }

  return {
    start() {
      started = true;
      syncSchedules({ resetAll: true });
    },
    reschedule(ruleId = null) {
      if (ruleId) syncSchedules({ resetRuleId: ruleId });
      else syncSchedules();
    },
    stop() {
      started = false;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      nextRunAt = null;
    },
    status() {
      const settings = store.getSettings();
      const nextByRule = {};
      for (const [ruleId, dueAt] of dueMap.entries()) {
        nextByRule[ruleId] = new Date(dueAt).toISOString();
      }
      return {
        enabled: Boolean(settings.schedulerEnabled),
        running,
        nextRunAt,
        nextByRule,
        intervalMinutes: settings.intervalMinutes,
        dailyCap: settings.dailyCap,
        dailyUsed: store.getDailyProbes(),
        activeHours: settings.activeHours,
      };
    },
    runNow() {
      return tick({ forceAll: true });
    },
    runDue() {
      return tick({ forceAll: false });
    },
  };
}
