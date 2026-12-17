// A task's decision tree (POC): the pure tree (port of chorca's orca/tests/decisions.test.ts), the
// `## Decisions` line parser and the redo message (shared/taskDecisions.ts), and the store against
// real Postgres (server/decisions.ts): a run's lines on its task, the user's choice, the routes.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as db from "../server/db";
import * as tasks from "../server/tasks";
import * as decisions from "../server/decisions";
import { handleTasks } from "../server/taskRoutes";
import { OUTCOME_CONTRACT, parseAgentOutcome } from "../shared/agent";
import {
  applyChoice, chooseRefusal, decisionCounts, decisionTree, decisionsLink, decisionsOf, decisionsUnder, parseDecisionLine, parseDecisionLines, redoMessage,
  type TaskDecision,
} from "../shared/taskDecisions";
import { freshSchema, type TestDb } from "./pg";

const d = (uid: string, chosen: string, extra: Partial<TaskDecision> = {}): TaskDecision =>
  ({ uid, question: `Q ${uid}?`, options: ["a", "b"], chosen, why: "because", createdAt: Number(uid.slice(1)), ...extra });

describe("the tree (ported from chorca)", () => {
  test("a decision hangs under the option taken where it was made, and is void when that option is not the choice", () => {
    const tree = decisionTree([d("d1", "a"), d("d2", "b", { under: { uid: "d1", option: "a" } }), d("d3", "a", { under: { uid: "d2", option: "b" } }), d("d4", "a")]);
    expect(tree.map((n) => n.decision.uid)).toEqual(["d1", "d4"]);
    const under = (n: typeof tree[number], option: string) => n.options.find((o) => o.text === option)!.under;
    expect(under(tree[0]!, "a").map((n) => [n.decision.uid, n.live])).toEqual([["d2", true]]);
    expect(under(under(tree[0]!, "a")[0]!, "b").map((n) => [n.decision.uid, n.live])).toEqual([["d3", true]]);
    expect(decisionCounts(tree)).toEqual({ live: 4, yours: 0, void: 0, proposed: 0, aside: 0 });
    // The user chose b at the top: everything decided under a is void, at every depth, and kept.
    const changed = decisionTree([d("d1", "b", { operator: { at: 9, was: "a" } }), d("d2", "b", { under: { uid: "d1", option: "a" } }), d("d3", "a", { under: { uid: "d2", option: "b" } })]);
    expect(changed[0]!.yours).toBe(true);
    expect(changed[0]!.options.map((o) => [o.text, o.taken, o.sessions])).toEqual([["a", false, true], ["b", true, false]]);
    expect(under(changed[0]!, "a")[0]!.live).toBe(false);
    expect(under(under(changed[0]!, "a")[0]!, "b")[0]!.live).toBe(false);
    expect(decisionCounts(changed)).toEqual({ live: 1, yours: 1, void: 2, proposed: 0, aside: 0 });
    // Chosen back: the old subtree is live again.
    const back = decisionTree([d("d1", "a", { operator: { at: 10, was: "a" } }), d("d2", "b", { under: { uid: "d1", option: "a" } })]);
    expect(back[0]!.options[0]!.under[0]!.live).toBe(true);
  });

  test("misshapen records are left out, a missing parent puts a decision at the top, and a loop ends", () => {
    expect(decisionsOf({ decisions: [d("d2", "a"), { uid: "", question: "x", options: [], chosen: "" }, null as never, d("d1", "a")] }).map((x) => x.uid)).toEqual(["d1", "d2"]);
    expect(decisionsOf({})).toEqual([]);
    expect(decisionTree([d("d1", "a", { under: { uid: "gone", option: "a" } })]).map((n) => n.decision.uid)).toEqual(["d1"]);
    const loop = decisionTree([d("d1", "a"), d("d2", "a", { under: { uid: "d3", option: "a" } }), d("d3", "a", { under: { uid: "d2", option: "a" } })]);
    expect(loop.map((n) => n.decision.uid)).toEqual(["d1"]);
    // An option a decision was made under stays drawn after the options stop listing it.
    const kept = decisionTree([d("d1", "b"), d("d2", "a", { under: { uid: "d1", option: "old words" } })]);
    expect(kept[0]!.options.map((o) => o.text)).toEqual(["a", "b", "old words"]);
  });

  test("a proposal is counted apart, and the link line says what was made and what waits", () => {
    const plan = [d("d1", "a", { proposed: true }), d("d2", "a", { proposed: true, under: { uid: "d1", option: "b" } }), d("d3", "a")];
    const tree = decisionTree(plan);
    expect(tree[0]!.options.map((o) => [o.text, o.taken, o.under.map((n) => [n.decision.uid, n.live])])).toEqual([["a", true, []], ["b", false, [["d2", false]]]]);
    expect(decisionCounts(tree)).toEqual({ live: 1, yours: 0, void: 0, proposed: 1, aside: 1 });
    expect(decisionsLink(plan)).toBe("1 decision made for you, 2 proposals for you to start: see the tree");
    expect(decisionsLink([d("d1", "a")])).toBe("1 decision made for you: see the tree");
    expect(decisionsLink([d("d1", "a", { operator: { at: 1, was: "b" } })])).toBe("1 decision made for you, some changed by you: see the tree");
  });

  test("decisionsUnder finds every decision under one option, at every depth, and nothing under the others", () => {
    const all = [d("d1", "a"), d("d2", "b", { under: { uid: "d1", option: "a" } }), d("d3", "a", { under: { uid: "d2", option: "b" } }), d("d4", "a", { under: { uid: "d1", option: "b" } })];
    expect(decisionsUnder(all, "d1", "a").map((x) => x.uid)).toEqual(["d2", "d3"]);
    expect(decisionsUnder(all, "d1", "b").map((x) => x.uid)).toEqual(["d4"]);
  });
});

