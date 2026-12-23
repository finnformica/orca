// The Tasks page, Orca's home page (views/Tasks.tsx; docs/design/task-first.md phase 2). The rules are
// pure (web/src/lib/taskView.ts) and checked first; then the page and a task's own page run against
// the fake api (tests/apiFake.ts) in a real DOM: the rows with state, owner, agents and PRs (CI from
// the board), done hidden until Show done, filters in the URL, an agent's chat one click away, Mark
// done with its delivery rule, Link a PR, and New task. Then the shared agent parts (views/AgentParts.tsx)
// both ways: a task's linked worker drawn with the Agents rows' parts, and an Agents row's expand and
// the agent page's Tasks field listing the tasks its agent works on.
import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { getDefaultStore } from "jotai";
import { apiFake } from "./apiFake";
import * as store from "@/store";
import { App } from "@/App";
import { navigate } from "@/lib/route";
import { addNewOpenAtom, orchestratorOpenAtom, orchestratorPrefillAtom, orchestratorTabAtom, quickAskOpenAtom } from "@/lib/atoms";
import { endTypeahead } from "@/lib/orchestratorOpen";
import { EMPTY_TASK_QUERY, agentKey, agentLabel, agentRef, agentRow, agentTarget, filterTasks, mainReport, maintenanceRun, newestReport, outcomeMarkdown, parseTaskQuery, prsBesideAgents, readableLines, structureMarkdown, taskFacets, taskFinished, taskPrs, taskQueryString, taskStatus, taskSummary, taskWhat, tasksByAgent } from "@/lib/taskView";
import { OUTCOME_CONTRACT, outcomeSummary, parseAgentOutcome } from "../shared/agent";
import { agentReportLine } from "@/workstream";
import type { TaskView } from "../shared/tasks";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const flush = () => new Promise((r) => setTimeout(r, 0));
const NOW = Date.now();

const task = (o: Partial<TaskView>): TaskView => ({
  id: 1, title: "t", text: "", kind: "code", status: "pending", origin: "user", createdAt: NOW, updatedAt: NOW, agents: [], prs: [], shown: "pending", ...o,
});

describe("task view rules (pure)", () => {
  const tasks = [
    task({ id: 1, title: "Pending one", updatedAt: NOW - 5 }),
    task({ id: 2, title: "Working", status: "in_progress", shown: "in progress", owner: "chief", repo: "r", updatedAt: NOW - 9 }),
    task({ id: 3, title: "Awaiting", status: "done", shown: "awaiting delivery", repo: "r" }),
    task({ id: 4, title: "Shipped", status: "done", shown: "done", kind: "research" }),
    task({ id: 5, title: "Merged under it", status: "in_progress", shown: "done", repo: "r", updatedAt: NOW - 1 }), // older than 4: newest first
  ];

  test("the default view hides finished tasks, keeps a done task that awaits its PR, and orders by state then newest", () => {
    expect(taskFinished(tasks[2]!)).toBe(false);
    expect(taskFinished(tasks[4]!)).toBe(true); // its PR merged: done, whatever the stored status
    expect(filterTasks(tasks, EMPTY_TASK_QUERY).map((t) => t.id)).toEqual([2, 3, 1]);
    expect(filterTasks(tasks, { ...EMPTY_TASK_QUERY, done: true }).map((t) => t.id)).toEqual([2, 3, 1, 4, 5]);
    // A status filter that names done shows it with done hidden; families AND, values OR.
    expect(filterTasks(tasks, { ...EMPTY_TASK_QUERY, status: ["done"] }).map((t) => t.id)).toEqual([4, 5]);
    expect(filterTasks(tasks, { ...EMPTY_TASK_QUERY, repo: ["r"], owner: ["user"] }).map((t) => t.id)).toEqual([3]);
    expect(filterTasks(tasks, { ...EMPTY_TASK_QUERY, repo: [""], done: true }).map((t) => t.id)).toEqual([1, 4]);
  });

  test("the view is a link: the query round-trips through the URL, unknown values drop", () => {
    const q = { status: ["in progress" as const], kind: ["code"], repo: ["r"], owner: ["chief"], done: true };
    expect(parseTaskQuery(taskQueryString(q))).toEqual(q);
    expect(taskQueryString(EMPTY_TASK_QUERY)).toBe("");
    expect(parseTaskQuery("?status=nope,pending&kind=cooking")).toEqual({ ...EMPTY_TASK_QUERY, status: ["pending"] });
  });

  test("facets count every loaded task; finished counts the hidden ones", () => {
    const f = taskFacets(tasks);
    expect(f.repo).toEqual([["", 2], ["r", 3]]);
    expect(f.owner).toEqual([["chief", 1], ["user", 4]]);
    expect(f.finished).toBe(2);
  });

  test("an agent's chat: a named agent opens its tab; a worker its agent page's Chat tab", () => {
    expect(agentTarget({ repo: "@orca", branch: "orchestrator" }, [])).toEqual({ agent: "chief" });
    expect(agentTarget({ repo: "@orca", branch: "research" }, [])).toEqual({ agent: "research" });
    // No board row (a closed worker, an errand): no agent page, so the conversation modal.
    expect(agentTarget({ repo: "r", branch: "feat/x" }, [])).toEqual({ chat: { repo: "r", branch: "feat/x" } });
    expect(agentTarget({ repo: "@errand", branch: "t12" }, [])).toEqual({ chat: { repo: "@errand", branch: "t12" } });
    expect(agentLabel({ repo: "@errand", branch: "t12" }, [])).toBe("errand t12");
    expect(agentTarget({ repo: "r", branch: "feat-x" }, [{ repo: "r", branch: "feat-x", lane: "IN_REVIEW", prNumber: 7 }])).toEqual({ path: "/r/prs/7/chat" });
    expect(agentRef({ repo: "@orca", branch: "orchestrator" })).toBe("chief");
    expect(agentRef({ repo: "r", branch: "feat-x" })).toBe("r/feat-x");
  });
});

