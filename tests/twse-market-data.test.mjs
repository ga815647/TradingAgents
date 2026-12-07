// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { route } from "../dist/data/router.js";
import { twseProvider } from "../dist/data/twse/provider.js";
import { dataProviders } from "../dist/engine/factory.js";
import { priceHistoryTool } from "../dist/tools/price-history.js";
import { quoteTool } from "../dist/tools/quote.js";
import { prepare } from "../dist/tools/series.js";

const fields = [
  "日期",
  "成交股數",
  "成交金額",
  "開盤價",
  "最高價",
  "最低價",
  "收盤價",
  "漲跌價差",
  "成交筆數",
  "註記",
];
const rows = [
  [
    "115/12/02",
    "133,826,602",
    "13,135,711,775",
    "100.00",
    "100.20",
    "96.75",
    "97.30",
    "-0.60",
    "133,808",
    "",
  ],
  ["115/12/07", "199,618,000", "18,468,256,450", "94.10", "94.15", "91.65", "91.65", "-4.75", "86,320", ""],
  ["115/12/04", "100,787,564", "9,869,707,136", "99.75", "99.85", "96.40", "96.40", "-2.80", "162,937", ""],
];
const table = (date = "20261201", symbol = "0050", data = rows) => ({
  stat: "OK",
  title: `${Number(date.slice(0, 4)) - 1911}年${Number(date.slice(4, 6))}月 ${symbol} 元大台灣50       各日成交資訊`,
  fields,
  data,
});
const fixedClock = () => new Date("2026-12-07T06:20:00Z");
const context = { signal: new AbortController().signal };
const fixture = async (input) => {
  const url = new URL(input);
  assert.equal(url.hostname, "www.twse.com.tw");
  assert.equal(url.pathname, "/rwd/zh/afterTrading/STOCK_DAY");
  assert.equal(url.searchParams.get("stockNo"), "0050");
  const month = url.searchParams.get("date");
  return Response.json(month === "20261201" ? table() : table(month, "0050", []));
};
function mocks(fetch = fixture, now = fixedClock) {
  const twse = twseProvider({ fetch, now });
  const yahoo = {
    name: "test-Yahoo",
    capabilities: {
      quotes: {
        quote: async (symbol) => ({ instrument: { key: symbol }, price: 273 }),
        many: async (symbols) => ({
          quotes: symbols.map((symbol) => ({ instrument: symbol, quote: { price: 273 } })),
          errors: [],
        }),
      },
      priceHistory: {
        dailyPair: async () => {
          throw new Error("must not mix sources");
        },
      },
    },
  };
  return route({ twse, yahoo }).capabilities;
}

test("official quote tool routes all 0050 aliases to TWSE and validates the payload", async () => {
  const tool = quoteTool(mocks().quotes);
  for (const symbol of ["0050", "0050.TW", "XTAI:0050", "security:XTAI:0050"]) {
    const result = await tool.run(tool.input.parse({ symbols: [symbol] }), context);
    const quote = tool.output.parse(result.payload).quotes[0];
    assert.equal(result.provenance.source, "TWSE");
    assert.equal(result.provenance.as_of, "2026-12-07");
    assert.equal(quote.price, 91.65);
    assert.equal(quote.quote_kind, "last_close");
    assert.equal(quote.day.volume, 199_618_000);
    assert.equal(quote.price_time, undefined);
    assert.match(quote.price_basis, /unadjusted/);
  }
});

test("official history tool honors end, sorts bars, and preserves unadjusted basis", async () => {
  const tool = priceHistoryTool(mocks().priceHistory, fixedClock);
  const r = await tool.run(tool.input.parse({ symbol: "0050.TW", period: "5d", end: "2026-12-04" }), context);
  const bars = tool.output.parse(r.payload);
  assert.equal(r.provenance.source, "TWSE");
  assert.equal(r.provenance.as_of, "2026-12-04");
  assert.deepEqual(bars.closes, [97.3, 96.4]);
  assert.deepEqual(bars.volumes, [133_826_602, 100_787_564]);
  assert.equal(bars.currency, "TWD");
  assert.match(bars.price_basis, /unadjusted/);
  assert.throws(() => prepare(bars), /not adjusted/);
  assert.equal(prepare(bars, { levels: true }).values.at(-1), 96.4);
});

test("Taipei cutoff never turns a same-day row into an intraday quote", async () => {
  const data = mocks(fixture, () => new Date("2026-12-07T05:59:59Z"));
  const close = await data.quotes.quote("0050");
  assert.equal(close.data.session_date, "2026-12-04");
  assert.equal(
    (await data.priceHistory.daily("0050", { from: "2026-12-02", to: "2026-12-07" })).data.coverage.through,
    "2026-12-04",
  );
});