describe("the `## Decisions` line", () => {
  test("the fixed form parses, in any field order and case, with bold labels, by number or by text", () => {
    expect(parseDecisionLine("Q: Where does the review live? | Options: A review page; A tab on the PR | Chose: 1 | Why: It keeps the PR page small. | Under: -")).toEqual({
      question: "Where does the review live?", options: ["A review page", "A tab on the PR"], chosen: "A review page", why: "It keeps the PR page small.",
    });
    expect(parseDecisionLine("**Question:** Cache? | **Chose:** lru | **Options:** LRU; LFU; none")).toEqual({ question: "Cache?", options: ["LRU", "LFU", "none"], chosen: "LRU" });
    expect(parseDecisionLine("Q: Which key? | Options: 1. id; 2. email | Chose: 2 | Under: 1/2")).toEqual({ question: "Which key?", options: ["id", "email"], chosen: "email", under: { line: 1, option: 2 } });
    expect(parseDecisionLine("Q: x? | Options: a; b | Chose: b | Under: d12/a")!.under).toEqual({ uid: "d12", option: "a" });
  });

  test("a line that does not fit stays free text", () => {
    expect(parseDecisionLine("Used LRU for the cache, because it is simple")).toBeUndefined();
    expect(parseDecisionLine("Q: one option? | Options: a | Chose: 1")).toBeUndefined();
    expect(parseDecisionLine("Q: chose nothing listed? | Options: a; b | Chose: c")).toBeUndefined();
    expect(parseDecisionLine("Q: out of range? | Options: a; b | Chose: 3")).toBeUndefined();
    expect(parseDecisionLine("Q: same twice? | Options: a; a | Chose: 1")).toBeUndefined();
    expect(parseDecisionLine("Q: bad parent? | Options: a; b | Chose: 1 | Under: somewhere")).toBeUndefined();
    expect(parseDecisionLine("Q: seven? | Options: 1;2;3;4;5;6;7 | Chose: 1")).toBeUndefined();
    expect(parseDecisionLine("Q: no bar | Options: a; b | Chose: 1 | free words without a label")).toBeUndefined();
  });

  test("a reply's Decisions section keeps every line as text, and the fitting ones parse", () => {
    const reply = "## Outcome\nDone.\n## Decisions\n- Kept the API stable\n- Q: Cache? | Options: LRU; LFU | Chose: 1 | Why: Simple. | Under: -\n- Q: Size? | Options: 100; 1000 | Chose: 2 | Under: 1/1\n";
    const items = parseAgentOutcome(reply)!.decisions;
    expect(items.length).toBe(3);
    expect(items[0]).toBe("Kept the API stable");
    expect(parseDecisionLines(items).map((p) => p.question)).toEqual(["Cache?", "Size?"]);
  });

  test("the outcome contract teaches the form", () => {
    expect(OUTCOME_CONTRACT).toContain("Q: <question> | Options: <option>; <option> | Chose: <number> | Why: <reason> | Under: -");
  });
});

describe("the user's choice", () => {
  test("applyChoice keeps the agent's first option, adds an own option, and chooseRefusal guards the input", () => {
    const first = applyChoice(d("d1", "a"), "b", 5);
    expect(first).toMatchObject({ chosen: "b", options: ["a", "b"], operator: { at: 5, was: "a" } });
    expect(applyChoice(first, "my own", 6)).toMatchObject({ chosen: "my own", options: ["a", "b", "my own"], operator: { at: 6, was: "a" } });
    expect(chooseRefusal(undefined, "a")).toBe("no such decision");
    expect(chooseRefusal(d("d1", "a"), " ")).toBe("an option is required");
    expect(chooseRefusal(d("d1", "a"), "a")).toBe("that option is already chosen");
    expect(chooseRefusal(d("d1", "a"), "b")).toBe("");
  });

  test("the redo message names the question, both options, the void decisions and the option numbers", () => {
    const text = redoMessage(7, d("d1", "a"), "my own", [d("d2", "b")]);
    expect(text).toContain("[decision changed] The user changed a decision on task t7.");
    expect(text).toContain("Decision d1: Q d1?\n- You chose: a\n- The user chose: my own");
    expect(text).toContain("- d2: Q d2? (you chose: b)");
    expect(text).toContain('"Under: d1/<option number>"');
    expect(text.endsWith("1. a\n2. b\n3. my own")).toBe(true);
  });
});