describe("tasks and agents, both ways (pure)", () => {
  const link = (repo: string, branch: string, id = 1) => ({ workstreamId: id, repo, branch, archived: false, linkedAt: NOW, linkedBy: "user" });

  test("tasksByAgent: each session's tasks in page order (work in hand first, finished last), a double link once", () => {
    const tasks = [
      task({ id: 1, title: "Shipped", status: "done", shown: "done", agents: [link("r", "feat-a")] }),
      task({ id: 2, title: "Working", status: "in_progress", shown: "in progress", agents: [link("r", "feat-a"), link("r", "feat-a", 2)] }),
      task({ id: 3, title: "Other", agents: [link("r", "feat-b"), link("@orca", "orchestrator")] }),
    ];
    const by = tasksByAgent(tasks);
    expect(by.get(agentKey("r", "feat-a"))!.map((t) => t.id)).toEqual([2, 1]);
    expect(by.get(agentKey("r", "feat-b"))!.map((t) => t.id)).toEqual([3]);
    expect(by.get(agentKey("@orca", "orchestrator"))!.map((t) => t.id)).toEqual([3]);
    expect(by.get(agentKey("r", "feat"))).toBeUndefined(); // no prefix match: "r\0feat" is not "r\0feat-a"
  });

  test("agentRow: a worker's live board row; a named agent or an errand has none", () => {
    const rows = [{ repo: "r", branch: "feat-a", prNumber: 4 }, { repo: "@orca", branch: "orchestrator" }];
    expect(agentRow(link("r", "feat-a"), rows)).toBe(rows[0]);
    expect(agentRow(link("@orca", "orchestrator"), rows)).toBeUndefined();
    expect(agentRow(link("@errand", "t4"), rows)).toBeUndefined();
    expect(agentRow(link("r", "gone"), rows)).toBeUndefined();
  });

  test("prsBesideAgents: a PR a linked worker's row draws is not listed again; others stay", () => {
    const t = { agents: [link("r", "feat-a")], prs: [{ repo: "r", number: 4 }, { repo: "r", number: 9 }, { repo: "s", number: 4 }] };
    expect(prsBesideAgents(t, [{ repo: "r", branch: "feat-a", prNumber: 4 }])).toEqual([{ repo: "r", number: 9 }, { repo: "s", number: 4 }]);
    expect(prsBesideAgents(t, [])).toEqual(t.prs); // no board row: every PR stays a chip
  });

  test("taskStatus: ONE status; a live worker decides it only while the task is in progress, the most urgent one first", () => {
    const inProgress = { shown: "in progress" as const };
    expect(taskStatus(inProgress, [])).toEqual({ label: "In progress" });
    expect(taskStatus(inProgress, ["neutral"])).toEqual({ label: "In progress" }); // an idle worker adds nothing
    expect(taskStatus(inProgress, ["running"])).toEqual({ label: "Running", tone: "running" });
    expect(taskStatus(inProgress, ["running", "failed", "attention"])).toEqual({ label: "Error", tone: "failed" });
    expect(taskStatus({ shown: "awaiting delivery" }, ["running"])).toEqual({ label: "Awaiting delivery" });
    expect(taskStatus({ shown: "done" }, [])).toEqual({ label: "Done" });
  });

  test("taskPrs: the linked PRs, then a live worker's PR the task does not list yet, each once", () => {
    const t = { agents: [{ repo: "r", branch: "feat-a" }, { repo: "r", branch: "feat-b" }], prs: [{ repo: "r", number: 4, via: "branch" as const }] };
    const rows = [{ repo: "r", branch: "feat-a", prNumber: 4 }, { repo: "r", branch: "feat-b", prNumber: 7, prUrl: "https://x/7", title: "B", lane: "DONE" }];
    expect(taskPrs(t, rows)).toEqual([{ repo: "r", number: 4, via: "branch" }, { repo: "r", number: 7, url: "https://x/7", title: "B", branch: "feat-b", state: "MERGED", via: "branch" }]);
    expect(taskPrs(t, [])).toEqual(t.prs);
  });

  test("agentReportLine: an error first, else the outcome's first readable line, else the raw result; nothing before a run ends", () => {
    expect(agentReportLine({})).toBeUndefined();
    expect(agentReportLine({ agentOutcome: { outcome: "## Fixed\n**Safari** login works." } })).toEqual({ text: "Fixed", error: false });
    expect(agentReportLine({ agentResult: "Pushed two commits.\nMore." })).toEqual({ text: "Pushed two commits.", error: false });
    expect(agentReportLine({ agentStatus: "error", agentError: "exit 1: tsc failed", agentResult: "old" })).toEqual({ text: "exit 1: tsc failed", error: true });
    expect(agentReportLine({ agentResult: "x".repeat(200) }, 20)!.text).toHaveLength(20);
    // No live run (a restarted bridge): the newest finished turn's outcome, else its response.
    const transcript = [{ finishedAt: 1, response: "Old." }, { finishedAt: 2, response: "raw", structured: { outcome: "Merged the fix." } }, { response: "" }];
    expect(agentReportLine({ transcript })).toEqual({ text: "Merged the fix.", error: false });
    expect(agentReportLine({ transcript: [{ finishedAt: 1, response: "Opened PR 12." }] })).toEqual({ text: "Opened PR 12.", error: false });
    expect(agentReportLine({ transcript: [{ response: "▋ working" }] })).toBeUndefined(); // not finished
    // A report that opens with What / Why / How says what changed on its How line.
    const fix = parseAgentOutcome("## Outcome\n- What: login broke.\n- Why: a stale cookie.\n- How: cleared it in PR 12.\nMore text.")!;
    expect(agentReportLine({ agentOutcome: fix })).toEqual({ text: "cleared it in PR 12.", error: false });
  });

  test("the report format asks for What / Why / How, and the parser reads them (bullet, bold, a wrapped line)", () => {
    expect(OUTCOME_CONTRACT).toMatch(/^What: .*\nWhy: .*\nHow: /m);
    const o = parseAgentOutcome([
      "## Outcome", "- **What:** The task page had no summary.", "- **Why**: nobody asked the worker for a cause.",
      "- How: added the lines", "  and a card on the page.", "The rest of the outcome.", "## Commits", "- abc123 Add it",
    ].join("\n"))!;
    expect(o.summary).toEqual({ what: "The task page had no summary.", why: "nobody asked the worker for a cause.", how: "added the lines and a card on the page." });
    expect(o.outcome).toContain("The rest of the outcome.");
    // An old report has none: no summary field at all.
    expect(parseAgentOutcome("## Outcome\nFixed it.")!.summary).toBeUndefined();
    expect(outcomeSummary("What happened is unclear.")).toBeUndefined(); // "What" with no colon is prose
  });

  test("taskSummary: the task report first, else the worker's main-change run; What falls back to the task", () => {
    const fixed = parseAgentOutcome("## Outcome\nWhat: CI red.\nWhy: a flaky test.\nHow: fixed the wait.\n## Decisions\n- Kept the timeout.\n## Remaining\n- None")!;
    const done = { shown: "done" as const, title: "Fix CI", text: "The build is red on main." };
    const rep = (label: string, at: number, outcome?: typeof fixed, response?: string) =>
      ({ label, at, running: false, outcome, response, main: { at, outcome, response, commits: true } });
    const sum = taskSummary(done, [rep("old", 1, undefined, "Earlier try."), rep("fix-ci", 2, fixed)], false)!;
    expect(sum).toMatchObject({ what: "CI red.", why: "a flaky test.", how: "fixed the wait." });
    expect(sum.full.map((f) => f.label)).toEqual(["fix-ci", "old"]); // newest first
    expect(sum.full[0]!.body).toContain("### Decisions\n\n- Kept the timeout.");
    // The report is the main run in full, one header per section; it is the marked source in `full`.
    expect(sum.label).toBe("fix-ci");
    expect(sum.report).toBe("### What\n\nCI red.\n\n### Why\n\na flaky test.\n\n### How\n\nfixed the wait.\n\n### Decisions\n\n- Kept the timeout.");
    expect(sum.full.filter((f) => f.primary).map((f) => f.label)).toEqual(["fix-ci"]);
    // The task's own report wins, line by line.
    expect(taskSummary({ ...done, report: "What: a.\nHow: c." }, [rep("w", 2, fixed)], false)).toMatchObject({ what: "a.", why: "a flaky test.", how: "c." });
    // An old report: What is the task, How its first two readable lines, markdown marks off.
    expect(taskSummary({ ...done, report: "## Done\n- **Moved** the job.\n```\ncode\n```\n> Checked it.\nMore." }, [], false))
      .toMatchObject({ what: "Fix CI: The build is red on main.", why: undefined, how: "Done Moved the job." });
    // While a worker of an open task runs there is no summary; idle, there is. Nothing to read: none.
    const open = { shown: "in progress" as const };
    expect(taskSummary(open, [rep("w", 2, fixed)], true)).toBeUndefined();
    expect(taskSummary(open, [{ ...rep("w", 2, fixed), running: true }], false)).toBeUndefined();
    expect(taskSummary(open, [rep("w", 2, fixed)], false)?.how).toBe("fixed the wait.");
    expect(taskSummary({ shown: "awaiting delivery" }, [{ ...rep("w", 2, fixed), running: true }], false)?.what).toBe("CI red.");
    expect(taskSummary(done, [], false)).toBeUndefined();
    expect(readableLines("a\n\nb", 1)).toEqual(["a"]);
    // The task's What is its title and first sentence when short, else the title, so Why and How still show.
    expect(taskWhat({ title: "Cache", text: "Add a cache. Then more words." })).toBe("Cache: Add a cache.");
    expect(taskWhat({ title: "Cache", text: "x".repeat(300) })).toBe("Cache");
    expect(taskWhat({ title: "Cache", text: "Cache" })).toBe("Cache");
    expect(taskWhat({ text: "y".repeat(300) })).toHaveLength(100);
  });

  test("structureMarkdown / outcomeMarkdown: a header per section, from bold labels, What: lines and headings; code stays", () => {
    expect(structureMarkdown("Fix the page.\n\n**What:** x\n**Why**: y\n- How: z\n  more\n\n**Decisions**\n- a\n\n## Boundaries\nWeb only.\n**How** to do it is open.\n```\nWhat: code\n```"))
      .toBe("Fix the page.\n\n### What\n\nx\n\n### Why\n\ny\n\n### How\n\nz\nmore\n\n### Decisions\n\n- a\n\n### Boundaries\n\nWeb only.\n**How** to do it is open.\n```\nWhat: code\n```");
    expect(structureMarkdown("What happened is unclear.")).toBe("What happened is unclear."); // prose, no colon
    // An Outcome section: the prose after What / Why / How is This run.
    expect(structureMarkdown("## Outcome\nWhat: a.\nHow: b.\nChanged x.ts.")).toBe("### What\n\na.\n\n### How\n\nb.\n\n### This run\n\nChanged x.ts.");
    const o = parseAgentOutcome("Body.\n## Outcome\nWhat: CI red.\nWhy: flaky.\nHow: fixed.\nThen changed a.ts.\n## Verification\n- tests ok\n## Decisions\n- Kept.\n## Remaining\n- Docs.\n## Commits\n- abc Fix")!;
    expect([...outcomeMarkdown(o).matchAll(/^### (.+)$/gm)].map((m) => m[1])).toEqual(["What", "Why", "How", "This run", "Remaining", "Decisions", "Verification", "Commits"]);
    expect(outcomeMarkdown(o, { what: "The task." })).toStartWith("### What\n\nThe task.\n\n### This run\n\nThen changed a.ts.");
  });

  test("a task whose last run is a CI fix: the summary is the main change, not the fix", () => {
    const main = "## Outcome\nWhat: no cache.\nWhy: every read hit the database.\nHow: added a read cache in PR 31.\n## Commits\n- abc123 Add the cache";
    const lint = "## Outcome\nWhat: lint failed.\nWhy: an unused import.\nHow: removed it.\n## Commits\n- def456 Fix lint";
    const shot = "## Outcome\nWhat: screenshots.\nHow: took two.\n## Commits\n- None";
    const turn = (instruction: string, response: string, at: number) => ({ instruction, response, structured: parseAgentOutcome(response), startedAt: at - 1, finishedAt: at });
    const turns = [
      turn("Fix CI: the cache reads are too slow.", main, 2), // the brief: always the main change, even when it says "fix CI"
      turn("Address the PR: conflicts, CI, review", lint, 4),
      turn("The repo's check command failed after your last commit. Output: …", lint, 5),
      turn("Fix the lint errors on the PR.", lint, 6),
      turn("Take screenshots of the page with orca-shot.", shot, 7),
    ];
    expect(turns.map(maintenanceRun)).toEqual([true, true, true, true, true]); // by its text alone the brief reads as a fix too
    expect(mainReport(turns)).toMatchObject({ at: 2, commits: true });
    const rep = newestReport("cache", turns)!;
    expect(rep.at).toBe(7); // the newest run is still the agent's last report
    const sum = taskSummary({ shown: "done", title: "Cache reads" }, [rep], false)!;
    expect(sum).toMatchObject({ what: "no cache.", why: "every read hit the database.", how: "added a read cache in PR 31." });
    expect(sum.full.map((f) => f.label)).toEqual(["cache · main change", "cache"]);
    // A later run that changes the approach and commits wins over the brief.
    const redo = turn("Use an LRU cache instead.", main.replace("a read cache", "an LRU cache"), 8);
    expect(taskSummary({ shown: "done" }, [newestReport("cache", [...turns, redo])!], false)!.how).toBe("added an LRU cache in PR 31.");
    // A later run with no commit does not replace a run that committed.
    const talk = turn("Why did you pick a TTL of 60 s?", "## Outcome\nWhat: a question.\nHow: answered it.\n## Commits\n- None", 9);
    expect(mainReport([...turns, talk])).toMatchObject({ at: 2 });
    // Only fix runs after the brief and the brief has no text: no main run, What from the task.
    expect(mainReport([turn("Fix CI.", "", 1), turn("Fix CI.", lint, 2)])).toBeUndefined();
    expect(taskSummary({ shown: "done", title: "Cache reads" }, [newestReport("w", [turn("Go.", "", 1), turn("Fix CI.", lint, 2)])!], false))
      .toMatchObject({ what: "Cache reads", why: undefined, how: undefined });
  });

  test("newestReport: the newest finished turn with text; running while the newest turn is open", () => {
    const turns = [{ finishedAt: 5, response: "Done." }, { finishedAt: 6, response: "" }, { response: "" }];
    expect(newestReport("w", turns)).toEqual({ label: "w", at: 5, running: true, outcome: undefined, response: "Done.", main: { at: 5, outcome: undefined, response: "Done.", commits: false } });
    expect(newestReport("w", [])).toBeUndefined();
  });
});

// ---- the page ----

let root: Root | undefined;
let container: HTMLElement | undefined;
async function open(path: string) {
  navigate(path);
  container = document.createElement("div");
  document.body.appendChild(container);
  await act(async () => { root = createRoot(container!); root.render(<App />); await flush(); await flush(); });
  await act(async () => { await store.refresh(); await flush(); await flush(); });
}
afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  document.body.innerHTML = "";
  apiFake.reset();
  // A named agent's link opens the orchestrator: close it and end its typeahead capture, which holds
  // letter keys for a while, so the next test file starts with no overlay and live shortcuts.
  endTypeahead();
  const s = getDefaultStore();
  for (const a of [orchestratorOpenAtom, addNewOpenAtom, quickAskOpenAtom]) s.set(a, false);
  s.set(orchestratorTabAtom, "");
  s.set(orchestratorPrefillAtom, null);
  localStorage.clear();
  await act(async () => { await store.refresh(); });
  navigate("/");
});
const all = (slot: string, within: ParentNode = document) => [...within.querySelectorAll<HTMLElement>(`[data-slot="${slot}"]`)];
const one = (slot: string, within: ParentNode = document) => all(slot, within)[0];
const click = async (el: HTMLElement) => act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); await flush(); await flush(); });
const waitFor = async <T,>(get: () => T | undefined | null): Promise<T> => {
  for (let i = 0; i < 60; i++) { const v = get(); if (v) return v; await act(async () => { await new Promise((r) => setTimeout(r, 10)); }); }
  throw new Error("never appeared");
};
const type = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  await flush();
});
const rows = () => all("task-row");
// A ⋯ dropdown: Radix opens it on a mouse pointerdown; an item runs on its click.
const pointer = async (el: Element, type: string, o: PointerEventInit = {}) => { await act(async () => { el.dispatchEvent(new PointerEvent(type, { bubbles: true, ...o })); await flush(); }); };
const menuOpen = async (trigger: HTMLElement) => { await pointer(trigger, "pointerdown", { button: 0, pointerType: "mouse" }); await waitFor(() => document.body.querySelector('[data-slot="task-actions-dropdown"]')); };
const menuItems = () => [...document.body.querySelector('[data-slot="task-actions-dropdown"]')!.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((i) => i.textContent?.trim());
const menuPick = async (label: string) => {
  const el = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent?.trim() === label)!;
  expect(el).toBeDefined();
  await pointer(el, "pointerdown", { button: 0 });
  await act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles: true })); await flush(); await flush(); });
};
const DIFF = [
  "diff --git a/web/src/a.ts b/web/src/a.ts", "index 1..2 100644", "--- a/web/src/a.ts", "+++ b/web/src/a.ts",
  "@@ -1,2 +1,3 @@", " keep", "-old", "+new", "+more", "",
].join("\n");

