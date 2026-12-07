// SPDX-License-Identifier: Apache-2.0
import { addDays, earlierDate, isCalendarDate } from "../../contracts/index.js";
import type { Call, DailyBar, DailyBars, DataProvider, Quote, QuoteBatch } from "../capabilities.js";
import { DataError } from "../errors.js";
import { parseInstrument } from "../instrument-key.js";

const NAME = "TWSE";
const ENDPOINT = "https://www.twse.com.tw/rwd/zh/afterTrading/STOCK_DAY";
export const TWSE_UNADJUSTED = "unadjusted (as traded; no split or dividend adjustment)";
const MAX_MONTHS = 6;
const FIELDS = [
  "日期",
  "成交股數",
  "成交金額",
  "開盤價",
  "最高價",
  "最低價",
  "收盤價",
  "漲跌價差",
  "成交筆數",
];
const localClock = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Taipei",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
type Window = { from: string; to: string };
type Row = DailyBar & { change: number | null };

export function twseCode(symbol: string): string | undefined {
  const { kind, id } = parseInstrument(symbol);
  if (kind !== "security") return;
  const explicit = /^(?:XTAI:([0-9]{4,6}[A-Z]?))$|^([0-9]{4,6}[A-Z]?)\.TW$/.exec(id);
  return explicit?.[1] ?? explicit?.[2] ?? (/^[0-9]{4,6}[A-Z]?$/.test(id) ? id : undefined);
}

function fail(kind: ConstructorParameters<typeof DataError>[0], message: string) {
  return new DataError(kind, message, { source: NAME });
}
function requiredCode(symbol: string): string {
  const code = twseCode(symbol);
  if (!code) throw fail("unsupported", "TWSE serves listed Taiwan securities only (not .TWO / TPEx)");
  return code;
}
function value(raw: unknown): number | null {
  if (typeof raw !== "string" || !/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(raw.trim())) return null;
  const n = Number(raw.replaceAll(",", ""));
  return Number.isFinite(n) ? n : null;
}
function monthBefore(month: string): string {
  return addDays(`${month}-01`, -1).slice(0, 7);
}
function completedThrough(now: Date): string {
  // STOCK_DAY is an end-of-day report, not a live quote. Do not admit today's row prematurely.
  const local = localClock.format(now);
  const date = local.slice(0, 10);
  return local.slice(11, 16) >= "14:00" ? date : addDays(date, -1);
}

