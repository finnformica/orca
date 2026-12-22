// The tasks API (docs/design/task-first.md §10). Postgres only, so any instance answers; never
// forwarded. A change here is the user's (`linked_by` = "user"); agents use `orca task`.
import * as db from "./db";
import * as tasks from "./tasks";
import * as decisions from "./decisions";
import { parseTaskId, parseTaskKind, parseTaskStatus } from "../shared/tasks";
import { AGENTS_REPO } from "../shared/integrations";

/** How many of an agent's turns `/reports` sends (its first, then its newest): enough to reach the
 *  run that made the main change past CI, review and conflict fixes (lib/taskView.ts `mainReport`). */
const REPORT_TURNS = 15;
/** The start of each turn's instruction: enough to tell a fix run from the main change. */
const INSTRUCTION_CHARS = 300;

/** The first turn (the agent's brief, always its main change) and the newest `n - 1`. */
const firstAndNewest = <T>(turns: T[], n: number): T[] => (turns.length > n ? [turns[0]!, ...turns.slice(-(n - 1))] : turns);

const json = (data: unknown, status = 200) => Response.json(data, { status });
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const list = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.map(String) : typeof v === "string" && v ? v.split(",") : undefined);

/** Answer a /api/tasks request, or undefined when the path is not one. */
export async function handleTasks(req: Request, url: URL, body: Record<string, unknown>): Promise<Response | undefined> {
  const p = url.pathname;
  if (p !== "/api/tasks" && !p.startsWith("/api/tasks/")) return undefined;
  const q = url.searchParams;
  try {
    if (req.method === "GET" && p === "/api/tasks") {
      const status = q.get("status") ? parseTaskStatus(q.get("status")) : undefined;
      const kind = q.get("kind") ? parseTaskKind(q.get("kind")) : undefined;
      if (q.get("status") && !status) return json({ error: "status must be pending, in_progress or done" }, 400);
      if (q.get("kind") && !kind) return json({ error: "kind must be code, research, review, deploy or ops" }, 400);
      return json({
        tasks: await tasks.list({
          all: q.get("all") === "1", ...(status ? { status } : {}), ...(kind ? { kind } : {}),
          ...(q.get("repo") ? { repo: q.get("repo")! } : {}), ...(q.get("owner") ? { owner: q.get("owner")! } : {}),
        }),
      });
    }
    if (req.method === "GET" && p === "/api/tasks/agent") {
      const repo = q.get("repo"), branch = q.get("branch");
      if (!repo || !branch) return json({ error: "repo and branch are required" }, 400);
      return json(await tasks.forAgent(repo, branch));
    }
    if (req.method === "POST" && p === "/api/tasks") {
      const t = await tasks.create({
        title: str(body.title) ?? "", text: str(body.text) ?? "", ...(body.kind !== undefined ? { kind: body.kind } : {}),
        ...(str(body.repo) ? { repo: str(body.repo) } : {}), ...(str(body.owner) ? { owner: str(body.owner) } : {}),
        ...(body.status !== undefined ? { status: body.status } : {}), origin: "user",
      });
      return json({ task: t });
    }
    // A task's decisions (POC, server/decisions.ts): the list, and the user's choice on one.
    const dm = p.match(/^\/api\/tasks\/([^/]+)\/decisions(?:\/(d\d+)\/choose)?$/);
    if (dm) {
      const taskId = parseTaskId(dm[1]);
      if (taskId === undefined) return json({ error: "not found" }, 404);
      if (req.method === "GET" && !dm[2]) return json({ decisions: await decisions.list(taskId) });
      if (req.method === "POST" && dm[2]) return json(await decisions.choose(taskId, dm[2], str(body.option) ?? ""));
      return json({ error: "method not allowed" }, 405);
    }
    const m = p.match(/^\/api\/tasks\/([^/]+)(\/link|\/reports)?$/);
    const id = m ? parseTaskId(m[1]) : undefined;
    if (!m || id === undefined) return json({ error: "not found" }, 404);
    if (req.method === "GET" && !m[2]) {
      const t = await tasks.get(id);
      return t ? json({ task: t }) : json({ error: `no task t${id}` }, 404);
    }
    // Each linked worker's and errand's newest turns, for the task page's outcome summary. By
    // workstream id, so an archived worker (a merged task's) still answers; `/api/turns` reads only
    // live branches. A named agent's chat is not about this task alone: it is left out. No prompt,
    // no steps: the summary reads the reply, its structured outcome and the start of the instruction.
    if (req.method === "GET" && m[2] === "/reports") {
      const t = await tasks.get(id);
      if (!t) return json({ error: `no task t${id}` }, 404);
      const reports = await Promise.all(t.agents.filter((a) => a.repo !== AGENTS_REPO).map(async (a) => ({
        workstreamId: a.workstreamId, repo: a.repo, branch: a.branch,
        turns: firstAndNewest(await db.conversationTurns(a.workstreamId), REPORT_TURNS)
          .map(({ startedAt, finishedAt, response, structured, instruction }) => ({ startedAt, finishedAt, response, structured, instruction: instruction?.slice(0, INSTRUCTION_CHARS) })),
      })));
      return json({ reports });
    }
    if (m[2] === "/reports") return json({ error: "method not allowed" }, 405);
    if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
    if (m[2]) {
      return json({ task: await tasks.link(id, { agents: list(body.agents), prs: list(body.prs), remove: body.remove === true, force: body.force === true, by: "user" }) });
    }
    const patch: tasks.TaskPatch = {
      ...(body.title !== undefined ? { title: String(body.title) } : {}), ...(body.text !== undefined ? { text: String(body.text) } : {}),
      ...(body.kind !== undefined ? { kind: body.kind } : {}), ...(body.status !== undefined ? { status: body.status } : {}),
      ...(body.repo !== undefined ? { repo: body.repo === null ? null : String(body.repo) } : {}),
      ...(body.owner !== undefined ? { owner: body.owner === null ? null : String(body.owner) } : {}),
      ...(body.note !== undefined ? { note: String(body.note) } : {}), ...(body.report !== undefined ? { report: String(body.report) } : {}),
      ...(body.noPr === true ? { noPr: true } : {}),
    };
    return json({ task: await tasks.update(id, patch) });
  } catch (e) {
    if (e instanceof tasks.TaskError) return json({ error: e.message }, e.status);
    throw e;
  }
}
