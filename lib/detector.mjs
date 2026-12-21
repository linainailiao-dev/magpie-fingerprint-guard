// 模型指纹检测封装：基于 vendored lmfpd-sdk@0.4.0。
// 通过 generateChallenges + buildRequest + fetch（支持自定义请求头如 X-Magpie-Account、AbortSignal、流式进度）
// + parseNumbers + detector.analyze 完成 4 种协议（responses / chat_completions / messages / gemini）的统一探测。

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  DEFAULT_DATA_URLS,
  buildRequest,
  generateChallenges,
  loadDetector,
  parseNumbers,
} from "../vendor/lmfpd-sdk/index.js";

function extractDeltaText(api, obj) {
  if (!obj || typeof obj !== "object") return { text: "", model: null, id: null };
  let text = "";
  let model = typeof obj.model === "string" ? obj.model : null;
  let id = typeof obj.id === "string" ? obj.id : null;

  if (api === "responses") {
    if (obj.response && typeof obj.response === "object") {
      if (typeof obj.response.model === "string") model = obj.response.model;
      if (typeof obj.response.id === "string") id = obj.response.id;
    }
    if (obj.type === "response.output_text.delta" && typeof obj.delta === "string") {
      text = obj.delta;
    } else if (typeof obj.output_text === "string") {
      text = obj.output_text;
    } else if (Array.isArray(obj.output)) {
      for (const item of obj.output) {
        if (item?.type === "reasoning") continue;
        if (Array.isArray(item?.content)) {
          for (const part of item.content) {
            if (typeof part?.text === "string") text += part.text;
          }
        }
      }
    }
    return { text, model, id };
  }

  if (api === "messages") {
    if (obj.message && typeof obj.message === "object") {
      if (typeof obj.message.model === "string") model = obj.message.model;
      if (typeof obj.message.id === "string") id = obj.message.id;
    }
    if (obj.type === "content_block_delta" && obj.delta?.type === "text_delta" && typeof obj.delta.text === "string") {
      text = obj.delta.text;
    } else if (obj.type === "content_block_start" && obj.content_block?.type === "text" && typeof obj.content_block.text === "string") {
      text = obj.content_block.text;
    } else if (Array.isArray(obj.content)) {
      for (const part of obj.content) {
        if (part?.type === "text" && typeof part.text === "string") text += part.text;
      }
    }
    return { text, model, id };
  }

  if (api === "gemini") {
    if (typeof obj.modelVersion === "string") model = obj.modelVersion;
    if (typeof obj.responseId === "string") id = obj.responseId;
    const candidates = Array.isArray(obj.candidates) ? obj.candidates : [];
    for (const c of candidates) {
      const parts = Array.isArray(c?.content?.parts) ? c.content.parts : [];
      for (const p of parts) {
        if (!p?.thought && typeof p?.text === "string") text += p.text;
      }
    }
    return { text, model, id };
  }

  // chat_completions
  const choices = Array.isArray(obj.choices) ? obj.choices : [];
  for (const ch of choices) {
    if (typeof ch?.delta?.content === "string") text += ch.delta.content;
    else if (typeof ch?.message?.content === "string") text += ch.message.content;
    else if (Array.isArray(ch?.message?.content)) {
      for (const part of ch.message.content) {
        if (typeof part?.text === "string") text += part.text;
      }
    }
  }
  return { text, model, id };
}

function capNumbers(nums, expected) {
  return nums.length > expected ? nums.slice(0, expected) : nums;
}

// 用单调时钟测量请求发出到首段可见正文的时间，区别于收到首个网络包。
const elapsedMs = (start) => Math.round(performance.now() - start);

function medianTtft(samples) {
  const times = samples
    .filter((s) => s.state === "complete" && Number.isFinite(s.ttft_ms) && s.ttft_ms >= 0)
    .map((s) => s.ttft_ms)
    .sort((a, b) => a - b);
  if (!times.length) return null;
  const mid = Math.floor(times.length / 2);
  return times.length % 2 ? times[mid] : (times[mid - 1] + times[mid]) / 2;
}

