// 指纹匹配判定：将 lmfpd-sdk 的 Analysis 结果与规则期望模型及阈值（默认 80%）做诚实比对。
// 原则：只有具备参考库校准概率（reference_calibrated）时才报告百分比匹配度；缺失时不伪造概率。

export function stripProviderPrefix(name) {
  const s = String(name ?? "").trim();
  const slash = s.lastIndexOf("/");
  return slash >= 0 ? s.slice(slash + 1) : s;
}

export function normalizeExact(value) {
  return stripProviderPrefix(value).trim().toLowerCase();
}

export function normalizeLoose(value) {
  return stripProviderPrefix(value)
    .toLowerCase()
    .replace(/[\s_./:-]+/g, "");
}

function buildTargetTokens(expectedModel, expectedAliases = []) {
  const raw = [expectedModel, ...(Array.isArray(expectedAliases) ? expectedAliases : [])]
    .map((v) => String(v ?? "").trim())
    .filter(Boolean);
  const exactSet = new Set();
  const looseSet = new Set();
  for (const item of raw) {
    exactSet.add(normalizeExact(item));
    exactSet.add(item.toLowerCase());
    looseSet.add(normalizeLoose(item));
  }
  return { raw, exactSet, looseSet };
}

function entryMatches(entry, tokens, matchMode) {
  const fields = [entry.model, entry.display_name].filter((v) => typeof v === "string" && v.trim());
  const familyFields = [entry.family, entry.family_name].filter((v) => typeof v === "string" && v.trim());

  if (matchMode === "exact") {
    return fields.some((f) => tokens.exactSet.has(f.toLowerCase()) || tokens.exactSet.has(normalizeExact(f)));
  }
  if (matchMode === "family") {
    return (
      fields.some((f) => tokens.exactSet.has(normalizeExact(f)) || tokens.looseSet.has(normalizeLoose(f))) ||
      familyFields.some((f) => tokens.exactSet.has(normalizeExact(f)) || tokens.looseSet.has(normalizeLoose(f)))
    );
  }
  // 默认 alias：支持精确匹配或忽略分隔符（如 gpt6.3a ⇄ gpt-6.3a / GPT 6.3a / openai/gpt-6.3a）
  return fields.some((f) => tokens.exactSet.has(normalizeExact(f)) || tokens.looseSet.has(normalizeLoose(f)));
}

