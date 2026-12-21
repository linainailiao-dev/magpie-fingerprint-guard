// Magpie 网关中间件（运行于 moejs，纯 ES2020，无 node:* / fetch / 定时器依赖）。
// 下方状态标记块由 Bun 宿主服务（lib/sync.mjs）原子更新，触发 Magpie 在 1 秒内热重载。
// 支持：
//   - onRequest: 将触发模型（如 group/gpt-6.3a 或 gpt-6.3a）秒切到已达标（默认 ≥80%）的锁定模型；严格模式下无达标则返回 503
//   - onAccount: 跳过指纹未达标 / 失败的订阅账号
//   - onEvent / onResponse: 可选还原客户端请求的模型名，避免破坏 Claude Code 等客户端的上下文识别
//   - strategies["fingerprint-hunt"]: 路由分组策略，优先已通过指纹验证的席位，后置未达标席位

/*__GUARD_STATE_BEGIN__*/
const GUARD_STATE = {
  "updatedAt": "2026-12-21T00:00:00.000Z",
  "rules": [],
  "bypasses": []
};
/*__GUARD_STATE_END__*/

function nowMs() {
  return Date.now();
}

function norm(value) {
  return String(value || "").trim().toLowerCase();
}

function isBypassed(model) {
  const target = norm(model);
  if (!target) return false;
  const list = GUARD_STATE && Array.isArray(GUARD_STATE.bypasses) ? GUARD_STATE.bypasses : [];
  const t = nowMs();
  for (let i = 0; i < list.length; i++) {
    const b = list[i];
    if (b && norm(b.model) === target && Number(b.expiresAt) > t) return true;
  }
  return false;
}

function findRuleForModel(model) {
  const target = norm(model);
  if (!target) return null;
  const rules = GUARD_STATE && Array.isArray(GUARD_STATE.rules) ? GUARD_STATE.rules : [];
  for (let i = 0; i < rules.length; i++) {
    const r = rules[i];
    if (!r || !r.enabled) continue;
    const triggers = Array.isArray(r.triggers) ? r.triggers : [];
    for (let j = 0; j < triggers.length; j++) {
      if (norm(triggers[j]) === target) return r;
    }
  }
  return null;
}

function findRuleForPool(pool) {
  const target = norm(pool);
  if (!target) return null;
  const rules = GUARD_STATE && Array.isArray(GUARD_STATE.rules) ? GUARD_STATE.rules : [];
  for (let i = 0; i < rules.length; i++) {
    const r = rules[i];
    if (!r || !r.enabled) continue;
    if (r.syncGroupId && (norm(r.syncGroupId) === target || norm("group/" + r.syncGroupId) === target)) {
      return r;
    }
    const triggers = Array.isArray(r.triggers) ? r.triggers : [];
    for (let j = 0; j < triggers.length; j++) {
      const trig = norm(triggers[j]);
      if (trig === target || trig === "group/" + target) return r;
    }
    if (r.expectedModel && norm(r.expectedModel) === target) return r;
  }
  return null;
}

function listHas(list, value) {
  if (!Array.isArray(list) || !value) return false;
  const target = norm(value);
  for (let i = 0; i < list.length; i++) {
    if (norm(list[i]) === target) return true;
  }
  return false;
}

// 仅在用户明确启用时为分组请求补默认值；已有的客户端思考配置优先。
function applyDefaultEffort(body, ctx, effort) {
  if (!effort || body.reasoning_effort != null || (body.reasoning && body.reasoning.effort != null) ||
      body.thinking != null || (body.output_config && body.output_config.effort != null)) return false;

  if (Array.isArray(body.contents)) {
    if (body.generation_config || (body.generationConfig && (body.generationConfig.thinkingConfig || body.generationConfig.thinking_config))) return false;
    if (!body.generationConfig) body.generationConfig = {};
    body.generationConfig.thinkingConfig = effort === "none" ? { thinkingBudget: 0 } : { thinkingLevel: effort.toUpperCase() };
  } else if (body.input !== undefined || body.previous_response_id) {
    if (!body.reasoning) body.reasoning = {};
    body.reasoning.effort = effort;
  } else if (Array.isArray(body.messages)) {
    const protocol = norm(ctx && [ctx.path, ctx.api, ctx.format, ctx.protocol].join(" "));
    if (/anthropic|messages/.test(protocol) || body.system !== undefined || body.anthropic_version) {
      body.thinking = { type: effort === "none" ? "disabled" : "adaptive" };
      if (effort !== "none") {
        if (!body.output_config) body.output_config = {};
        body.output_config.effort = effort;
      }
    } else {
      body.reasoning_effort = effort;
    }
  } else {
    return false;
  }
  return true;
}

