// The Tasks page, Orca's home page (views/Tasks.tsx; docs/design/task-first.md phase 2). The rules are
// pure (web/src/lib/taskView.ts) and checked first; then the page and a task's own page run against
// the fake api (tests/apiFake.ts) in a real DOM: the rows with state, owner, agents and PRs (CI from
// the board), done hidden until Show done, filters in the URL, an agent's chat one click away, Mark
// done with its delivery rule, Link a PR, and New task.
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
import { EMPTY_TASK_QUERY, agentLabel, agentRef, agentTarget, filterTasks, parseTaskQuery, taskFacets, taskFinished, taskQueryString } from "@/lib/taskView";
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

function seed() {
  apiFake.agentsData = [{ branch: "feat-ci", worktreePath: "/wt/feat-ci", agentStatus: "running" }];
  apiFake.prsData = [{ number: 8, title: "feat", branch: "feat-ci", url: "https://x/8", state: "OPEN", isDraft: false, ciStatus: "failing", reviewStatus: "review_required", mergeable: "MERGEABLE", autoMergeEnabled: false }];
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
  test("is the home page: rows with state, kind, owner, agents and PRs (the board's CI chip); done hidden until Show done", async () => {
    seed();
    await open("/");
    expect(one("tasks-page")).toBeDefined();
    await waitFor(() => rows().length === 2);
    expect(rows().map((r) => r.dataset.task)).toEqual(["1", "2"]); // in progress first; done is hidden
    const first = rows()[0]!;
    expect(one("task-title", first)!.textContent).toBe("Fix the login");
    expect(one("task-state", first)!.textContent).toBe("in progress");
    expect(one("task-kind", first)!.textContent).toBe("code");
    expect(one("task-owner", first)!.textContent).toContain("owner");
    expect(all("task-agent", first).map((a) => a.dataset.path ?? a.dataset.agent)).toEqual(["/r/prs/8/chat", "research"]);
    const pr = one("task-pr", first)!;
    expect(pr.dataset.state).toBe("open");
    expect(pr.querySelector("a")!.getAttribute("href")).toBe("https://x/8");
    expect(one("ci-chip", pr)!.dataset.status).toBe("failing");
    // Show done: the finished task joins, and the URL says so.
    await click(one("task-show-done")!.querySelector<HTMLElement>('[data-slot="switch"]')!);
    expect(location.search).toBe("?done=1");
    expect(rows().map((r) => r.dataset.task)).toEqual(["1", "2", "3"]);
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

  test("an agent link opens that agent's chat and never the task; a named agent opens its tab", async () => {
    seed();
    await open("/");
    await waitFor(() => rows().length === 2);
    const [worker, named] = all("task-agent", rows()[0]!);
    await click(named!);
    expect(getDefaultStore().get(orchestratorTabAtom)).toBe("research");
    expect(location.pathname).not.toBe("/tasks/1"); // the row under the link did not open
    await click(worker!);
    expect(location.pathname).toBe("/r/prs/8/chat");
  });

  test("a task with a source shows 'From your message', linked to the orchestrator chat, which scrolls to the turn", async () => {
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
    const link = one("task-source", rows()[0]!)!;
    expect(link.textContent).toBe("From your message");
    expect(link.getAttribute("href")).toBe("/orchestrator?agent=chief&turn=wake-1&message=12");
    await click(link);
    // The row under the link never opens: only the orchestrator chat does.
    expect(location.pathname).toBe("/orchestrator");
    expect(location.search).toBe("?agent=chief&turn=wake-1&message=12");
    await waitFor(() => one("orchestrator-page"));
    await waitFor(() => scrolled.includes("wake-1"));
  });

  test("a task with no source shows no 'From your message' link", async () => {
    seed();
    await open("/");
    await waitFor(() => rows().length === 2);
    expect(one("task-source", rows()[0]!)).toBeUndefined();
  });

  test("an errand (no board row) opens its recorded turns in the conversation modal, not a dead page", async () => {
    apiFake.tasksData = [task({
      id: 4, title: "Check the deploy", kind: "deploy", status: "in_progress", shown: "in progress",
      agents: [{ workstreamId: 12, repo: "@errand", branch: "t4", archived: false, linkedAt: NOW, linkedBy: "agent" }],
    })];
    await open("/");
    await waitFor(() => rows().length === 1);
    const link = one("task-agent", rows()[0]!)!;
    expect(link.dataset.chat).toBe("@errand/t4");
    expect(link.textContent).toContain("errand t4");
    await click(link);
    expect(location.pathname).toBe("/"); // no navigation: neither the task nor an agent page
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
    expect(one("task-text")!.textContent).toContain("Look for 500s.");
    expect(one("task-agent-list")!.textContent).toContain("No agent works on it yet.");
    // No PR and no report: Mark done stays off until "It needs no merge".
    await click(one("task-done")!);
    const confirm = await waitFor(() => one("task-done-confirm") as HTMLButtonElement | undefined);
    expect(confirm.disabled).toBe(true);
    await click(one("task-done-nopr")!);
    expect((one("task-done-confirm") as HTMLButtonElement).disabled).toBe(false);
    await click(one("task-done-confirm")!);
    expect(apiFake.taskCalls).toContainEqual(["update", { id: 2, status: "done", noPr: true }]);
    await waitFor(() => one("task-state")?.textContent === "done");
    expect(one("task-reopen")).toBeDefined();
  });

  test("Link a PR by number (the task's repo), link an agent, and unlink; the note saves", async () => {
    seed();
    await open("/tasks/1");
    await waitFor(() => one("task-heading")?.textContent?.includes("Fix the login"));
    expect(one("task-note")!.textContent).toContain("Found the cause.");
    expect(one("task-pr-list")!.textContent).toContain("from an agent's branch");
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
    await click(one("task-note-edit")!);
    await type(one("task-note-input") as HTMLTextAreaElement, "Fixed on Safari.");
    await click(one("task-note-save")!);
    expect(apiFake.taskCalls).toContainEqual(["update", { id: 1, note: "Fixed on Safari." }]);
    await waitFor(() => one("task-note")?.textContent?.includes("Fixed on Safari."));
  });

  test("an unknown task says so", async () => {
    await open("/tasks/99");
    expect((await waitFor(() => one("task-missing")))!.textContent).toContain("no task t99");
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
