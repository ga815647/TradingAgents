// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Memory } from "../dist/engine/memory.js";

const payload = (instrument) => ({
  instrument,
  rating: "Hold",
  horizon: "5 days",
  thesis: "Test decision memory routing, not investment research.",
});

async function useMemory(fn) {
  const dir = await mkdtemp(join(tmpdir(), "ta-taiwan-observer-"));
  try {
    let reads = 0;
    const events = [];
    const mem = new Memory(dir, {
      clock: () => new Date("2026-12-07T10:00:00Z"),
      client: { model: "not-called" },
      closes: async () => {
        reads++;
        throw Error("unexpected price read");
      },
    });
    const turn = mem.turnTools({ session: "local", turn: "t1", emit: (e) => events.push(e) });
    await fn({ dir, turn, events, reads: () => reads });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("Taiwan aliases cannot stage a decision on the New York observer", async () => {
  await useMemory(async ({ dir, turn, events, reads }) => {
    const tool = turn.tools.find((t) => t.name === "record_decision");
    for (const symbol of ["0050", "0050.TW", "XTAI:0050", "security:0050.TW", "5904.TWO", "TPEX:5904"]) {
      await assert.rejects(() => tool.run(payload(symbol), {}), /Taiwan.*not recorded/i);
    }
    await turn.commit();
    await assert.rejects(() => readFile(join(dir, "memory", "decisions.jsonl")), { code: "ENOENT" });
    assert.equal(reads(), 0);
    assert.deepEqual(events, []);
  });
});

test("US decision recording still works", async () => {
  await useMemory(async ({ dir, turn, events }) => {
    const record = turn.tools.find((t) => t.name === "record_decision");
    await record.run(payload("SPY"), {});
    await turn.commit();
    const entry = JSON.parse((await readFile(join(dir, "memory", "decisions.jsonl"), "utf8")).trim());
    assert.equal(entry.instrument, "SPY");
    assert.deepEqual(entry.observation, { sessions: 5, benchmark: "SPY" });
    assert.ok(events.some((e) => e.type === "memory.written" && e.kind === "decision"));
  });
});

test("legacy Taiwan decision is labeled unobserved without fetching SPY", async () => {
  await useMemory(async ({ dir, turn, reads }) => {
    const memory = join(dir, "memory");
    await mkdir(memory);
    const j = {
      kind: "decision",
      id: "legacy.t1",
      session: "legacy",
      turn: "t1",
      ...payload("0050.TW"),
      effective: "2026-12-01",
      recorded: "2026-12-01",
      model: "prior",
      decidedAt: "2026-12-01T10:00:00Z",
      observation: { sessions: 5, benchmark: "SPY" },
    };
    await writeFile(join(memory, "decisions.jsonl"), JSON.stringify(j) + "\n", "utf8");
    const recall = turn.tools.find((t) => t.name === "recall_memory");
    const result = await recall.run({ instrument: "0050.TW" }, { signal: new AbortController().signal });
    assert.match(result.text, /Taiwan decisions are not evaluated/i);
    assert.doesNotMatch(result.text, /is pending/);
    assert.equal(reads(), 0);
    assert.equal(await readFile(join(memory, "decisions.jsonl"), "utf8"), JSON.stringify(j) + "\n");
  });
});