async function readStreamReply(res, api, expectedCount, signal, startedAt, onUpdate, firstTextOnly = false) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let rawText = "";
  let responseModel = null;
  let responseId = null;
  let firstByteMs = null;
  let ttftMs = null;

  const handleData = (payload) => {
    const trimmed = payload.trim();
    if (!trimmed || trimmed === "[DONE]") return;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (obj?.error) {
      const msg = typeof obj.error === "string" ? obj.error : obj.error?.message || JSON.stringify(obj.error);
      throw new Error(msg);
    }
    const piece = extractDeltaText(api, obj);
    if (piece.model && !responseModel) responseModel = piece.model;
    if (piece.id && !responseId) responseId = piece.id;
    if (piece.text) {
      if (ttftMs === null && piece.text.trim()) ttftMs = elapsedMs(startedAt);
      if (firstTextOnly) return;
      rawText += piece.text;
      const nums = capNumbers(parseNumbers(rawText), expectedCount);
      onUpdate?.({
        state: "streaming",
        raw_text: rawText,
        text: nums.join(" "),
        count: nums.length,
        first_byte_ms: firstByteMs,
        ttft_ms: ttftMs,
        response_model: responseModel,
        response_id: responseId,
      });
    }
  };

  while (true) {
    if (signal?.aborted) {
      try {
        await reader.cancel();
      } catch {
        // ignore cancel errors
      }
      const err = new Error("已取消探测");
      err.name = "AbortError";
      throw err;
    }
    const { value, done } = await reader.read();
    if (done) break;
    if (firstByteMs === null) firstByteMs = elapsedMs(startedAt);
    buffer += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).replace(/\r$/, "");
      buffer = buffer.slice(nl + 1);
      if (line.startsWith("data:")) {
        handleData(line.slice(5));
        if (firstTextOnly && ttftMs !== null) {
          // 不等待模型继续生成，也不等待远端关闭 SSE。
          if (reader.cancel) void Promise.resolve(reader.cancel()).catch(() => {});
          return { ttftMs };
        }
      }
    }
  }
  if (buffer.trim().startsWith("data:")) {
    handleData(buffer.trim().slice(5));
  }
  return { rawText, firstByteMs, ttftMs, responseModel, responseId };
}