test("six-month limit has explicit incomplete coverage and an older page", async () => {
  let count = 0;
  const data = mocks(async (url) => {
    count++;
    return fixture(url);
  });
  const r = await data.priceHistory.daily("0050", { from: "2025-01-01", to: "2026-12-07" });
  assert.equal(count, 6);
  assert.equal(r.data.coverage.complete, false);
  assert.equal(r.data.earlier_end, "2026-06-30");
});

test("503 or wrong identity never becomes a Yahoo Taiwan quote", async () => {
  await assert.rejects(mocks(async () => new Response("", { status: 503 })).quotes.quote("0050"), {
    kind: "unavailable",
    message: "TWSE HTTP 503",
  });
  const data = mocks(async () => Response.json(table("20261201", "2330")));
  await assert.rejects(data.quotes.quote("0050"), /unexpected listing/);
  const batch = await data.quotes.many(["0050", "NVDA"]);
  assert.deepEqual(
    batch.data.quotes.map((one) => one.instrument),
    ["NVDA"],
  );
  assert.match(batch.data.errors[0].message, /unexpected listing/);
});

test("non-TW routes are unchanged and mixed batches credit each provider", async () => {
  const data = mocks();
  for (const symbol of ["NVDA", "5904.TWO", "XNAS:AAPL"]) {
    assert.equal((await data.quotes.quote(symbol)).source, "test-Yahoo");
  }
  const batch = await data.quotes.many(["0050.TW", "NVDA"]);
  assert.deepEqual(
    batch.data.quotes.map((one) => [one.instrument, one.source]),
    [
      ["0050.TW", "TWSE"],
      ["NVDA", "test-Yahoo"],
    ],
  );
  await assert.rejects(
    data.priceHistory.dailyPair(["0050", "NVDA"], { from: "2026-12-04", to: "2026-12-07" }),
    /two TWSE listings/,
  );
});

test("no-trade sessions are not positive prices or used as quote dates", async () => {
  const empty = ["115/12/07", "0", "0", "--", "--", "--", "--", "0.00", "0", ""];
  const data = mocks(async () => Response.json(table("20261201", "0050", [rows[2], empty])));
  const quote = await data.quotes.quote("0050");
  assert.equal(quote.data.session_date, "2026-12-04");
  assert.equal(quote.data.stale, true);
  const history = await data.priceHistory.daily("0050", { from: "2026-12-04", to: "2026-12-07" });
  assert.equal(history.data.bars[1].close, null);
});

test("live TWSE: factory -> router -> official quote and historical tools (no model)", {
  skip: process.env.TWSE_LIVE !== "1",
}, async () => {
  const { capabilities } = route(dataProviders({}, fixedClock));
  const quote = quoteTool(capabilities.quotes);
  const q = await quote.run(quote.input.parse({ symbols: ["0050.TW"] }), context);
  const h = priceHistoryTool(capabilities.priceHistory, fixedClock);
  const history = await h.run(
    h.input.parse({ symbol: "XTAI:0050", period: "5d", end: "2026-12-04" }),
    context,
  );
  assert.equal(q.provenance.source, "TWSE");
  assert.equal(q.provenance.as_of, "2026-12-07");
  assert.equal(quote.output.parse(q.payload).quotes[0].price, 91.65);
  assert.equal(history.provenance.source, "TWSE");
  const bars = h.output.parse(history.payload);
  assert.equal(bars.closes.at(-1), 96.4);
  assert.equal(bars.volumes.at(-1), 100_787_564);
});

test("a missing session is reported without guessing a halt or marking a holiday stale", async () => {
  const missing = async () => Response.json(table("20261201", "0050", [rows[0], rows[2]]));
  const regularDay = await mocks(missing).quotes.quote("0050");
  assert.equal(regularDay.data.session_date, "2026-12-04");
  assert.equal(regularDay.data.stale, undefined);
  assert.match(regularDay.data.field_states.price.reason, /2026-12-07.*2026-12-04/);
  const sunday = await mocks(missing, () => new Date("2026-12-06T07:00:00Z")).quotes.quote("0050");
  assert.equal(sunday.data.stale, undefined);
  assert.match(sunday.data.field_states.price.reason, /no newer close in the report/);
  const latest = await mocks().quotes.quote("0050");
  assert.equal(latest.data.field_states.price, undefined);
});
