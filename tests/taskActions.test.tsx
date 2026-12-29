// A task's quick actions (views/TaskActions.tsx): the Agents rows' ⋯ items (WorkstreamMenuItems) for
// each workstream and PR of the task. The target rule is pure (web/src/lib/taskActions.ts) and checked
// first; then the Tasks page runs against the fake api in a real DOM: a right-click on a task row opens
// the SAME items as the Agents row's menu, Copy ▸ PR link and Slack ▸ Send message call the card's own
// store actions, several targets are one submenu each, a row with no target has only Close task,
// a long-press on touch opens the menu (a scroll does not), and the task page's header has a ⋯ button.
import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { apiFake } from "./apiFake";
import * as store from "@/store";
import { App } from "@/App";
import { navigate } from "@/lib/route";
import { taskActionTargets } from "@/lib/taskActions";
import type { TaskView } from "../shared/tasks";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const flush = () => new Promise((r) => setTimeout(r, 0));
const NOW = Date.now();
const task = (o: Partial<TaskView>): TaskView => ({
  id: 1, title: "t", text: "", kind: "code", status: "pending", origin: "user", createdAt: NOW, updatedAt: NOW, agents: [], prs: [], shown: "pending", ...o,
});
const link = (repo: string, branch: string, id = 10) => ({ workstreamId: id, repo, branch, archived: false, linkedAt: NOW, linkedBy: "user" });

describe("taskActionTargets (pure)", () => {
  const rows = [
    { repo: "r", branch: "feat-ci", title: "feat", prNumber: 8 },
    { repo: "r", branch: "local-idle", title: "" },
    { repo: "o", branch: "other", title: "Other", prNumber: 3 },
  ];
  test("a live agent's row once (its PR is not listed again); a named agent or an errand is left out", () => {
    const t = { repo: "r", agents: [link("r", "feat-ci"), link("@orca", "research", 11), link("@errand", "t4", 12)], prs: [{ repo: "r", number: 8, via: "branch" as const }] };
    expect(taskActionTargets(t, rows).map((x) => [x.key, x.label, "row" in x])).toEqual([["r::feat-ci", "#8 feat", true]]);
  });
  test("a PR with a row, a PR with none, a row with no title, and another repo's PR named with its repo", () => {
    const t = {
      repo: "r", agents: [link("r", "local-idle")],
      prs: [{ repo: "o", number: 3, via: "link" as const }, { repo: "r", number: 99, title: "Gone", url: "https://x/99", via: "link" as const }, { repo: "r", number: 99, via: "link" as const }],
    };
    expect(taskActionTargets(t, rows).map((x) => [x.key, x.label, "row" in x])).toEqual([
      ["r::local-idle", "local-idle", true], ["o::other", "o#3 Other", true], ["r#99", "#99 Gone", false],
    ]);
  });
  test("no agent row and no PR: no target", () => {
    expect(taskActionTargets({ agents: [link("@orca", "chief")], prs: [] }, rows)).toEqual([]);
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
  localStorage.clear();
  await act(async () => { await store.refresh(); });
  navigate("/");
});
const waitFor = async <T,>(get: () => T | undefined | null | false): Promise<T> => {
  for (let i = 0; i < 60; i++) { const v = get(); if (v) return v; await act(async () => { await new Promise((r) => setTimeout(r, 10)); }); }
  throw new Error("never appeared");
};
const rowOf = (id: number) => document.querySelector<HTMLElement>(`[data-slot="task-row"][data-task="${id}"]`)!;
const ctxMenu = () => document.body.querySelector<HTMLElement>('[data-slot="task-context-menu"]');
const items = (scope: ParentNode) => [...scope.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((i) => i.textContent?.trim());
const contextmenu = async (el: Element) => {
  const e = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 120, clientY: 40, button: 2 });
  await act(async () => { el.dispatchEvent(e); await flush(); await flush(); });
  return e;
};
const pointer = async (el: Element, type: string, o: PointerEventInit = {}) => { await act(async () => { el.dispatchEvent(new PointerEvent(type, { bubbles: true, ...o })); await flush(); }); };
const pick = async (label: string) => {
  const el = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent?.trim() === label)!;
  expect(el).toBeDefined();
  await pointer(el, "pointerdown", { button: 0 });
  await act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles: true })); await flush(); await flush(); });
};