async function runOneSample({ config, challenge, customHeaders, fetchImpl, signal, onUpdate, firstTextOnly = false }) {
  const built = buildRequest(config, challenge.prompt);
  if ("error" in built) {
    return {
      state: "failed",
      text: "",
      raw_text: "",
      count: 0,
      expected_count: challenge.expected_count,
      first_byte_ms: null,
      response_model: null,
      response_id: null,
      error: built.error,
    };
  }

  const headers = { ...built.headers };
  if (customHeaders && typeof customHeaders === "object") {
    for (const [k, v] of Object.entries(customHeaders)) {
      if (k && typeof v === "string" && v) headers[k] = v;
    }
  }

  const timeoutMs = Math.max(0, Number(config.timeout ?? 120)) * 1000;
  const controller = new AbortController();
  let timer = null;
  let abortedByCaller = false;
  const onCallerAbort = () => {
    abortedByCaller = true;
    controller.abort();
  };
  if (signal) {
    if (signal.aborted) {
      return {
        state: "cancelled",
        text: "",
        raw_text: "",
        count: 0,
        expected_count: challenge.expected_count,
        first_byte_ms: null,
        response_model: null,
        response_id: null,
        error: null,
      };
    }
    signal.addEventListener("abort", onCallerAbort, { once: true });
  }
  if (timeoutMs > 0) {
    timer = setTimeout(() => controller.abort(), timeoutMs);
  }

  onUpdate?.({
    state: "waiting",
    text: "",
    raw_text: "",
    count: 0,
    expected_count: challenge.expected_count,
    first_byte_ms: null,
    response_model: null,
    response_id: null,
    error: null,
  });

  try {
    const startedAt = performance.now();
    const res = await fetchImpl(built.url, {
      method: "POST",
      headers,
      body: JSON.stringify(built.body),
      signal: controller.signal,
    });
    if (!res.ok) {
      if (firstTextOnly) return { error: `HTTP ${res.status}` };
      let bodyText = "";
      try {
        bodyText = (await res.text()).slice(0, 300);
      } catch {
        // ignore
      }
      return {
        state: "failed",
        text: "",
        raw_text: "",
        count: 0,
        expected_count: challenge.expected_count,
        first_byte_ms: elapsedMs(startedAt),
        response_model: null,
        response_id: null,
        error: `HTTP ${res.status}${bodyText ? `: ${bodyText.replace(/\s+/g, " ").trim()}` : ""}`,
      };
    }

    const contentType = String(res.headers.get("content-type") || "").toLowerCase();
    if (firstTextOnly) {
      if (!contentType.includes("text/event-stream") || !res.body) {
        // 不能把整段回复的耗时当作首字时间。这类候选保留在队尾。
        return { ttft_ms: null };
      }
      const { ttftMs } = await readStreamReply(res, config.api, 0, controller.signal, startedAt, null, true);
      return { ttft_ms: ttftMs, error: ttftMs === null ? "未返回可见正文" : null };
    }
    let rawText = "";
    let firstByteMs = null;
    let ttftMs = null; // 非流式响应无法区分首字与整段耗时，不参与首字排名。
    let responseModel = null;
    let responseId = null;

    if (config.stream !== false && contentType.includes("text/event-stream") && res.body) {
      const streamed = await readStreamReply(res, config.api || "responses", challenge.expected_count, controller.signal, startedAt, (patch) => {
        onUpdate?.({
          ...patch,
          expected_count: challenge.expected_count,
          error: null,
        });
      });
      ({ rawText, firstByteMs, ttftMs, responseModel, responseId } = streamed);
    } else {
      const textBody = await res.text();
      firstByteMs = elapsedMs(startedAt);
      let json = null;
      try {
        json = JSON.parse(textBody);
      } catch {
        rawText = textBody;
      }
      if (json && typeof json === "object") {
        if (json.error) {
          const msg = typeof json.error === "string" ? json.error : json.error?.message || JSON.stringify(json.error);
          return {
            state: "failed",
            text: "",
            raw_text: "",
            count: 0,
            expected_count: challenge.expected_count,
            first_byte_ms: firstByteMs,
            response_model: null,
            response_id: null,
            error: msg,
          };
        }
        const piece = extractDeltaText(config.api || "responses", json);
        rawText = piece.text;
        responseModel = piece.model;
        responseId = piece.id;
      }
    }

    const nums = parseNumbers(rawText);
    const used = capNumbers(nums, challenge.expected_count);
    const minOk = Math.floor(challenge.expected_count * 0.6);
    const state = used.length >= minOk ? "complete" : "truncated";
    return {
      state,
      text: used.join(" "),
      raw_text: rawText,
      count: used.length,
      expected_count: challenge.expected_count,
      first_byte_ms: firstByteMs,
      ttft_ms: ttftMs,
      response_model: responseModel,
      response_id: responseId,
      error: null,
    };
  } catch (err) {
    if (abortedByCaller) {
      return {
        state: "cancelled",
        text: "",
        raw_text: "",
        count: 0,
        expected_count: challenge.expected_count,
        first_byte_ms: null,
        response_model: null,
        response_id: null,
        error: null,
      };
    }
    const isTimeout = err?.name === "AbortError";
    return {
      state: "failed",
      text: "",
      raw_text: "",
      count: 0,
      expected_count: challenge.expected_count,
      first_byte_ms: null,
      response_model: null,
      response_id: null,
      error: isTimeout ? `请求超时（>${config.timeout ?? 120}s）` : String(err?.message || err),
    };
  } finally {
    if (firstTextOnly) controller.abort();
    if (timer) clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onCallerAbort);
  }
}

