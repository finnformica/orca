// Close a task (Finn: "closing a PR should be synonymous with closing a task, and vice-versa"). The
// user's Close (POST /api/tasks/<id>/close) closes the task's open PRs on GitHub, archives its open
// worker cards (as `orca archive`) and marks it closed. A linked PR that closes unmerged on GitHub
// (prSync's `closed` event) closes its task the same way. The shown state stays `taskShownState`:
// a merged PR or a report gives done, else "closed without delivery".
import * as db from "./db";
import * as gh from "./gh";
import * as tasks from "./tasks";
import type { OrcaConfig, RepoConfig } from "./config";
import { closesOnPrClosed, taskClosedComment, taskRef, type TaskView } from "../shared/tasks";
import { ORCHESTRATOR_REPO } from "../web/src/workstream";
import { ERRAND_REPO } from "../shared/errands";

/** The I/O the close does, replaceable in tests (the GitHub adapter and the archive verb). */
export type CloseIo = {
  closePr: (repo: RepoConfig, pr: number, comment: string) => Promise<void>;
  archive: (cfg: OrcaConfig, repo: RepoConfig, branch: string) => Promise<void>;
};

export const closeIo: CloseIo = {
  async closePr(repo, pr, comment) {
    await gh.commentPr(repo.repoPath, pr, comment);
    await gh.closePr(repo.repoPath, pr);
  },
  // The worktree is removed where it lives, as `orca archive` does. Loaded late: verbs imports
  // prSync, which imports this module.
  async archive(cfg, repo, branch) {
    const [verbs, { viaInstance }] = await Promise.all([import("./verbs"), import("./orchestrator")]);
    const home = await verbs.placement(repo, { branch });
    if (home !== db.instanceName()) await viaInstance(cfg, home, "/api/workstreams/archive", { repo: repo.name, branch });
    else await verbs.archiveWorkstream(repo, branch);
  },
};

/** Close a task. `closePrs`: close its open PRs on GitHub first; a failure stops the close before the
 *  task changes. A card that does not archive is a warning, not a failure. */
export async function closeTask(cfg: OrcaConfig, id: number, opts: { closePrs: boolean }, io: CloseIo = closeIo): Promise<{ task: TaskView; closedPrs: string[]; warnings: string[] }> {
  const t = await tasks.get(id);
  if (!t) throw new tasks.TaskError(`no task ${taskRef(id)}`, 404);
  const repoOf = (name: string) => cfg.repos.find((r) => r.name === name);
  const closedPrs: string[] = [];
  if (opts.closePrs) {
    for (const p of t.prs.filter((x) => x.state?.toUpperCase() === "OPEN")) {
      const repo = repoOf(p.repo);
      if (!repo) throw new tasks.TaskError(`PR ${p.repo}#${p.number} is in no configured repo: close it on GitHub, then close the task`, 409);
      try { await io.closePr(repo, p.number, taskClosedComment(t)); }
      catch (e) { throw new tasks.TaskError(`PR ${p.repo}#${p.number} did not close: ${e instanceof Error ? e.message : String(e)}`, 502); }
      closedPrs.push(`${p.repo}#${p.number}`);
    }
  }
  const warnings: string[] = [];
  for (const a of t.agents.filter((x) => !x.archived && x.repo !== ORCHESTRATOR_REPO && x.repo !== ERRAND_REPO)) {
    const repo = repoOf(a.repo);
    if (!repo) continue;
    await io.archive(cfg, repo, a.branch).catch((e) => warnings.push(`${a.repo}/${a.branch} did not archive: ${e instanceof Error ? e.message : String(e)}`));
  }
  const task = await tasks.update(id, { status: "done", closed: true });
  return { task, closedPrs, warnings };
}

/** A PR closed unmerged: close each task it leaves with no open or merged PR. */
export async function closeTasksForPr(cfg: OrcaConfig, repo: string, pr: { number: number; branch: string }, io: CloseIo = closeIo): Promise<number[]> {
  const closed: number[] = [];
  for (const id of await tasks.idsForPr(repo, pr.number, pr.branch)) {
    const t = await tasks.get(id);
    if (!t || !t.prs.some((p) => p.repo === repo && p.number === pr.number) || !closesOnPrClosed(t)) continue;
    await closeTask(cfg, id, { closePrs: false }, io);
    closed.push(id);
  }
  return closed;
}