function seed() {
  apiFake.agentsData = [{ branch: "feat-ci", worktreePath: "/wt/feat-ci", agentStatus: "running", agentResult: "Fixed the Safari login.\nTwo commits." }];
  apiFake.prsData = [{ number: 8, title: "feat", branch: "feat-ci", url: "https://x/8", state: "OPEN", isDraft: false, ciStatus: "failing", reviewStatus: "review_required", mergeable: "MERGEABLE", autoMergeEnabled: false, previewUrl: "https://preview/8", additions: 12, deletions: 3 }];
  apiFake.enrichmentData.set("r::feat-ci", { mergeWhenGreen: { by: "orchestrator", at: NOW }, orchStatus: { plan: "Fix Safari", waitingOn: "CI" } });
  apiFake.tasksData = [
    task({
      id: 1, title: "Fix the login", text: "The login **breaks** on Safari.", status: "in_progress", shown: "in progress", repo: "r", owner: "chief", note: "Found the cause.",
      agents: [
        { workstreamId: 10, repo: "r", branch: "feat-ci", archived: false, linkedAt: NOW, linkedBy: "user" },
        { workstreamId: 11, repo: "@orca", branch: "research", archived: false, linkedAt: NOW, linkedBy: "user" },
      ],
      prs: [{ repo: "r", number: 8, state: "OPEN", url: "https://x/8", title: "feat", via: "branch" }],
    }),
    task({ id: 2, title: "Read the logs", kind: "research", updatedAt: NOW - 1000 }),
    task({ id: 3, title: "Old work", status: "done", shown: "done", report: "Done by hand.", updatedAt: NOW - 5000 }),
  ];
}

