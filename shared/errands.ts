// Errands (docs/design/task-first.md §6 and phase 3): an agent session for a task with no repo, branch
// or PR — research, a deploy check, a review, ops. It is a `workstream` row under the reserved repo
// ERRAND_REPO with the branch `t<task id>`, like the named agents' rows under `@orca`, so it gets a
// conversation, a queue and run reports with no schema change. Its working directory is
// `<state dir>/errands/t<id>` (server/errands.ts). Pure: names, refusals and prompts.
import { withOutcomeContract } from "./agent";
import { parseTaskId, taskRef, type TaskKind } from "./tasks";
import { HEAVY_COMMANDS, NO_KILL_BY_NAME } from "../web/src/workstream";

/** The reserved repo of every errand row. Not a git repo, never in the config's repos: the merge
 *  queue, upkeep, cleanup, autoPr and the PR sync read only configured repos, so they skip it. */
export const ERRAND_REPO = "@errand";
export const isErrandRepo = (repo: string | undefined | null): boolean => repo === ERRAND_REPO;

/** The branch of a task's errand: one errand session per task, addressed by the task id. */
export const errandBranch = (taskId: number): string => taskRef(taskId);
/** The task id of an errand branch (`t12` → 12), or undefined. */
export const errandTaskId = (branch: string | undefined | null): number | undefined => (/^t\d+$/.test(branch ?? "") ? parseTaskId(branch) : undefined);

/** The task kinds an errand runs for. A code task needs a repo: its work is a branch and a PR. */
export const ERRAND_KINDS: readonly TaskKind[] = ["research", "review", "deploy", "ops"];

/** Why a task cannot get an errand, or undefined. */
export function errandRefusal(task: { id: number; kind: TaskKind; status: string }): string | undefined {
  if (task.kind === "code") return `${taskRef(task.id)} is a code task: its work needs a repo and a branch. Use orca spawn --repo <repo> --task ${taskRef(task.id)} …, or change its kind (orca task add --kind research|review|deploy|ops)`;
  if (task.status === "done") return `${taskRef(task.id)} is done; an errand for it would report to nobody`;
  return undefined;
}

/** What a task's errand is told about where it works. Every errand prompt carries it. */
export const ERRAND_PLACE = [
  "You work on a task with no repo, branch or PR. Your working directory is your own scratch directory:",
  "keep notes and files there. Do not create a git repository or a branch, and do not open a PR.",
  "If the work needs a code change in a repo, say so in Remaining: the orchestrator starts a worker for it.",
].join("\n");

/** A brief for an errand made from the task itself (`orca task assign <id> --new`). */
export function errandBriefFromTask(task: { id: number; title: string; text: string; kind: TaskKind }): { objective: string; output: string; boundaries: string } {
  return {
    objective: task.text.trim() || task.title,
    output: task.kind === "review" ? "A review report: what you checked, what you found, and what to change."
      : task.kind === "deploy" ? "A report on the deploy: what you checked, its state, and any problem."
      : task.kind === "ops" ? "A report: what you did, what you found, and what still needs attention."
      : "A research report: the answer, the sources and the open questions.",
    boundaries: `Only ${taskRef(task.id)} "${task.title}". No code change in a repo, no branch, no PR.`,
  };
}

/** The first prompt of an errand: the brief, where it works, and the outcome contract. */
export function errandLaunchPrompt(task: { id: number; title: string }, brief: string): string {
  return withOutcomeContract([
    `Task ${taskRef(task.id)}: ${task.title}`,
    "",
    brief,
    "",
    ERRAND_PLACE,
    "",
    "Narrate your work as you go: say what you are about to do and why before each significant step.",
    HEAVY_COMMANDS,
    NO_KILL_BY_NAME,
  ].join("\n"));
}

/** A follow-up (an `orca send --task`, or a queued message) to an errand: resumes its session. */
export function errandFollowUpPrompt(instruction: string): string {
  return withOutcomeContract(`${instruction}\n\nThis is a follow-up in the same task. Preserve completed work, and read the prior turns' Remaining and Decisions first.\n${ERRAND_PLACE}\n${HEAVY_COMMANDS}\n${NO_KILL_BY_NAME}`);
}
