// The Agents page's Team section (docs/design/task-first.md; the agent pool plan, PR 1): one row per
// standing named agent, so the page shows who works and who is free. Pure, so a test drives it with
// no DOM. Its inputs are the two reads the page already has: every agent's status
// (`/api/orchestrator/agents`) and the tasks query, whose `task_agent` links name the agent's own
// session (`@orca/<branch>`).
import { AGENTS_REPO, CHIEF } from "../../../shared/integrations";
import { agentBranch } from "../../../shared/agents";
import { MODELS, prettyModel } from "../../../shared/models";
import type { TaskView } from "../../../shared/tasks";
import { agentStateTone, formatDuration } from "../workstream";
import { agentKey, taskFinished, tasksByAgent } from "./taskView";

/** The fields of an agent's status (api.ts `AgentStatus`) the row reads. */
export type TeamAgent = {
  agent?: string; displayName?: string; branch?: string; model?: string; running?: boolean; startedAt?: number;
  state?: "idle" | "working" | "waiting" | "blocked" | "done"; stateNote?: string; held?: string; queued?: number;
};

/** What the agent does now, as the row's one line:
 *  - `working`: a live session that a task links, with the task.
 *  - `busy`: it runs, but no open task links its session.
 *  - `blocked`: it waits on someone (blocked, waiting, or a run held at a usage limit), with the note.
 *  - `ready`: idle, free to take work. */
export type TeamLine =
  | { kind: "working"; task: { id: number; title: string }; since?: number }
  | { kind: "busy"; since?: number }
  | { kind: "blocked"; note: string }
  | { kind: "ready" };

export type TeamRow = {
  name: string; label: string; model?: string; state: string;
  tone: ReturnType<typeof agentStateTone>; line: TeamLine; queued: number;
};

/** The agents that lead the list (the report's order): the Chief of Staff, then the Assistant. */
const LEAD = [CHIEF, "assistant"];

const nameOf = (a: TeamAgent): string => a.agent ?? CHIEF;
const modelName = (id?: string): string | undefined => (id ? MODELS.find((m) => m.id === id)?.label ?? prettyModel(id) : undefined);

/** The agent's state as the row shows it: a running wake is "working" even before it sets a state. */
function stateOf(a: TeamAgent): string {
  if (a.held) return "blocked";
  if (a.running && (!a.state || a.state === "idle" || a.state === "done")) return "working";
  return a.state ?? "idle";
}

/** One row per agent: the Chief of Staff and the Assistant first, then the rest in the list's order.
 *  The task of a working agent is the first open task (task page order: in progress first) that
 *  links its own session; its time runs from the wake's start, else from the link. */
export function teamRows(agents: TeamAgent[], tasks: TaskView[]): TeamRow[] {
  const byAgent = tasksByAgent(tasks);
  const rank = (a: TeamAgent) => { const i = LEAD.indexOf(nameOf(a)); return i < 0 ? LEAD.length : i; };
  return agents
    .map((a, i) => ({ a, i }))
    .sort((x, y) => rank(x.a) - rank(y.a) || x.i - y.i)
    .map(({ a }) => {
      const name = nameOf(a);
      const state = stateOf(a);
      const branch = a.branch ?? agentBranch(name);
      return {
        name, label: a.displayName ?? name, model: modelName(a.model), state, tone: agentStateTone(state),
        line: lineOf(a, state, (byAgent.get(agentKey(AGENTS_REPO, branch)) ?? []).filter((t) => !taskFinished(t)), branch),
        queued: a.queued ?? 0,
      };
    });
}

function lineOf(a: TeamAgent, state: string, open: TaskView[], branch: string): TeamLine {
  if (a.held) return { kind: "blocked", note: a.held };
  if (state === "blocked" || state === "waiting") return { kind: "blocked", note: a.stateNote || (state === "waiting" ? "waiting" : "blocked") };
  if (state !== "working") return { kind: "ready" };
  const task = open[0];
  if (!task) return { kind: "busy", since: a.startedAt };
  const link = task.agents.find((l) => l.repo === AGENTS_REPO && l.branch === branch);
  return { kind: "working", task: { id: task.id, title: task.title }, since: a.startedAt ?? link?.linkedAt };
}

/** The row's line as text: "Working on t12 Title · 12m", "Working · 3m", "Blocked: note", "Ready". */
export function teamLineText(line: TeamLine, now = Date.now()): string {
  switch (line.kind) {
    case "working": return `Working on t${line.task.id} ${line.task.title}${teamTime(line, now)}`;
    case "busy": return `Working${teamTime(line, now)}`;
    case "blocked": return `Blocked: ${line.note}`;
    case "ready": return "Ready";
  }
}

/** A working line's time: " · 12m" since it started, "" when unknown or not working. */
export function teamTime(line: TeamLine, now = Date.now()): string {
  return (line.kind === "working" || line.kind === "busy") && line.since ? ` · ${formatDuration(now - line.since)}` : "";
}