export function onRequest(body, ctx) {
  if (!body || typeof body !== "object") return;
  const model = typeof body.model === "string" ? body.model : ctx && typeof ctx.model === "string" ? ctx.model : "";
  if (!model || isBypassed(model)) return;

  const rule = findRuleForModel(model);
  if (!rule || rule.rewriteEnabled === false) return;

  if ((rule.status === "locked" || rule.status === "fallback") && rule.targetRoute) {
    const applied = applyDefaultEffort(body, ctx, rule.requestEffort);
    if (norm(model) === norm(rule.targetRoute)) return applied ? body : undefined;
    ctx.state.asked = model;
    ctx.state.restore = rule.restoreModelName !== false;
    ctx.state.ruleId = rule.id;
    body.model = rule.targetRoute;
    return body;
  }

  if (rule.status === "no_match" && rule.fallbackMode === "reject") {
    const pct = Math.round(Number(rule.threshold || 0.8) * 100);
    return ctx.reject(
      503,
      `模型指纹检测未通过：规则「${rule.name || rule.expectedModel}」下无匹配度 ≥${pct}% 的候选模型`
    );
  }
}

export function onAccount(account, ctx) {
  if (!account || typeof account !== "object") return;
  const route = (account.provider ? account.provider + "/" : "") + (account.model || "");
  if (isBypassed(route)) return;

  const rules = GUARD_STATE && Array.isArray(GUARD_STATE.rules) ? GUARD_STATE.rules : [];
  for (let i = 0; i < rules.length; i++) {
    const r = rules[i];
    if (!r || !r.enabled) continue;
    const touchesRule =
      listHas(r.triggers, route) ||
      listHas(r.triggers, ctx && ctx.model) ||
      listHas(r.rejectedRoutes, route) ||
      listHas(r.preferredRoutes, route);
    if (!touchesRule) continue;
    if (r.status === "locked" && r.targetAccount && account.name && norm(account.name) !== norm(r.targetAccount)) {
      return { skip: true };
    }
    if (account.name && listHas(r.rejectedAccounts, account.name)) {
      return { skip: true };
    }
    if (listHas(r.rejectedRoutes, route) && norm(route) !== norm(r.targetRoute)) {
      return { skip: true };
    }
  }
}

export function onEvent(ev, ctx) {
  const asked = ctx && ctx.state ? ctx.state.asked : "";
  if (!asked || !ctx.state.restore || !ev || typeof ev !== "object") return;
  if (ev.type === "message_start" && ev.message && typeof ev.message.model === "string") {
    ev.message.model = asked;
    return ev;
  }
  if (typeof ev.model === "string" && ev.model !== asked) {
    ev.model = asked;
    return ev;
  }
  if (ev.response && typeof ev.response.model === "string" && ev.response.model !== asked) {
    ev.response.model = asked;
    return ev;
  }
  if (typeof ev.modelVersion === "string" && ev.modelVersion !== asked) {
    ev.modelVersion = asked;
    return ev;
  }
}

export function onResponse(body, ctx) {
  const asked = ctx && ctx.state ? ctx.state.asked : "";
  if (!asked || !ctx.state.restore || !body || typeof body !== "object") return;
  if (typeof ctx.status === "number" && ctx.status >= 400) return;
  if (typeof body.model === "string" && body.model !== asked) {
    body.model = asked;
    return body;
  }
  if (body.response && typeof body.response.model === "string" && body.response.model !== asked) {
    body.response.model = asked;
    return body;
  }
  if (typeof body.modelVersion === "string" && body.modelVersion !== asked) {
    body.modelVersion = asked;
    return body;
  }
}

function keyMatchesRoute(seatKey, routeOrName) {
  const k = norm(seatKey);
  const target = norm(routeOrName);
  if (!k || !target) return false;
  if (k === target) return true;
  if (k.startsWith(target + "#")) return true;
  if (k.endsWith("#" + target)) return true;
  if (k.includes("/" + target)) return true;
  return false;
}

export const strategies = {
  "fingerprint-hunt": function (pool, seats) {
    if (!Array.isArray(seats)) return [];
    const indices = [];
    for (let i = 0; i < seats.length; i++) indices.push(i);
    if (seats.length <= 1) return indices;

    const rule = findRuleForPool(pool);
    if (!rule) return indices;

    const rankOf = (seat) => {
      const key = seat && typeof seat.key === "string" ? seat.key : "";
      let tier = 2; // 默认：未测/中性
      if (rule.targetRoute && keyMatchesRoute(key, rule.targetRoute)) {
        tier = 0;
      } else if (rule.targetAccount && keyMatchesRoute(key, rule.targetAccount)) {
        tier = 0;
      } else if (Array.isArray(rule.preferredRoutes) && rule.preferredRoutes.some((r) => keyMatchesRoute(key, r))) {
        tier = 1;
      } else if (
        (Array.isArray(rule.rejectedRoutes) && rule.rejectedRoutes.some((r) => keyMatchesRoute(key, r))) ||
        (Array.isArray(rule.rejectedAccounts) && rule.rejectedAccounts.some((a) => keyMatchesRoute(key, a)))
      ) {
        tier = 3;
      }
      const resting = seat && seat.resting ? 1 : 0;
      return resting * 10 + tier;
    };

    indices.sort((a, b) => {
      const ra = rankOf(seats[a]);
      const rb = rankOf(seats[b]);
      if (ra !== rb) return ra - rb;
      return a - b;
    });
    return indices;
  },
};

export function __getGuardState() {
  return GUARD_STATE;
}
