// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { createEngine } from "../dist/engine/factory.js";

const model = {
  provider: "openai-compatible",
  model: "transport-fixture",
  baseURL: "https://model-fixture.invalid/v1",
  thinking: "none",
  sampling: { plain: {}, thinking: {} },
};
const today = new Date("2026-12-07T06:31:00Z");
const taiwanData = {
  stat: "OK",
  title: "115年12月 0050 元大台灣50 各日成交資訊",
  fields: ["日期", "成交股數", "成交金額", "開盤價", "最高價", "最低價", "收盤價", "漲跌價差", "成交筆數"],
  data: [
    ["115/12/04", "100,787,564", "9,869,707,136", "99.75", "99.85", "96.40", "96.40", "-2.80", "162,937"],
    ["115/12/07", "199,618,000", "18,468,256,450", "94.10", "94.15", "91.65", "91.65", "-4.75", "86,320"],
  ],
};
function stream(delta, finish) {
  const head = { id: "fixture", object: "chat.completion.chunk", created: 1, model: model.model };
  const packet = (choices, rest = {}) => `data: ${JSON.stringify({ ...head, choices, ...rest })}\n\n`;
  return new Response(
    packet([{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }]) +
      packet([{ index: 0, delta: {}, finish_reason: finish }]) +
      packet([], { usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } }) +
      "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
}
function call(id, name, args) {
  return { index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

test("official engine threads TWSE evidence through native specialist runs and back to the main turn without a model API", async () => {
  let stage = 0;
  const specialistSeen = new Set();
  const invoke = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "www.twse.com.tw") {
      assert.equal(url.searchParams.get("stockNo"), "0050");
      return process.env.TWSE_LIVE === "1" ? fetch(input, init) : Response.json(taiwanData);
    }
    assert.equal(url.hostname, "model-fixture.invalid");
    assert.equal(url.pathname, "/v1/chat/completions");
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    const body = JSON.parse(init.body);
    const all = JSON.stringify(body.messages);
    const tools = body.tools?.map((tool) => tool.function.name) ?? [];
    const system = body.messages.find((message) => message.role === "system")?.content ?? "";
    const role = system.includes("You are Quant Research")
      ? "quant"
      : system.includes("You are Risk Analysis")
        ? "risk"
        : null;
    if (role) {
      assert.match(system, /Scope override/);
      assert.match(all, /91\.65/);
      assert.match(all, /TWSE/);
      assert.ok(tools.includes("price_history"));
      assert.ok(!tools.includes("news") && !tools.includes("filings"));
      specialistSeen.add(role);
      return stream(
        { content: `Fixture ${role} report: observed close 91.65, not adjusted returns.` },
        "stop",
      );
    }
    if (stage === 0) {
      stage++;
      assert.ok(tools.includes("run_agent"));
      return stream({ tool_calls: [call("quote-1", "quote", { symbols: ["0050.TW"] })] }, "tool_calls");
    }
    if (stage === 1 || stage === 2) {
      const roleName = stage++ === 1 ? "quant" : "risk";
      assert.match(all, /91\.65/);
      return stream(
        {
          tool_calls: [
            call(`agent-${roleName}`, "run_agent", {
              agent: roleName,
              title: "Check 0050 TWSE data",
              brief: "Check dated listed Taiwan 0050 only; cite quoted evidence.",
              evidence: ["e1"],
            }),
          ],
        },
        "tool_calls",
      );
    }
    assert.match(all, /Fixture quant report/);
    assert.match(all, /Fixture risk report/);
    return stream(
      { content: "Transport fixture complete. This is not an investment research result." },
      "stop",
    );
  };
  const engine = createEngine({ model, version: "1.0.2", today, twsePriceSpecialists: true, fetch: invoke });
  assert.deepEqual(engine.offered().agents.sort(), ["quant", "risk"]);
  assert.deepEqual(createEngine({ model, version: "1.0.2", today, fetch: invoke }).offered().agents, []);
  const turn = engine.ask("Exercise the transport fixture for TWSE-listed 0050.");
  const events = [];
  for await (const envelope of turn.events) events.push(envelope.event);
  const outcome = await turn.outcome;
  assert.equal(outcome.status, "completed", JSON.stringify(outcome.error));
  assert.deepEqual([...specialistSeen].sort(), ["quant", "risk"]);
  assert.equal(
    events.filter((event) => event.type === "agent.started" && ["quant", "risk"].includes(event.agent))
      .length,
    2,
  );
  assert.equal(outcome.evidence.filter((row) => row.tool === "run_agent").length, 2);
  assert.ok(outcome.evidence.some((row) => row.tool === "quote" && row.provenance.source === "TWSE"));
  assert.match(outcome.answer, /Transport fixture complete/);
});