describe("the Tasks page", () => {
  test("is the home page: short rows with ONE status, quick actions and a ⋯, the PRs with their size and the worker's status line; done hidden until Show done", async () => {
    seed();
    await open("/");
    expect(one("tasks-page")).toBeDefined();
    await waitFor(() => rows().length === 2);
    expect(rows().map((r) => r.dataset.task)).toEqual(["1", "2"]); // in progress first; done is hidden
    const first = rows()[0]!;
    expect(one("task-title", first)!.textContent).toBe("Fix the login");
    // ONE status: the task is in progress and its worker runs, so the row says Running (a spinner),
    // never an "in progress" chip beside the worker's own state.
    const state = one("task-state", first)!;
    expect(state.textContent).toBe("Running");
    expect(state.dataset.shown).toBe("in progress");
    expect(one("run-spinner", state)).toBeDefined();
    expect(all("run-spinner", first)).toHaveLength(1);
    expect(all("status-trigger", first)).toHaveLength(1);
    // No clutter: no agent chips, kind, owner or "From your message" on the row.
    for (const slot of ["task-agent", "task-kind", "task-owner", "task-source", "agent-signals"]) expect(one(slot, first)).toBeUndefined();
    // The PR: the board's parts (state pill, merge mark, CI, preview link) and its size.
    const pr = one("task-pr", first)!;
    expect(pr.querySelector("a")!.getAttribute("href")).toBe("https://x/8");
    expect(one("state-pill", pr)!.textContent).toBe("In review");
    expect(one("merge-mark", pr)!.textContent).toBe("Merge when green");
    expect(one("ci-chip", pr)!.dataset.status).toBe("failing");
    expect(one("pr-preview-inline", pr)!.getAttribute("href")).toBe("https://preview/8");
    expect(one("task-diff-stat", pr)!.textContent).toBe("+12−3");
    // No text line under the title (Finn): no report line, no `orca status` line.
    expect(one("report-line", first)).toBeUndefined();
    expect(one("orch-status", first)).toBeUndefined();
    expect(first.children).toHaveLength(2); // the title line and the PR line only
    // The status stands alone on the title line. The Agents row's quick actions for the PR (CI is red:
    // Address PR, off while its agent runs), then the ⋯, sit under it, at the right of the PR line.
    const [titleLine, prLine] = [...first.children] as HTMLElement[];
    expect(one("task-row-actions", titleLine!)).toBeUndefined();
    const actions = one("task-row-actions", prLine!)!;
    expect(prLine!.contains(one("task-prs", first)!)).toBe(true);
    const quick = one("task-row-quick", actions)!;
    expect(quick.querySelector('[data-quick-action="addressPr"]')).not.toBeNull();
    expect(quick.compareDocumentPosition(one("task-actions-trigger", actions)!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // No PR line: the ⋯ stays beside the status (no PR, no agent: only Close task in it).
    expect(one("task-actions-trigger", one("task-row-actions", rows()[1]!)!)).toBeDefined();
    expect(one("task-row-quick", rows()[1]!)).toBeUndefined();
    // A task with no worker keeps its shown state.
    expect(one("task-state", rows()[1]!)!.textContent).toBe("Pending");
    // Show done: the finished task joins, and the URL says so.
    await click(one("task-show-done")!.querySelector<HTMLElement>('[data-slot="switch"]')!);
    expect(location.search).toBe("?done=1");
    expect(rows().map((r) => r.dataset.task)).toEqual(["1", "2", "3"]);
  });

  test("a task with many PRs keeps one quick-action group per PR line, never one strip of every icon", async () => {
    // t1277 (Finn's report): 14 linked PRs each with their own quick actions once read all together
    // in one row. Three PRs here is enough to prove the row no longer merges them.
    const n = 3;
    apiFake.prsData = Array.from({ length: n }, (_, i) => ({
      number: 200 + i, title: `pr${i}`, branch: `b${i}`, url: `https://x/${200 + i}`, state: "OPEN", isDraft: false,
      ciStatus: "failing", reviewStatus: "review_required", mergeable: "MERGEABLE", autoMergeEnabled: false,
    }));
    apiFake.tasksData = [
      task({
        id: 7, title: "Duplication audit", status: "in_progress", shown: "in progress", repo: "r",
        prs: Array.from({ length: n }, (_, i) => ({ repo: "r", number: 200 + i, state: "OPEN", url: `https://x/${200 + i}`, title: `pr${i}`, branch: `b${i}`, via: "link" as const })),
      }),
    ];
    await open("/");
    await waitFor(() => rows().length === 1);
    const row = rows()[0]!;
    const prRows = all("task-pr-row", row);
    expect(prRows).toHaveLength(n); // one line per PR, not one shared strip
    // Every PR's CI is failing: every line gets its own Address PR, each inside that line alone.
    prRows.forEach((prRow) => {
      const quick = one("task-row-quick", prRow);
      expect(quick).toBeDefined();
      expect(quick!.querySelectorAll('[data-quick-action="addressPr"]')).toHaveLength(1);
    });
    // The whole row carries only ONE task-level ⋯, on the last PR's line.
    expect(all("task-actions-trigger", row)).toHaveLength(1);
    expect(one("task-actions-trigger", prRows[n - 1]!)).toBeDefined();
    expect(one("task-actions-trigger", prRows[0]!)).toBeUndefined();
  });

  test("a filter in the URL narrows the list; an empty view says so", async () => {
    seed();
    await open("/?kind=research");
    await waitFor(() => rows().length === 1);
    expect(rows()[0]!.dataset.task).toBe("2");
    expect(document.querySelector('[data-slot="task-filter"][data-group="kind"]')!.getAttribute("data-active")).toBe("1");
    act(() => navigate("/?owner=nobody", true));
    await waitFor(() => rows().length === 0 && one("task-list")!.textContent!.includes("No task matches this view."));
  });

  test("on a task's page, an agent link opens that agent's chat; a named agent opens its tab", async () => {
    seed();
    await open("/tasks/1");
    await waitFor(() => all("task-agent", one("task-agent-list") ?? document.body).length === 2);
    const [worker, named] = all("task-agent", one("task-agent-list"));
    await click(named!);
    expect(getDefaultStore().get(orchestratorTabAtom)).toBe("research");
    expect(location.pathname).toBe("/tasks/1");
    await click(worker!);
    expect(location.pathname).toBe("/r/prs/8/chat");
  });

  test("a task's page with a source shows 'From your message', linked to the orchestrator chat, which scrolls to the turn; the row does not", async () => {
    const now = Date.now();
    apiFake.tasksData = [task({
      id: 5, title: "Fix the flaky test",
      source: { messageIds: [12], wakeRunId: "wake-1", agent: "chief", link: "/orchestrator?agent=chief&turn=wake-1&message=12" },
    })];
    apiFake.turnsData.set("@orca::orchestrator", [{ id: "wake-1", provider: "claude", instruction: "fix the flaky test", prompt: "", response: "Spawned r/fix.", startedAt: now - 1000, finishedAt: now }]);
    const scrolled: string[] = [];
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) { scrolled.push(this.dataset.runId ?? ""); };
    await open("/");
    await waitFor(() => rows().length === 1);
    expect(one("task-source", rows()[0]!)).toBeUndefined();
    await click(rows()[0]!);
    const link = await waitFor(() => one("task-source"));
    expect(link.textContent).toBe("From your message");
    expect(link.getAttribute("href")).toBe("/orchestrator?agent=chief&turn=wake-1&message=12");
    await click(link);
    expect(location.pathname).toBe("/orchestrator");
    expect(location.search).toBe("?agent=chief&turn=wake-1&message=12");
    await waitFor(() => one("orchestrator-page"));
    await waitFor(() => scrolled.includes("wake-1"));
  });

  test("a task with no source shows no 'From your message' link", async () => {
    seed();
    await open("/tasks/1");
    await waitFor(() => one("task-heading")?.textContent?.includes("Fix the login"));
    expect(one("task-source")).toBeUndefined();
  });

  test("an errand (no board row) opens its recorded turns in the conversation modal, not a dead page", async () => {
    apiFake.tasksData = [task({
      id: 4, title: "Check the deploy", kind: "deploy", status: "in_progress", shown: "in progress",
      agents: [{ workstreamId: 12, repo: "@errand", branch: "t4", archived: false, linkedAt: NOW, linkedBy: "agent" }],
    })];
    await open("/tasks/4");
    const link = await waitFor(() => one("task-agent", one("task-agent-list") ?? document.body));
    expect(link.dataset.chat).toBe("@errand/t4");
    expect(link.textContent).toContain("errand t4");
    await click(link);
    expect(location.pathname).toBe("/tasks/4"); // no navigation: the agent has no page
    const dialog = await waitFor(() => document.querySelector<HTMLDialogElement>("dialog[open]"));
    expect(dialog.textContent).toContain("errand t4");
    // ✕ closes the modal: no open <dialog> is left behind for the next test file.
    await click(dialog.querySelector<HTMLElement>('button[aria-label="Close terminal"]')!);
    expect(document.querySelector("dialog[open]")).toBeNull();
  });

  test("a load failure shows the error and Retry, never a blank page", async () => {
    apiFake.tasksError = "database unreachable";
    await open("/");
    expect((await waitFor(() => one("task-load-error")))!.textContent).toContain("database unreachable");
  });
});

describe("a task's page", () => {
  test("a row opens it: text, note, agents and PRs; Mark done needs a delivery record", async () => {
    seed();
    apiFake.tasksData[1] = { ...apiFake.tasksData[1]!, text: "Look for 500s." };
    await open("/");
    await waitFor(() => rows().length === 2);
    await click(rows()[1]!);
    expect(location.pathname).toBe("/tasks/2");
    await waitFor(() => one("task-heading")?.textContent?.includes("Read the logs"));
    expect(document.querySelector('nav[aria-label="Breadcrumb"]')!.textContent).toContain("t2");
    // The request starts folded at its first line; Show opens it with the summary's headers.
    expect(one("task-text-preview")!.textContent).toBe("Look for 500s.");
    expect(one("task-text-full")).toBeUndefined();
    expect(one("task-agent-list")!.textContent).toContain("No agent works on it yet.");
    // No PR and no report: Mark done stays off until "It needs no merge".
    await click(one("task-done")!);
    const confirm = await waitFor(() => one("task-done-confirm") as HTMLButtonElement | undefined);
    expect(confirm.disabled).toBe(true);
    await click(one("task-done-nopr")!);
    expect((one("task-done-confirm") as HTMLButtonElement).disabled).toBe(false);
    await click(one("task-done-confirm")!);
    expect(apiFake.taskCalls).toContainEqual(["update", { id: 2, status: "done", noPr: true }]);
    await waitFor(() => one("task-state")?.textContent === "Done");
    expect(one("task-reopen")).toBeDefined();
  });

  test("Link a PR by number (the task's repo), link an agent, and unlink; the note saves", async () => {
    seed();
    await open("/tasks/1");
    await waitFor(() => one("task-heading")?.textContent?.includes("Fix the login"));
    expect(one("task-note")!.textContent).toContain("Found the cause.");
    expect(one("task-pr-list")!.textContent).toContain("from an agent's branch");
    // The PR card and the agent card draw the board's parts too: the state pill and CI on the PR,
    // the live state and the last report under the worker.
    const pr = one("task-pr", one("task-pr-list"))!;
    expect(pr.dataset.state).toBe("open");
    expect(pr.querySelector("a")!.getAttribute("href")).toBe("https://x/8");
    expect(one("state-pill", pr)!.textContent).toBe("In review");
    expect(one("ci-chip", pr)!.dataset.status).toBe("failing");
    const items = all("task-agent-item", one("task-agent-list"));
    expect(one("report-line", items[0]!)!.textContent).toBe("Fixed the Safari login.");
    expect(one("agent-signals", items[1]!)).toBeUndefined(); // a named agent has no board row
    const prForm = one("task-link-pr") as HTMLFormElement;
    await type(prForm.querySelector("input")!, "12");
    await act(async () => { prForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); await flush(); await flush(); });
    expect(apiFake.taskCalls).toContainEqual(["link", { id: 1, prs: ["r#12"] }]);
    await waitFor(() => all("task-pr", one("task-pr-list")).length === 2);
    const agentForm = one("task-link-agent") as HTMLFormElement;
    await type(agentForm.querySelector("input")!, "chief");
    await act(async () => { agentForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); await flush(); await flush(); });
    expect(apiFake.taskCalls).toContainEqual(["link", { id: 1, agents: ["chief"] }]);
    await waitFor(() => all("task-agent", one("task-agent-list")).length === 3);
    await click(all("task-unlink", one("task-agent-list"))[0]!);
    expect(apiFake.taskCalls).toContainEqual(["link", { id: 1, agents: ["r/feat-ci"], remove: true }]);
    // A PR row has no ✕: its ⋯ has the Agents row's items. A PR linked by hand unlinks there.
    expect(one("task-unlink", one("task-pr-list"))).toBeUndefined();
    const [boardPr, linked] = all("task-pr-actions", one("task-pr-list"));
    await menuOpen(boardPr!);
    // Its agent runs in a worktree, so the Agents row's menu has Agent ▸ (Stop agent) too.
    expect(menuItems()).toEqual(["Cancel merge when green", "Open", "Copy", "PR", "Agent", "Slack", "Mark verified", "Rename…", "Hide", "Archive", "Close PR"]);
    await menuPick("Cancel merge when green");
    await waitFor(() => apiFake.calls.includes("cancelMergeWhenGreen:8:feat-ci"));
    await menuOpen(linked!);
    expect(menuItems()).toEqual(["Unlink from task", "Copy PR link"]); // no board row: open and copy only
    await menuPick("Unlink from task");
    expect(apiFake.taskCalls).toContainEqual(["link", { id: 1, prs: ["r#12"], remove: true }]);
    await click(one("task-note-edit")!);
    await type(one("task-note-input") as HTMLTextAreaElement, "Fixed on Safari.");
    await click(one("task-note-save")!);
    expect(apiFake.taskCalls).toContainEqual(["update", { id: 1, note: "Fixed on Safari." }]);
    await waitFor(() => one("task-note")?.textContent?.includes("Fixed on Safari."));
  });

  test("a task with a PR shows its diff: the first PR opens with the page in the agent page's Files changed view", async () => {
    seed();
    apiFake.diffText = DIFF;
    await open("/tasks/1");
    const changes = await waitFor(() => one("task-changes"));
    expect(changes.dataset.pr).toBe("r#8");
    expect(changes.textContent).toContain("Changes in #8");
    const file = await waitFor(() => one("diff-file", changes));
    expect(file.dataset.path).toBe("web/src/a.ts");
    expect(one("diff-toolbar", changes)!.textContent).toContain("+2");
    expect(one("task-diff-stat", changes)).toBeUndefined(); // the toolbar says the size: never twice
    // Hide diff folds it back to the heading, which then says the size.
    await click(one("task-diff-toggle", changes)!);
    expect(one("diff-file", changes)).toBeUndefined();
    expect(one("task-diff-stat", changes)!.textContent).toContain("+2−1");
  });

  test("a done task shows its reaped worker's main report in full with a header per section (not its later lint fix), its PR under it, and the other reports on demand", async () => {
    apiFake.tasksData = [task({
      id: 6, title: "Fix CI", status: "done", shown: "done", repo: "r",
      agents: [{ workstreamId: 20, repo: "r", branch: "fix-ci-gone", archived: true, linkedAt: NOW, linkedBy: "agent" }],
      prs: [{ repo: "r", number: 31, state: "MERGED", url: "https://x/31", title: "Fix CI", via: "link" }],
    })];
    const report = "## Outcome\n- What: CI was red on main.\n- Why: a test waited on a fixed timer.\n- How: the test now waits for the event.\n## Decisions\n- Kept the test.";
    // The last run only fixed lint: the summary stays the main change's.
    const lint = "## Outcome\n- What: lint failed.\n- Why: an unused import.\n- How: removed it.";
    apiFake.turnsData.set("r::fix-ci-gone", [
      { id: "run-1", startedAt: NOW - 10, finishedAt: NOW - 5, instruction: "Make CI wait for the event.", response: report, structured: parseAgentOutcome(report) },
      { id: "run-2", startedAt: NOW - 4, finishedAt: NOW - 3, instruction: "Address the PR: conflicts, CI, review", response: lint, structured: parseAgentOutcome(lint) },
    ]);
    await open("/tasks/6");
    const card = await waitFor(() => one("task-summary"));
    const text = one("task-summary-text", card)!;
    const md = one("markdown", text)!;
    expect(md.className).not.toContain("line-clamp"); // always the whole report, never a cut
    expect([...md.querySelectorAll("h3")].map((h) => h.textContent)).toEqual(["What", "Why", "How", "Decisions"]);
    expect(text.textContent).toContain("Kept the test.");
    expect(text.textContent).toContain("CI was red on main.");
    expect(text.textContent).toContain("a test waited on a fixed timer.");
    expect(text.textContent).toContain("the test now waits for the event.");
    expect(text.textContent).not.toContain("lint");
    expect(one("task-pr", one("task-summary-pr-row", card)!)!.dataset.pr).toBe("r#31");
    expect(one("task-summary-full", card)).toBeUndefined();
    expect(one("task-summary-toggle", card)!.textContent).toContain("Other reports (1)");
    await click(one("task-summary-toggle", card)!);
    expect(one("task-summary-full", card)!.textContent).toContain("lint failed."); // the other runs, on demand
    expect(one("task-summary-full", card)!.textContent).not.toContain("Kept the test.");
    // The summary sits above the request; the columns follow the page's width, not the viewport's.
    expect(card.compareDocumentPosition(one("task-text")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(one("task-columns")!.className).toContain("@min-[62rem]/page:grid-cols-");
    expect(one("task-columns")!.className).not.toContain("lg:grid-cols");
  });

  test("an open task with a running worker shows no summary", async () => {
    seed();
    await open("/tasks/1");
    await waitFor(() => one("task-heading"));
    await act(async () => { await flush(); });
    expect(one("task-summary")).toBeUndefined();
  });

  test("a task's page: the Screenshots of every agent, newest run first, each named; the Request opens with headers", async () => {
    const shot = (id: string) => `/home/orca/.orca/attachments/shots/${id}.png`;
    apiFake.tasksData = [task({
      id: 7, title: "View structure", status: "done", shown: "done", repo: "r", report: "What: a view.\nHow: drew it.",
      text: "Draw the view.\n\n**Why:** nobody sees the cycles.\n\n## Boundaries\nWeb only.",
      agents: [
        { workstreamId: 30, repo: "r", branch: "view-a", archived: true, linkedAt: NOW, linkedBy: "agent" },
        { workstreamId: 31, repo: "r", branch: "view-b", archived: true, linkedAt: NOW, linkedBy: "agent" },
      ],
    })];
    apiFake.turnsData.set("r::view-a", [{ id: "run-a", provider: "claude", instruction: "draw", prompt: "", response: `shot: ${shot("shot-a-old")}`, startedAt: 1000, finishedAt: 2000 }]);
    apiFake.turnsData.set("r::view-b", [{ id: "run-b", provider: "claude", instruction: "draw", prompt: "", response: `shot: ${shot("shot-b-new")}`, startedAt: 3000, finishedAt: 4000 }]);
    await open("/tasks/7");
    const card = await waitFor(() => one("screenshots"));
    await waitFor(() => all("shot-turn", card).length === 2);
    expect(all("shot-turn", card).map((g) => g.querySelector("img")!.getAttribute("src"))).toEqual(["/api/screenshots/shot-b-new", "/api/screenshots/shot-a-old"]);
    expect(all("shot-agent", card).map((a) => a.textContent)).toEqual(["view-b · ", "view-a · "]);
    // The summary: the task's own report, headers and all.
    expect([...one("task-summary-text")!.querySelectorAll("h3")].map((h) => h.textContent)).toEqual(["What", "How"]);
    // The request: folded to its first line, then in full with the summary's headers.
    expect(one("task-text-preview")!.textContent).toBe("Draw the view.");
    await click(one("task-text-toggle")!);
    expect([...one("task-text-full")!.querySelectorAll("h3")].map((h) => h.textContent)).toEqual(["Why", "Boundaries"]);
  });

  test("an unknown task says so", async () => {
    await open("/tasks/99");
    expect((await waitFor(() => one("task-missing")))!.textContent).toContain("no task t99");
  });
});

describe("an agent's tasks", () => {
  test("an Agents row expands to the tasks its agent works on; a row with no task has no toggle; a task opens its page", async () => {
    seed();
    apiFake.agentsData = [...apiFake.agentsData!, { branch: "feat-none", worktreePath: "/wt/feat-none" }];
    await open("/agents");
    const row = await waitFor(() => document.querySelector<HTMLElement>('[data-slot="workstream-row"][data-branch="feat-ci"]'));
    const toggle = await waitFor(() => one("row-tasks-toggle", row));
    expect(toggle.getAttribute("aria-label")).toBe("1 task");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(one("row-tasks")).toBeUndefined();
    expect(one("row-tasks-toggle", document.querySelector<HTMLElement>('[data-slot="workstream-row"][data-branch="feat-none"]')!)).toBeUndefined();
    await click(toggle);
    expect(location.pathname).toBe("/agents"); // the toggle is not the row: no agent page
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const panel = one("row-tasks")!;
    expect(panel.dataset.branch).toBe("feat-ci");
    expect(panel.id).toBe(toggle.getAttribute("aria-controls")!);
    const link = one("task-link", panel)!;
    expect(link.dataset.task).toBe("1");
    expect(link.textContent).toContain("t1");
    expect(link.textContent).toContain("Fix the login");
    expect(one("task-state", panel)!.textContent).toBe("in progress");
    await click(link);
    expect(location.pathname).toBe("/tasks/1");
  });

  test("the agent page's Details card lists its tasks; an agent with none says so", async () => {
    seed();
    await open("/r/prs/8");
    const tasks = await waitFor(() => one("detail-tasks")?.querySelector<HTMLElement>('[data-slot="task-link"]') ? one("detail-tasks") : undefined);
    expect(all("task-link", tasks).map((l) => l.dataset.task)).toEqual(["1"]);
    apiFake.agentsData = [...apiFake.agentsData!, { branch: "feat-other", worktreePath: "/wt/feat-other" }];
    await act(async () => { await store.refresh(); await flush(); await flush(); });
    act(() => navigate("/r/local/feat-other"));
    expect((await waitFor(() => one("detail-tasks")))!.textContent).toContain("No task links this agent.");
  });
});

describe("New task", () => {
  test("New task opens the Ask box: the composer alone, and a send is a [new task] message to the orchestrator", async () => {
    await open("/");
    await click(one("task-new")!);
    // The same entry as the Ask pill: no title, kind or repo fields, no dialog of its own.
    const box = await waitFor(() => one("quick-ask-box"));
    expect(getDefaultStore().get(quickAskOpenAtom)).toBe(true);
    expect(one("task-new-dialog")).toBeUndefined();
    expect(box.querySelectorAll("input:not([type=file]), select").length).toBe(0);
    const text = box.querySelector("textarea")!;
    expect(text.placeholder).toBe("Ask Orca for a new task...");
    await type(text, "Check the deploy after the merge");
    await act(async () => { text.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); await flush(); await flush(); });
    await waitFor(() => apiFake.orchestratorMessages.length > 0);
    expect(apiFake.orchestratorMessages).toEqual([{ text: "[new task]\n\nCheck the deploy after the merge", attachments: [] }]);
    // The orchestrator makes the task (repo, kind, owner); the page makes none itself.
    expect(apiFake.taskCalls.filter(([op]) => op === "create")).toEqual([]);
  });
});
