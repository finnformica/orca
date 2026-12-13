// The Agents page's Team section (views/TeamSection.tsx; the agent pool plan, PR 1): one row per
// standing named agent, with its model, state and one line. The rules are pure (lib/teamView.ts) and
// checked first; then the page runs against the fake api (tests/apiFake.ts) in a real DOM: the team
// over the Sessions list, a working agent's task as a link, and its chat one click away.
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
import { teamLineText, teamRows, teamTime, type TeamAgent } from "@/lib/teamView";
import type { TaskAgentLink, TaskView } from "../shared/tasks";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const flush = () => new Promise((r) => setTimeout(r, 0));
const NOW = Date.now();
const MIN = 60_000;

const link = (repo: string, branch: string, o: Partial<TaskAgentLink> = {}): TaskAgentLink =>
  ({ workstreamId: 1, repo, branch, archived: false, linkedAt: NOW - 30 * MIN, linkedBy: "chief", ...o });
const task = (o: Partial<TaskView>): TaskView => ({
  id: 1, title: "t", text: "", kind: "research", status: "in_progress", origin: "user", createdAt: NOW, updatedAt: NOW, agents: [], prs: [], shown: "in progress", ...o,
});

describe("team rows (pure)", () => {
  const research: TeamAgent = { agent: "research", displayName: "Research", branch: "research", model: "claude-fable-5-1", state: "idle" };
  const assistant: TeamAgent = { agent: "assistant", displayName: "Assistant", branch: "assistant", model: "claude-sonnet-5-5", state: "idle" };
  const chief: TeamAgent = { agent: "chief", displayName: "Chief of Staff", branch: "orchestrator", model: "claude-opus-5-5", state: "idle" };

  test("the Chief of Staff and the Assistant lead; the rest keep the list's order", () => {
    const extra: TeamAgent = { agent: "review", branch: "review" };
    expect(teamRows([research, extra, assistant, chief], []).map((r) => r.name)).toEqual(["chief", "assistant", "research", "review"]);
  });

  test("an idle agent is Ready, with its label and model", () => {
    const [r] = teamRows([research], []);
    expect(r).toMatchObject({ name: "research", label: "Research", model: "Fable 5.1", state: "idle", tone: "neutral", line: { kind: "ready" } });
    expect(teamLineText(r!.line)).toBe("Ready");
  });

  test("a working agent names the open task that links its own session, with the time since its wake started", () => {
    const tasks = [
      task({ id: 7, title: "Old", shown: "done", status: "done", agents: [link("@orca", "research")] }), // finished: never shown
      task({ id: 9, title: "Pending one", shown: "pending", status: "pending", agents: [link("@orca", "research")] }),
      task({ id: 12, title: "Agent pool", agents: [link("@orca", "research")] }),
      task({ id: 13, title: "Another agent's", agents: [link("@orca", "assistant")] }),
    ];
    const [r] = teamRows([{ ...research, state: "working", running: true, startedAt: NOW - 12 * MIN }], tasks);
    expect(r!.line).toEqual({ kind: "working", task: { id: 12, title: "Agent pool" }, since: NOW - 12 * MIN });
    expect(teamLineText(r!.line, NOW)).toBe("Working on t12 Agent pool · 12m");
    expect(teamTime(r!.line, NOW)).toBe(" · 12m");
  });

  test("the Chief of Staff's session is @orca/orchestrator; with no wake start the time runs from the link", () => {
    const tasks = [task({ id: 4, title: "Plan", agents: [link("@orca", "orchestrator", { linkedAt: NOW - 5 * MIN })] })];
    const [r] = teamRows([{ ...chief, state: "working" }], tasks);
    expect(teamLineText(r!.line, NOW)).toBe("Working on t4 Plan · 5m");
  });

  test("a running wake with no state set reads working; with no linked task it is just Working", () => {
    const [r] = teamRows([{ ...chief, running: true, startedAt: NOW - 3 * MIN }], []);
    expect(r).toMatchObject({ state: "working", tone: "building", line: { kind: "busy" } });
    expect(teamLineText(r!.line, NOW)).toBe("Working · 3m");
  });

  test("an idle agent with a linked open task is still Ready: only a live session works on it", () => {
    const [r] = teamRows([research], [task({ id: 12, agents: [link("@orca", "research")] })]);
    expect(r!.line).toEqual({ kind: "ready" });
  });

  test("blocked and waiting show the note; a wake held at a usage limit is blocked", () => {
    expect(teamLineText(teamRows([{ ...research, state: "blocked", stateNote: "needs a Linear key" }], [])[0]!.line)).toBe("Blocked: needs a Linear key");
    expect(teamLineText(teamRows([{ ...research, state: "waiting" }], [])[0]!.line)).toBe("Blocked: waiting");
    const held = teamRows([{ ...chief, running: true, held: "All Claude logins at their limit; resumes at 17:40 UTC." }], [])[0]!;
    expect(held).toMatchObject({ state: "blocked", tone: "error" });
    expect(teamLineText(held.line)).toBe("Blocked: All Claude logins at their limit; resumes at 17:40 UTC.");
  });

  test("the queue count rides along", () => {
    expect(teamRows([{ ...chief, queued: 2 }], [])[0]!.queued).toBe(2);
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
  endTypeahead();
  const s = getDefaultStore();
  for (const a of [orchestratorOpenAtom, addNewOpenAtom, quickAskOpenAtom]) s.set(a, false);
  s.set(orchestratorTabAtom, "");
  s.set(orchestratorPrefillAtom, null);
  localStorage.clear();
  await act(async () => { await store.refresh(); });
});

describe("the Agents page's Team", () => {
  test("one row per named agent over the Sessions list; a working agent's task is a link; the chat button opens its tab", async () => {
    apiFake.extraAgents = [
      { agent: "assistant", displayName: "Assistant", branch: "assistant", state: "idle", running: false, paused: false, notes: "", model: "claude-sonnet-5-5", key: "a" },
      { agent: "research", displayName: "Research", branch: "research", state: "working", running: true, paused: false, notes: "", model: "claude-fable-5-1", key: "r" },
    ];
    apiFake.tasksData = [task({ id: 12, title: "Agent pool", agents: [link("@orca", "research")] })];
    await open("/agents");
    const team = container!.querySelector('section[aria-label="Team"]')!;
    expect(team).not.toBeNull();
    const rows = [...team.querySelectorAll<HTMLElement>('[data-slot="team-row"]')];
    expect(rows.map((r) => r.dataset.agent)).toEqual(["chief", "assistant", "research"]);
    // The Team comes before the Sessions list, which keeps the workstream rows.
    const sessions = container!.querySelector('section[aria-label="Sessions"]')!;
    expect(team.compareDocumentPosition(sessions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const headings = [...container!.querySelectorAll("h2")].map((h) => h.textContent);
    expect(headings.indexOf("Team")).toBeGreaterThanOrEqual(0);
    expect(headings.indexOf("Sessions")).toBeGreaterThan(headings.indexOf("Team"));

    const assistant = rows[1]!;
    expect(assistant.querySelector('[data-slot="team-line"]')!.textContent).toBe("Ready");
    const research = rows[2]!;
    expect(research.dataset.state).toBe("working");
    expect(research.querySelector('[data-slot="team-model"]')!.textContent).toBe("Fable 5.1");
    const taskLink = research.querySelector<HTMLAnchorElement>('[data-slot="team-task"]')!;
    expect(taskLink.textContent).toBe("t12 Agent pool");
    expect(taskLink.getAttribute("href")).toBe("/tasks/12");
    // No native hover text: the chat button's label is a Tip and an aria-label.
    expect(team.querySelector("[title]")).toBeNull();

    await act(async () => { research.querySelector<HTMLButtonElement>('[data-slot="team-chat"]')!.click(); await flush(); });
    expect(getDefaultStore().get(orchestratorTabAtom)).toBe("research");

    await act(async () => { taskLink.click(); await flush(); });
    expect(location.pathname).toBe("/tasks/12");
  });
});