export function createDetectorService({ dataDir, getDataSource, fetchImpl = fetch, detectorOverride = null } = {}) {
  let detectorPromise = null;
  let lastSourceKey = "";
  let cachedCatalog = null;
  let catalogLoadedAt = 0;

  async function ensureDetector() {
    if (detectorOverride) return detectorOverride;
    const configured = typeof getDataSource === "function" ? getDataSource() : [];
    const source = Array.isArray(configured) && configured.length > 0 ? configured : DEFAULT_DATA_URLS;
    const key = JSON.stringify(source);
    if (!detectorPromise || lastSourceKey !== key) {
      lastSourceKey = key;
      const opts = { source };
      if (dataDir) {
        opts.cache = join(dataDir, "lmfpd-data.bin");
      }
      detectorPromise = loadDetector(opts).catch((err) => {
        detectorPromise = null;
        throw err;
      });
    }
    return detectorPromise;
  }

  async function getCatalog(force = false) {
    const now = Date.now();
    if (!force && cachedCatalog && now - catalogLoadedAt < 6 * 3600 * 1000) {
      return cachedCatalog;
    }
    const cacheFile = dataDir ? join(dataDir, "catalog.json") : "";
    const configured = typeof getDataSource === "function" ? getDataSource() : [];
    const sources = Array.isArray(configured) && configured.length > 0 ? configured : [...DEFAULT_DATA_URLS];
    for (const base of sources) {
      if (!/^https?:\/\//i.test(base)) continue;
      const url = `${base.replace(/\/+$/, "")}/bundle.json`;
      try {
        const res = await fetchImpl(url, { signal: AbortSignal.timeout(8000) });
        if (!res.ok) continue;
        const bundle = await res.json();
        const models = Array.isArray(bundle?.models) ? bundle.models : [];
        if (models.length > 0) {
          cachedCatalog = {
            builtAt: bundle.built_at || "",
            source: url,
            models,
          };
          catalogLoadedAt = now;
          if (cacheFile) {
            try {
              mkdirSync(dirname(cacheFile), { recursive: true });
              writeFileSync(cacheFile, JSON.stringify(cachedCatalog), "utf8");
            } catch {
              // ignore cache write failure
            }
          }
          return cachedCatalog;
        }
      } catch {
        // try next mirror
      }
    }
    if (cacheFile && existsSync(cacheFile)) {
      try {
        cachedCatalog = JSON.parse(readFileSync(cacheFile, "utf8"));
        catalogLoadedAt = now;
        return cachedCatalog;
      } catch {
        // ignore
      }
    }
    return cachedCatalog || { builtAt: "", source: "", models: [] };
  }

  function requestConfig(target, options) {
    return {
      baseUrl: target.baseUrl,
      apiKey: target.apiKey,
      model: target.model,
      api: target.api || "chat_completions",
      stream: options.stream !== false,
      effort: options.effort || "",
      serviceTier: options.serviceTier || "default",
    };
  }

  // 轻量问候只测首字，不加载指纹参考库、生成挑战或上传采样。
  async function measureGreeting(target, options = {}) {
    const timeout = Math.min(10, Math.max(1, Number(options.timeoutSec ?? 10)));
    const sample = await runOneSample({
      config: { ...requestConfig(target, options), stream: true, timeout },
      challenge: { prompt: "你好", expected_count: 0 },
      customHeaders: target.headers,
      fetchImpl,
      signal: options.signal,
      firstTextOnly: true,
    });
    return { ttftMs: sample.ttft_ms ?? null, error: sample.error || null };
  }

  async function probe(target, options = {}) {
    const count = Math.min(3, Math.max(1, Number(options.sampleCount ?? 3)));
    const parallel = Math.min(count, Math.max(1, Number(options.parallel ?? count)));
    const strict = Boolean(options.strictSamples);
    const timeout = Math.max(5, Number(options.timeoutSec ?? 120));
    const signal = options.signal;
    const onSample = options.onSample;

    const detector = await ensureDetector();
    const challenges = generateChallenges(count);
    const config = { ...requestConfig(target, options), strict, count, parallel, timeout };

    const samples = challenges.map((ch) => ({
      state: "queued",
      text: "",
      raw_text: "",
      count: 0,
      expected_count: ch.expected_count,
      first_byte_ms: null,
      response_model: null,
      response_id: null,
      error: null,
    }));

    samples.forEach((s, idx) => onSample?.(idx, { ...s }));

    let cursor = 0;
    const startedAt = Date.now();
    const worker = async () => {
      while (true) {
        if (signal?.aborted) return;
        const idx = cursor++;
        if (idx >= challenges.length) break;
        const result = await runOneSample({
          config,
          challenge: challenges[idx],
          customHeaders: target.headers,
          fetchImpl,
          signal,
          onUpdate: (patch) => {
            samples[idx] = { ...samples[idx], ...patch };
            onSample?.(idx, { ...samples[idx] });
          },
        });
        samples[idx] = result;
        onSample?.(idx, { ...result });
      }
    };

    await Promise.all(Array.from({ length: parallel }, () => worker()));
    const latencyMs = Date.now() - startedAt;

    if (signal?.aborted) {
      return { challenges, samples, analysis: null, latencyMs, error: "已取消探测" };
    }

    const ttftMs = medianTtft(samples);
    const outputs = samples
      .filter((s) => s.state === "complete" || s.state === "truncated")
      .map((s) => ({ text: s.text, expected_count: s.expected_count }));

    if (outputs.length === 0) {
      const firstErr = samples.find((s) => s.error)?.error || "全部采样均失败";
      return { challenges, samples, analysis: null, latencyMs, error: firstErr };
    }

    try {
      const analysis = detector.analyze(outputs, { strict });
      return { challenges, samples, analysis, latencyMs, ttftMs, error: null };
    } catch (err) {
      return { challenges, samples, analysis: null, latencyMs, error: String(err?.message || err) };
    }
  }

  return {
    ensureDetector,
    getCatalog,
    measureGreeting,
    probe,
  };
}