function seed() {
  apiFake.agentsData = [{ branch: "local-idle", worktreePath: "/wt/local-idle", agentStatus: "done" }];
  apiFake.prsData = [{ number: 8, title: "feat", branch: "feat-ci", url: "https://x/8", state: "OPEN", isDraft: false, ciStatus: "failing", reviewStatus: "review_required", mergeable: "MERGEABLE", autoMergeEnabled: false }];
  apiFake.tasksData = [
    task({ id: 1, title: "One PR", status: "in_progress", shown: "in progress", repo: "r", agents: [link("r", "feat-ci")], prs: [{ repo: "r", number: 8, state: "OPEN", url: "https://x/8", title: "feat", via: "branch" }] }),
    task({ id: 2, title: "Two agents", status: "in_progress", shown: "in progress", repo: "r", agents: [link("r", "feat-ci", 20), link("r", "local-idle", 21)], updatedAt: NOW - 10 }),
    task({ id: 3, title: "Research only", kind: "research", updatedAt: NOW - 20 }),
  ];
}

describe("a task's quick actions", () => {
  test("right-click on a task row: the Agents row's items; Copy ▸ PR link and Slack ▸ Send message use the card's actions", async () => {
    seed();
    const copied: string[] = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => { copied.push(t); } } });
    await open("/");
    await waitFor(() => rowOf(1));
    const e = await contextmenu(rowOf(1));
    expect(e.defaultPrevented).toBe(true);
    const menu = ctxMenu()!;
    expect(menu).not.toBeNull();
    // The same items, in the same order, as the Agents row's ⋯ for this PR (agentsList.test.tsx).
    expect(items(menu)).toEqual(["Open", "Copy", "PR", "Slack", "Mark verified", "Rename…", "Hide", "Archive", "Close PR", "Close task"]);
    await pick("Copy");
    await pick("PR link");
    expect(copied).toEqual(["https://x/8"]);
    expect(location.pathname).toBe("/"); // a menu click never opens the task under it
    await contextmenu(rowOf(1));
    await pick("Slack");
    await pick("Send message");
    await waitFor(() => apiFake.slackSends.length === 1);
    expect(apiFake.slackSends[0]!.text).toContain("#8 feat");
  });

  test("several targets are one submenu each; a row with no target has Close task only", async () => {
    seed();
    await open("/");
    await waitFor(() => rowOf(2));
    await contextmenu(rowOf(2));
    expect(items(ctxMenu()!)).toEqual(["#8 feat", "local-idle", "Close task"]);
    await pick("local-idle");
    expect(items(document.body)).toContain("Open");
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); await flush(); });
    // No target: the menu holds only Close task.
    const none = await contextmenu(rowOf(3));
    expect(none.defaultPrevented).toBe(true);
    expect(items(ctxMenu()!)).toEqual(["Close task"]);
  });

  test("a long-press on touch opens the menu and the click after it does not open the task; a scroll does not", async () => {
    seed();
    await open("/");
    await waitFor(() => rowOf(1));
    const title = rowOf(1).querySelector<HTMLElement>('[data-slot="task-title"]')!;
    // A scroll: the finger moves, so no menu.
    await pointer(title, "pointerdown", { pointerType: "touch", clientX: 50, clientY: 50 });
    await pointer(title, "pointermove", { pointerType: "touch", clientX: 50, clientY: 90 });
    await act(async () => { await new Promise((r) => setTimeout(r, 600)); });
    expect(ctxMenu()).toBeNull();
    await pointer(title, "pointerup", { pointerType: "touch" });
    // A touch's own contextmenu is not the menu.
    await pointer(title, "pointerdown", { pointerType: "touch", clientX: 50, clientY: 50 });
    await contextmenu(title);
    expect(ctxMenu()).toBeNull();
    // Hold still: the menu opens at the finger.
    await act(async () => { await new Promise((r) => setTimeout(r, 600)); });
    expect(ctxMenu()).not.toBeNull();
    await act(async () => { title.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); await flush(); });
    expect(location.pathname).toBe("/");
  });

  test("the task page's header has a ⋯ with the same items", async () => {
    seed();
    await open("/tasks/1");
    const trigger = await waitFor(() => document.querySelector<HTMLElement>('[data-slot="task-actions-trigger"]'));
    expect(trigger.closest('[data-slot="task-actions"]')).not.toBeNull();
    await pointer(trigger, "pointerdown", { button: 0, pointerType: "mouse" });
    const menu = await waitFor(() => document.body.querySelector<HTMLElement>('[data-slot="task-actions-dropdown"]'));
    expect(items(menu)).toEqual(["Open", "Copy", "PR", "Slack", "Mark verified", "Rename…", "Hide", "Archive", "Close PR", "Close task"]);
  });

  test("Close task: the confirm names the open PR and the cards; Close calls the close route", async () => {
    seed();
    await open("/");
    await waitFor(() => rowOf(1));
    await contextmenu(rowOf(1));
    await pick("Close task");
    const dialog = await waitFor(() => document.body.querySelector<HTMLDialogElement>('[data-slot="task-close-dialog"][open]'));
    expect([...dialog.querySelectorAll('[data-slot="task-close-pr"]')].map((li) => li.textContent)).toEqual(['Orca closes PR r#8 “feat” on GitHub, with a comment.']);
    expect(dialog.textContent).toContain("Orca archives 1 agent card");
    expect(dialog.textContent).toContain("The task shows “closed without delivery”.");
    const confirm = dialog.querySelector<HTMLElement>('[data-slot="task-close-confirm"]')!;
    expect(confirm.textContent).toBe("Close task and PR");
    await act(async () => { confirm.click(); await flush(); await flush(); });
    expect(apiFake.taskCalls.filter(([k]) => k === "close")).toEqual([["close", { id: 1 }]]);
    await waitFor(() => !dialog.isConnected || !(dialog as HTMLDialogElement).open);
    expect(location.pathname).toBe("/"); // a click in the dialog never opens the task under it
    expect(apiFake.tasksData.find((t) => t.id === 1)!.shown).toBe("closed without delivery");
  });

  test("Close task is optimistic: the row, its PR and its card go at once; a failure puts them back with a toast", async () => {
    seed();
    let release!: () => void;
    apiFake.closeTaskHold = new Promise((r) => { release = r; });
    apiFake.closeTaskError = "GitHub refused the close";
    await open("/");
    await waitFor(() => rowOf(1));
    expect(store.assembleRows().some((r) => r.branch === "feat-ci")).toBe(true);
    await contextmenu(rowOf(1));
    await pick("Close task");
    const dialog = await waitFor(() => document.body.querySelector<HTMLDialogElement>('[data-slot="task-close-dialog"][open]'));
    await act(async () => { dialog.querySelector<HTMLElement>('[data-slot="task-close-confirm"]')!.click(); await flush(); });
    // The bridge has not answered: the task already left the open list, and its card the board.
    expect(apiFake.taskCalls.filter(([k]) => k === "close")).toEqual([["close", { id: 1 }]]);
    expect(rowOf(1)).toBeNull();
    expect(store.assembleRows().some((r) => r.branch === "feat-ci")).toBe(false);
    await act(async () => { release(); await flush(); await flush(); });
    await waitFor(() => rowOf(1));
    expect(store.assembleRows().some((r) => r.branch === "feat-ci")).toBe(true);
    await waitFor(() => document.body.textContent?.includes("GitHub refused the close"));
  });
});