export function evaluateMatch(analysis, rule = {}) {
  const threshold = Number.isFinite(Number(rule.threshold)) ? Number(rule.threshold) : 0.8;
  const matchMode = ["exact", "alias", "family"].includes(rule.matchMode) ? rule.matchMode : "alias";
  const expectedModel = String(rule.expectedModel ?? "").trim();
  const tokens = buildTargetTokens(expectedModel, rule.expectedAliases);

  const base = {
    matched: false,
    threshold,
    matchMode,
    expectedModel,
    probability: null,
    score: null,
    rank: null,
    matchedModel: null,
    matchedDisplayName: null,
    topModel: null,
    topModelName: null,
    topProbability: null,
    topFamily: null,
    top5: [],
    decision: analysis?.decision ?? "unscorable",
    probabilityStatus: analysis?.probability_status ?? "unavailable",
    usedOutputs: Number(analysis?.used_outputs ?? 0),
    modelLike: analysis?.sequence?.model_like ?? null,
    reason: "",
  };

  if (!analysis || typeof analysis !== "object") {
    return { ...base, reason: "未收到有效的指纹分析结果" };
  }

  const results = Array.isArray(analysis.results) ? analysis.results : [];
  const top = results[0] || null;
  const top5 = results.slice(0, 5).map((r, i) => ({
    rank: i + 1,
    model: r.model,
    displayName: r.display_name || r.model,
    family: r.family_name || r.family || "",
    score: typeof r.score === "number" ? r.score : null,
    probability: typeof r.probability === "number" ? r.probability : null,
  }));

  const common = {
    ...base,
    topModel: top?.model ?? (analysis.prediction || null),
    topModelName: top?.display_name ?? (analysis.prediction_name || top?.model || null),
    topProbability: typeof top?.probability === "number" ? top.probability : typeof analysis.probability === "number" ? analysis.probability : null,
    topFamily: top?.family_name ?? (analysis.family_prediction_name || analysis.family_prediction || null),
    top5,
  };

  if (analysis.decision === "unscorable") {
    return { ...common, reason: analysis.evidence?.reason || "有效数字样本不足，无法计算指纹" };
  }
  if (analysis.decision === "not_model") {
    return { ...common, reason: analysis.evidence?.reason || "输出序列不像大模型生成分布" };
  }
  if (!expectedModel && tokens.raw.length === 0) {
    return { ...common, reason: "规则未设置目标指纹模型" };
  }
  if (results.length === 0) {
    return { ...common, reason: "参考库未返回任何候选排名" };
  }

  const matchedEntries = [];
  results.forEach((entry, idx) => {
    if (entryMatches(entry, tokens, matchMode)) {
      matchedEntries.push({ entry, rank: idx + 1 });
    }
  });

  if (matchedEntries.length === 0) {
    const topLabel = common.topModelName || common.topModel || "未知模型";
    const pct = common.topProbability !== null ? ` (${formatPercent(common.topProbability)})` : "";
    return {
      ...common,
      reason: `未命中目标 ${expectedModel}，最高匹配为 ${topLabel}${pct}`,
    };
  }

  const primary = matchedEntries[0];
  const calibrated = analysis.probability_status === "reference_calibrated";
  let probability = null;
  if (calibrated) {
    if (matchMode === "family") {
      const nums = matchedEntries.map((m) => m.entry.probability).filter((p) => typeof p === "number" && Number.isFinite(p));
      if (nums.length > 0) {
        probability = Math.min(1, nums.reduce((acc, v) => acc + v, 0));
      }
    } else if (typeof primary.entry.probability === "number" && Number.isFinite(primary.entry.probability)) {
      probability = primary.entry.probability;
    }
  }

  const score = typeof primary.entry.score === "number" && Number.isFinite(primary.entry.score) ? primary.entry.score : null;
  const details = {
    ...common,
    probability,
    score,
    rank: primary.rank,
    matchedModel: primary.entry.model,
    matchedDisplayName: primary.entry.display_name || primary.entry.model,
  };

  if (probability === null) {
    return {
      ...details,
      matched: false,
      reason:
        analysis.decision === "partial"
          ? `仅 ${details.usedOutputs} 份有效样本，无法生成校准概率（需要 3 份完整样本）`
          : `参考库未对该结果给出校准概率，按保守策略判为未达标`,
    };
  }

  const matched = probability >= threshold;
  const pctStr = formatPercent(probability);
  const thrStr = formatPercent(threshold);
  const label = matchMode === "family" ? `${expectedModel} 家族` : details.matchedDisplayName;

  if (matched) {
    return {
      ...details,
      matched: true,
      reason: `命中 ${label}，匹配度 ${pctStr}（≥ 阈值 ${thrStr}）`,
    };
  }

  const topHint =
    common.topModel && common.topModel !== details.matchedModel
      ? `；最高匹配为 ${common.topModelName || common.topModel} (${formatPercent(common.topProbability)})`
      : "";
  return {
    ...details,
    matched: false,
    reason: `${label} 匹配度 ${pctStr} 低于阈值 ${thrStr}${topHint}`,
  };
}

// 只比较已达标的候选。有效首字优先，耗时相同或均未测得时保留池内顺序。
export function compareTtft(a, b) {
  const ta = Number.isFinite(a?.ttftMs) && a.ttftMs >= 0 ? a.ttftMs : Infinity;
  const tb = Number.isFinite(b?.ttftMs) && b.ttftMs >= 0 ? b.ttftMs : Infinity;
  return ta === tb ? 0 : ta - tb;
}

export function formatPercent(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return `${(value * 100).toFixed(1)}%`;
}