export function twseProvider(options: { fetch?: typeof globalThis.fetch; now?: () => Date } = {}) {
  const request = options.fetch ?? fetch;
  const now = options.now ?? (() => new Date());

  async function monthly(code: string, month: string, signal?: AbortSignal) {
    const url = new URL(ENDPOINT);
    url.search = new URLSearchParams({
      stockNo: code,
      date: `${month.replace("-", "")}01`,
      response: "json",
    }).toString();
    const timeout = AbortSignal.timeout(8_000);
    let json: { stat?: unknown; title?: unknown; fields?: unknown; data?: unknown };
    try {
      const response = await request(url, {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        redirect: "error",
        headers: { accept: "application/json" },
      });
      if (!response.ok)
        throw fail(response.status === 429 ? "rate_limited" : "unavailable", `TWSE HTTP ${response.status}`);
      const body = await response.json();
      if (!body || typeof body !== "object") throw fail("unavailable", "TWSE returned a non-object response");
      json = body;
    } catch (error) {
      if (error instanceof DataError) throw error;
      throw fail(
        "unavailable",
        signal?.aborted ? "TWSE request cancelled" : "TWSE response could not be read",
      );
    }
    if (json?.stat === "很抱歉，沒有符合條件的資料!" || json?.stat === "查無資料")
      return { name: code, rows: [] as Row[] };
    const title =
      typeof json?.title === "string"
        ? /^(\d+)年(\d{1,2})月\s+([A-Z0-9]+)\s+(.+?)\s+各日成交資訊/.exec(json.title)
        : null;
    if (
      json?.stat !== "OK" ||
      !title ||
      title[3] !== code ||
      `${Number(title[1]) + 1911}-${title[2]?.padStart(2, "0")}` !== month ||
      !Array.isArray(json.fields) ||
      !FIELDS.every((name, index) => (json.fields as unknown[])[index] === name) ||
      !Array.isArray(json.data)
    )
      throw fail("unavailable", "TWSE returned an unexpected listing, month or table");
    const rows: Row[] = [];
    const seen = new Set<string>();
    for (const row of json.data) {
      const roc =
        Array.isArray(row) && typeof row[0] === "string"
          ? /^(\d{1,3})\/(\d{2})\/(\d{2})$/.exec(row[0])
          : null;
      const date = roc ? `${Number(roc[1]) + 1911}-${roc[2]}-${roc[3]}` : "";
      if (
        !Array.isArray(row) ||
        row.length < FIELDS.length ||
        !isCalendarDate(date) ||
        !date.startsWith(`${month}-`) ||
        seen.has(date)
      )
        throw fail("unavailable", "TWSE returned an invalid or duplicate session");
      seen.add(date);
      const volume = value(row[1]);
      const [open, high, low, close] = [value(row[3]), value(row[4]), value(row[5]), value(row[6])];
      if (
        volume === null ||
        volume < 0 ||
        !Number.isSafeInteger(volume) ||
        (volume > 0 && [open, high, low, close].some((price) => price === null || price <= 0))
      )
        throw fail("unavailable", "TWSE returned invalid price or volume fields");
      rows.push({
        date,
        open: volume ? open : null,
        high: volume ? high : null,
        low: volume ? low : null,
        close: volume ? close : null,
        volume,
        change: value(row[7]),
        revision: "provisional",
      });
    }
    return { name: title[4]?.trim() ?? code, rows: rows.sort((a, b) => a.date.localeCompare(b.date)) };
  }
  const instrument = (code: string, name: string) => ({
    key: `XTAI:${code}`,
    name,
    venue: NAME,
    currency: "TWD",
  });

  async function daily(symbol: string, window: Window, call?: Call): Promise<DailyBars> {
    const code = requiredCode(symbol);
    if (!isCalendarDate(window.from) || !isCalendarDate(window.to) || window.from > window.to)
      throw fail("invalid", "TWSE needs a valid, ordered daily date range");
    const through = completedThrough(now());
    const to = earlierDate(window.to, through) ?? through;
    const first = window.from.slice(0, 7);
    const requested: string[] = [];
    for (
      let month = to.slice(0, 7);
      to >= window.from && month >= first && requested.length < MAX_MONTHS;
      month = monthBefore(month)
    )
      requested.push(month);
    const months = [];
    for (let i = 0; i < requested.length; i += 2)
      months.push(
        ...(await Promise.all(requested.slice(i, i + 2).map((month) => monthly(code, month, call?.signal)))),
      );
    const partial = requested.length > 0 && (requested.at(-1) as string) > first;
    const bars: DailyBar[] = months
      .flatMap((month) => month.rows)
      .filter((row) => row.date >= window.from && row.date <= to)
      .sort((a, b) => a.date.localeCompare(b.date))
      .map(({ change: _change, ...bar }) => bar);
    if (!bars.length && !partial)
      throw fail("no_data", `TWSE published no completed daily bars for ${code} in this window`);
    return {
      instrument: instrument(code, months.find((month) => month.rows.length)?.name ?? code),
      price_basis: TWSE_UNADJUSTED,
      bars,
      coverage: {
        from: bars[0]?.date ?? null,
        through: bars.at(-1)?.date ?? null,
        complete: partial ? false : null,
        ...(partial ? { complete_reason: "TWSE page limited to six calendar months; use earlier_end" } : {}),
        missing_sessions: bars.filter((bar) => bar.close === null).length,
      },
      earlier_end: partial ? addDays(`${requested.at(-1)}-01`, -1) : null,
    };
  }

  async function quote(symbol: string, call?: Call): Promise<Quote> {
    const code = requiredCode(symbol);
    const through = completedThrough(now());
    const current = through.slice(0, 7);
    let skipped = false;
    for (const month of [current, monthBefore(current)]) {
      const { name, rows } = await monthly(code, month, call?.signal);
      for (const row of rows.filter((row) => row.date <= through).reverse()) {
        if (row.close == null) {
          skipped = true;
          continue;
        }
        return {
          instrument: instrument(code, name),
          quote_kind: "last_close",
          session_date: row.date,
          price: row.close,
          price_basis: TWSE_UNADJUSTED,
          change: row.change,
          ...(skipped ? { stale: true } : {}),
          change_basis: row.change === null ? null : "TWSE published change versus its comparison reference",
          day: {
            open: row.open ?? null,
            high: row.high ?? null,
            low: row.low ?? null,
            volume: row.volume ?? null,
          },
          field_states: {
            price_time: { reason: "dated end-of-day publication; not a live quote" },
            ...(row.date < through
              ? {
                  price: {
                    reason: `TWSE's latest published close through ${through} is dated ${row.date}; no newer close in the report`,
                  },
                }
              : {}),
          },
        };
      }
    }
    throw fail("no_data", `TWSE has no completed close for ${code} in the latest two calendar months`);
  }

  return {
    name: NAME,
    capabilities: {
      quotes: {
        quote,
        async many(symbols, call) {
          const batch: QuoteBatch = { quotes: [], errors: [] };
          for (const symbol of symbols) {
            if (!twseCode(symbol)) {
              batch.errors.push({ instrument: symbol, kind: "unsupported", message: "not a TWSE listing" });
              continue;
            }
            try {
              batch.quotes.push({ instrument: symbol, quote: await quote(symbol, call) });
            } catch (error) {
              if (!(error instanceof DataError) || call?.signal?.aborted) throw error;
              // Only non-TWSE keys may fall through the mixed batch to another market.
              batch.errors.push({ instrument: symbol, message: error.message });
            }
          }
          return batch;
        },
      },
      priceHistory: {
        daily,
        async dailyPair([a, b], window, call) {
          requiredCode(a);
          requiredCode(b);
          return [await daily(a, window, call), await daily(b, window, call)];
        },
      },
    },
  } satisfies DataProvider;
}
