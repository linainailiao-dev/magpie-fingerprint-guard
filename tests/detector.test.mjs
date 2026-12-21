import assert from "node:assert/strict";
import test from "node:test";
import { createDetectorService } from "../lib/detector.mjs";

const target = { baseUrl: "https://example.invalid/v1", model: "test-model", apiKey: "test-only" };
const numbers = "42 ".repeat(500);
const detectorOverride = { analyze: (samples) => ({ used_outputs: samples.length }) };
const protocols = {
  responses: {
    thought: { type: "response.reasoning_summary_text.delta", delta: "1" },
    text: (delta) => ({ type: "response.output_text.delta", delta }),
    effort: (body) => body.reasoning?.effort,
  },
  chat_completions: {
    thought: { choices: [{ delta: { role: "assistant", reasoning_content: "1" } }] },
    text: (content) => ({ choices: [{ delta: { content } }] }),
    effort: (body) => body.reasoning_effort,
  },
  messages: {
    thought: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "1" } },
    text: (text) => ({ type: "content_block_delta", delta: { type: "text_delta", text } }),
    effort: (body) => body.output_config?.effort,
  },
  gemini: {
    thought: { candidates: [{ content: { parts: [{ text: "1", thought: true }] } }] },
    text: (text) => ({ candidates: [{ content: { parts: [{ text }] } }] }),
    effort: (body) => body.generationConfig?.thinkingConfig?.thinkingLevel?.toLowerCase(),
  },
};

for (const [api, format] of Object.entries(protocols)) {
  test(`${api}: effort reaches request, TTFT skips heartbeat/metadata/reasoning/blanks and uses median`, async (t) => {
    let now = 0;
    t.mock.method(performance, "now", () => now);
    const bodies = [];
    const times = [210, 850, 40];
    const detector = createDetectorService({
      detectorOverride,
      async fetchImpl(url, init) {
        const start = now;
        const ttft = times[bodies.length];
        bodies.push(JSON.parse(init.body));
        const chunks = [
          [4, ": ping\n\n"],
          [7, `data: ${JSON.stringify(format.thought)}\n\n`],
          [10, `data: ${JSON.stringify(format.text("  "))}\n\n`],
          [ttft, `data: ${JSON.stringify(format.text(numbers))}\r\n\r\n`],
          [ttft + 900, "data: [DONE]\n\n"],
        ];
        const reader = {
          async read() {
            if (!chunks.length) return { done: true };
            const [ms, chunk] = chunks.shift();
            now = start + ms;
            return { value: new TextEncoder().encode(chunk), done: false };
          },
        };
        return { ok: true, headers: { get: () => "text/event-stream" }, body: { getReader: () => reader } };
      },
    });
    const result = await detector.probe({ ...target, api }, { effort: "high", parallel: 1 });
    assert.equal(result.error, null);
    assert.deepEqual(bodies.map(format.effort), ["high", "high", "high"]);
    assert.deepEqual(result.samples.map((s) => s.first_byte_ms), [4, 4, 4]);
    assert.deepEqual(result.samples.map((s) => s.ttft_ms), times);
    assert.ok(result.samples.every((s) => s.text.startsWith("42 ")));
    assert.equal(result.ttftMs, 210);
  });
}

test("non-streaming JSON has no TTFT and default effort does not modify the request", async () => {
  let body;
  const detector = createDetectorService({
    detectorOverride,
    async fetchImpl(url, init) {
      body = JSON.parse(init.body);
      return Response.json({ output_text: numbers });
    },
  });
  const result = await detector.probe({ ...target, api: "responses" }, { sampleCount: 1 });
  assert.equal(body.reasoning, undefined);
  assert.equal(result.analysis.used_outputs, 1);
  assert.equal(result.ttftMs, null);
});

test("greeting sends 你好, skips non-visible events, stops on first text without loading fingerprint data", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  for (const [api, format] of Object.entries(protocols)) {
    let closed = false;
    let body;
    const service = createDetectorService({
      async fetchImpl(url, init) {
        body = JSON.parse(init.body);
        const packets = [format.thought, format.text(" "), format.text("你")];
        const reader = {
          async read() {
            now += 10;
            if (!packets.length) throw Error("read after first visible token");
            return { value: new TextEncoder().encode(`data: ${JSON.stringify(packets.shift())}\n\n`) };
          },
          async cancel() { closed = true; },
        };
        return { ok: true, headers: { get: () => "text/event-stream" }, body: { getReader: () => reader } };
      },
    });
    const speed = await service.measureGreeting({ ...target, api }, { effort: "high" });
    assert.match(JSON.stringify(body), /你好/);
    assert.equal(format.effort(body), "high");
    assert.equal(speed.ttftMs, 30);
    assert.equal(closed, true);
  }
});
