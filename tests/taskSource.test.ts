// The source of a task (shared/taskSource.ts, docs/design/task-first.md §13): the stored marker, the
// --source flag, which messages of a wake count as the user's, and the wake prompt's ids and rule.
import { expect, test } from "bun:test";
import { briefSourceSection, ownWords, parseSourceFlag, sourceLink, splitSource, wakeSource, withSource } from "../shared/taskSource";
import { newTaskMessage, orchestratorPrompt, TASKS_FROM_USER, WORKER_EVENT_MARKER } from "../web/src/workstream";

const outside = "[external message] via discord · from Ana · grant: ask\n~~~external\nadd a cache\n~~~";
const report = `${WORKER_EVENT_MARKER} r/x "X" — done\nOutcome: Done.`;

test("TSRC1: the marker round-trips, keeps only references, and a new text keeps the source", () => {
  const src = { messageIds: [12, 13], wakeRunId: "run-1", agent: "chief", messages: [{ id: 12, text: "x" }], link: "/x" };
  const stored = withSource("Add a cache", src);
  expect(stored).toBe('Add a cache\n\n<!-- orca:source {"m":[12,13],"run":"run-1","agent":"chief"} -->');
  expect(splitSource(stored)).toEqual({ text: "Add a cache", source: { messageIds: [12, 13], wakeRunId: "run-1", agent: "chief" } });
  expect(splitSource(withSource("", { messageIds: [5] }))).toEqual({ text: "", source: { messageIds: [5] } });
  expect(withSource(stored, splitSource(stored).source)).toBe(stored); // idempotent
  expect(withSource("Plain", undefined)).toBe("Plain");
  expect(splitSource("Plain\n\n<!-- orca:source {not json} -->")).toEqual({ text: "Plain" });
  expect(sourceLink({ messageIds: [12], wakeRunId: "run-1", agent: "assistant" })).toBe("/orchestrator?agent=assistant&turn=run-1&message=12");
});

test("TSRC2: --source takes ids, none or --no-source; a bad value throws", () => {
  expect(parseSourceFlag({})).toBeUndefined();
  expect(parseSourceFlag({ source: "12" })).toEqual({ ids: [12] });
  expect(parseSourceFlag({ source: ["#12", "m13,12"] })).toEqual({ ids: [12, 13] });
  expect(parseSourceFlag({ source: "none" })).toEqual({ off: true });
  expect(parseSourceFlag({ "no-source": "" })).toEqual({ off: true });
  expect(() => parseSourceFlag({ source: "t3" })).toThrow("--source must be a message id");
  expect(() => parseSourceFlag({ source: "" })).toThrow("--source needs a message id");
});

test("TSRC3: only the user's own chat messages are a wake's source", () => {
  expect(wakeSource({ runId: "r", messages: [report, "add a cache", outside, "[from assistant] hi"], ids: [1, 2, 3, 4], agent: "chief" }))
    .toEqual({ messageIds: [2], wakeRunId: "r", agent: "chief" });
  expect(wakeSource({ runId: "r", messages: [report, outside], ids: [1, 2] })).toBeUndefined();
  expect(briefSourceSection([{ id: 1, missing: true }])).toBe("");
  expect(briefSourceSection([{ id: 1, text: "line one\nline two" }])).toContain("## The user's words\nThe user's own message");
  expect(briefSourceSection([{ id: 1, text: "line one\nline two" }])).toEndWith("> line one\n> line two");
});

test("TSRC4: the wake prompt lists the user's message ids and the task rule", () => {
  const p = orchestratorPrompt({ fresh: false, board: "(empty)", messages: [report, "add a cache", outside, "and fix the docs"], ids: [1, 2, 3, 4] });
  expect(p).toContain("## Tasks\n" + TASKS_FROM_USER);
  expect(p).toContain("Message ids of the user's messages above (for --source): #2, #4.");
  expect(p).toContain("--source <message id>|none");
  // Without ids (an older caller), no id line.
  expect(orchestratorPrompt({ fresh: false, board: "(empty)", messages: ["add a cache"] })).not.toContain("Message id");
});

test("TSRC5: a task-entry message is the user's own, a wake's source, and its words drop the [new task] line", () => {
  const ask = newTaskMessage("the deploy is slow, look at it");
  expect(wakeSource({ runId: "r", messages: [report, ask], ids: [1, 2] })).toEqual({ messageIds: [2], wakeRunId: "r" });
  expect(ownWords(ask)).toBe("the deploy is slow, look at it");
  // The rule rides every wake of an agent that may spawn: one task, the agent picks repo, kind and owner, or asks.
  const p = orchestratorPrompt({ fresh: false, board: "(empty)", messages: [ask], ids: [2] });
  expect(p).toContain("opens with `[new task]`");
  expect(p).toContain("make exactly ONE task for it");
  expect(p).toContain("Message id of the user's messages above (for --source): #2."); // one message: singular
});
