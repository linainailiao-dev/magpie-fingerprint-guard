// 后台定时巡检调度器：支持间隔、随机抖动、活跃时段、每日上限，默认先复检当前锁定模型。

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

export function createScheduler({ store, hunter, log = () => {}, onTick = () => {} } = {}) {
  let timer = null;
  let running = false;
  let nextRunAt = null;

  function computeDelayMs(settings) {
    const baseMs = Math.max(1, Number(settings.intervalMinutes || 30)) * 60 * 1000;
    const jitterMs = Math.max(0, Number(settings.jitterMinutes || 0)) * 60 * 1000;
    const offset = jitterMs > 0 ? Math.floor(Math.random() * jitterMs) : 0;
    return baseMs + offset;
  }

  function scheduleNext() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const settings = store.getSettings();
    if (!settings.schedulerEnabled) {
      nextRunAt = null;
      return;
    }
    const delay = computeDelayMs(settings);
    nextRunAt = new Date(Date.now() + delay).toISOString();
    timer = setTimeout(() => {
      void tick();
    }, delay);
    if (typeof timer.unref === "function") timer.unref();
  }

  async function tick() {
    if (running) {
      scheduleNext();
      return;
    }
    const settings = store.getSettings();
    if (!settings.schedulerEnabled) {
      nextRunAt = null;
      return;
    }
    if (!isInActiveHours(settings.activeHours)) {
      log("info", "定时巡检跳过：不在活跃时段内");
      scheduleNext();
      return;
    }
    running = true;
    try {
      const rules = store.getRules().filter((r) => r.enabled && r.autoHuntOnScheduled && r.candidates.length > 0);
      onTick({ count: rules.length, at: new Date().toISOString() });
      for (const rule of rules) {
        if (store.getDailyProbes() >= settings.dailyCap) {
          log("info", `定时巡检已达今日上限 (${settings.dailyCap})，停止后续规则`);
          break;
        }
        try {
          const reason = rule.activeCandidateId && rule.recheckWinnerFirst ? "recheck" : "scheduled";
          await hunter.huntRule(rule.id, {
            reason,
            ignoreCooldown: false,
            ignoreDailyCap: false,
          });
        } catch (err) {
          log("warn", `规则「${rule.name}」定时巡检异常：${String(err?.message || err)}`);
        }
      }
    } finally {
      running = false;
      scheduleNext();
    }
  }

  return {
    start() {
      scheduleNext();
    },
    reschedule() {
      scheduleNext();
    },
    stop() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      nextRunAt = null;
    },
    status() {
      const settings = store.getSettings();
      return {
        enabled: Boolean(settings.schedulerEnabled),
        running,
        nextRunAt,
        intervalMinutes: settings.intervalMinutes,
        dailyCap: settings.dailyCap,
        dailyUsed: store.getDailyProbes(),
        activeHours: settings.activeHours,
      };
    },
    runNow: tick,
  };
}