describe("store and routes (Postgres)", () => {
  let pg: TestDb;
  let stateDir: string;
  let prev: Record<string, string | undefined> = {};

  beforeEach(async () => {
    prev = { ORCA_DATABASE_URL: process.env.ORCA_DATABASE_URL, ORCA_STATE_DIR: process.env.ORCA_STATE_DIR };
    stateDir = await mkdtemp(join(tmpdir(), "orca-decisions-"));
    process.env.ORCA_STATE_DIR = stateDir;
    pg = await freshSchema("decisions");
    process.env.ORCA_DATABASE_URL = pg.url;
    await db.close();
  });
  afterEach(async () => {
    await db.close();
    await pg.drop();
    await rm(stateDir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  const structured = (lines: string[]) => ({ outcome: "done", verification: [], decisions: lines, remaining: [], commits: [] });

  test("D1: a run's lines land on its task as a tree; a rerun updates; the user's choice is fixed and sends one redo", async () => {
    const t = await tasks.create({ title: "Add cache" });
    await tasks.linkWorkstream([t.id], "r", "feat-cache", "test");
    const run = { options: { repo: "r", branch: "feat-cache" }, structured: structured([
      "Kept the API stable",
      "Q: Cache? | Options: LRU; LFU | Chose: 1 | Why: Simple. | Under: -",
      "Q: Size? | Options: 100; 1000 | Chose: 2 | Why: Fits. | Under: 1/LRU",
    ]) };
    expect(await decisions.recordFromRun(run)).toBe(2);
    let list = await decisions.list(t.id);
    expect(list.map((x) => [x.question, x.chosen, x.under?.option ?? null])).toEqual([["Cache?", "LRU", null], ["Size?", "1000", "LRU"]]);
    expect(list[1]!.under!.uid).toBe(list[0]!.uid);
    expect(list[0]!.agent).toEqual({ repo: "r", branch: "feat-cache" });

    // The same question under the same parent updates the record: no second row.
    await decisions.recordFromRun({ ...run, structured: structured(["Q: Cache? | Options: LRU; LFU | Chose: 2 | Why: Hot keys. | Under: -"]) });
    list = await decisions.list(t.id);
    expect(list.length).toBe(2);
    expect(list[0]!.chosen).toBe("LFU");

    // The user chooses LRU back... first LFU→LRU is a change. Then the agent cannot change it.
    const sent: string[] = [];
    const send: decisions.RedoSender = async (_owner, _task, _uid, agent, text) => { sent.push(`${agent?.branch}: ${text}`); return "Sent to r/feat-cache."; };
    const r = await decisions.choose(t.id, list[0]!.uid, "LRU", { send });
    expect(r.sent).toBe("Sent to r/feat-cache.");
    expect(r.decisions[0]).toMatchObject({ chosen: "LRU", operator: { was: "LFU" } });
    expect(sent.length).toBe(1);
    expect(sent[0]).toContain("feat-cache: [decision changed]");
    expect(sent[0]).toContain("- You chose: LFU\n- The user chose: LRU");
    await decisions.recordFromRun({ ...run, structured: structured(["Q: Cache? | Options: LRU; LFU | Chose: 2 | Under: -"]) });
    expect((await decisions.list(t.id))[0]!.chosen).toBe("LRU");

    // An own option joins the list; a failed send keeps the choice and says why.
    const own = await decisions.choose(t.id, list[0]!.uid, "No cache", { send: async () => { throw new Error("bridge down"); } });
    expect(own.sent).toBe("Not sent: bridge down");
    expect(own.decisions[0]).toMatchObject({ chosen: "No cache", options: ["LRU", "LFU", "No cache"], operator: { was: "LFU" } });
  });

  test("D2: GET lists, POST choose refuses bad input, and a named agent's run records nothing", async () => {
    const t = await tasks.create({ title: "Pick" });
    await tasks.linkWorkstream([t.id], "r", "feat-x", "test");
    await decisions.store(t.id, null, [{ question: "A or B?", options: ["A", "B"], chosen: "A" }]);
    const call = (method: string, path: string, body: Record<string, unknown> = {}) =>
      handleTasks(new Request(`http://x${path}`, { method }), new URL(`http://x${path}`), body);
    const got = await (await call("GET", `/api/tasks/${t.id}/decisions`))!.json() as { decisions: TaskDecision[] };
    expect(got.decisions.map((x) => x.question)).toEqual(["A or B?"]);
    const uid = got.decisions[0]!.uid;
    const same = await call("POST", `/api/tasks/${t.id}/decisions/${uid}/choose`, { option: "A" });
    expect(same!.status).toBe(400);
    expect((await same!.json() as { error: string }).error).toBe("that option is already chosen");
    expect((await call("POST", `/api/tasks/${t.id}/decisions/d999999/choose`, { option: "B" }))!.status).toBe(404);
    expect(await decisions.recordFromRun({ options: { repo: "@orca", branch: "orchestrator" }, structured: structured(["Q: x? | Options: a; b | Chose: 1"]) })).toBe(0);
  });
});
