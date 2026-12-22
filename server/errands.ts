// Errands (shared/errands.ts; docs/design/task-first.md phase 3): an agent session for a task with no
// repo, branch or PR. A `workstream` row under ERRAND_REPO (branch `t<id>`), its own directory under
// the state dir, its own conversation and queue. The launch goes through agent.runAgent like a
// worker's, so the MCP lockdown, the yield hook, the cgroup scope and secret masking are the same.
// No check gate (no commit), no worktree, no PR: the merge queue, upkeep, cleanup and autoPr read
// only configured repos and never see it. The run-finished hook reports it to the orchestrator like
// a worker (server/orchestrator.ts onRunFinished).
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import * as agent from "./agent";
import * as db from "./db";
import * as tasks from "./tasks";
import { stateDir } from "./state";
import { runLimits, type OrcaConfig } from "./config";
import { providerOfModel } from "../shared/models";
import { isAgentProvider, type AgentProvider, type TurnOrigin } from "../shared/agent";
import type { Side } from "../shared/rooms";
import { ERRAND_REPO, errandBranch, errandFollowUpPrompt, errandLaunchPrompt, errandRefusal, errandTaskId } from "../shared/errands";
import { continuation, withAttachments } from "../web/src/workstream";
import { taskRef } from "../shared/tasks";

/** A task's errand directory: `<state dir>/errands/t<id>`. Out of every worktree, like the rest of
 *  the state dir, so nothing in it can leak into a diff. */
export const dir = (taskId: number): string => join(stateDir(), "errands", errandBranch(taskId));

/** What every errand run is launched with. The permission mode is the orchestrator's own access
 *  (`orchestratorShell`), since an errand does the work it hands out: "scoped" for an errand an
 *  outside sender's wake started or steered (`grantScope`), as for a worker. */
export const launchOptions = (cfg: OrcaConfig, provider: AgentProvider, model: string | undefined, fields: db.Fields): agent.LaunchOptions => ({
  provider, repo: ERRAND_REPO, model,
  permissionMode: fields.grantScope ? "scoped" : cfg.orchestratorShell === false ? "ask" : "bypass",
  ...runLimits(cfg), cpuWeight: cfg.agentCpuWeight,
});

const providerOf = (e: db.Fields): AgentProvider => {
  const pinned = providerOfModel(e.preferredModel as string | undefined) ?? e.preferredProvider;
  return isAgentProvider(pinned) ? pinned : isAgentProvider(e.agentProvider) ? e.agentProvider : "claude";
};

/** The live errand row of a task, or undefined. */
export async function live(taskId: number): Promise<db.Fields | undefined> {
  return (await db.enrichment(ERRAND_REPO))[errandBranch(taskId)];
}

export type StartInput = { prompt: string; model: string; title?: string; fields?: db.Fields; origin?: TurnOrigin; secrets?: string[]; by: string };

/** Start a task's errand and link the session to the task. Refuses a code task, a done task, and a
 *  task whose errand is already live (send to it instead). */
export async function start(cfg: OrcaConfig, taskId: number, input: StartInput): Promise<{ branch: string; cwd: string; title: string; runId: string; note: string }> {
  const task = await tasks.get(taskId);
  if (!task) throw new Error(`no task ${taskRef(taskId)} (orca task list)`);
  const refusal = errandRefusal(task);
  if (refusal) throw new Error(refusal);
  const branch = errandBranch(taskId);
  if (await live(taskId)) throw new Error(`${taskRef(taskId)} has an errand session already: continue it with orca send --task ${taskRef(taskId)} "<message>"`);
  const provider = providerOfModel(input.model) ?? "claude";
  const cwd = dir(taskId);
  await mkdir(cwd, { recursive: true });
  const title = input.title?.trim() || task.title;
  const fields = { prompt: input.prompt, title, agentProvider: provider, preferredModel: input.model, createdAt: new Date().toISOString(), errandDir: cwd, errandInstance: db.instanceName(), ...input.fields };
  await db.patchEnrichment(ERRAND_REPO, branch, fields);
  const receipt = await agent.runAgent(cwd, errandLaunchPrompt(task, input.prompt), {
    ...launchOptions(cfg, provider, input.model, fields), branch, action: "launch", instruction: input.prompt, origin: input.origin,
    ...(input.secrets?.length ? { secrets: input.secrets } : {}),
  });
  await db.patchEnrichment(ERRAND_REPO, branch, { sessionId: receipt.sessionId });
  const note = await tasks.linkWorkstream([taskId], ERRAND_REPO, branch, input.by);
  return { branch, cwd, title, runId: receipt.runId, note };
}

/** Send the next message to a task's errand: a resume of its session by the handover ladder, or
 *  queued behind a run in flight — the same rules as a worker's follow-up (verbs.followUp). */
export async function followUp(
  cfg: OrcaConfig, taskId: number,
  input: { instruction: string; origin?: TurnOrigin; sender?: Side; secrets?: string[] },
): Promise<{ status: "running" | "queued"; queuedId?: number; replacedId?: number }> {
  const branch = errandBranch(taskId);
  const e = await live(taskId);
  if (!e) throw new Error(`${taskRef(taskId)} has no errand session: start one with orca task assign ${taskRef(taskId)} --new, or orca spawn --task ${taskRef(taskId)} …`);
  if (typeof e.errandInstance === "string" && e.errandInstance !== db.instanceName()) {
    throw new Error(`${taskRef(taskId)}'s errand runs on ${e.errandInstance}; send to it from there`);
  }
  const cwd = dir(taskId);
  await mkdir(cwd, { recursive: true });
  const provider = providerOf(e);
  const behind = !agent.isRunning(cwd) && (await db.queuedMessages(ERRAND_REPO, branch).catch(() => [])).length > 0;
  if (agent.isRunning(cwd) || behind) {
    const queued = await db.queueMessage({ repo: ERRAND_REPO, branch, worktreePath: cwd, instruction: input.instruction, attachments: [], provider, ...(input.origin ? { origin: input.origin } : {}), ...(input.sender ? { sender: input.sender } : {}), ...(input.secrets?.length ? { secrets: input.secrets } : {}) }, { replace: true });
    if (behind) await agent.drainQueue(cwd, ERRAND_REPO, branch);
    return { status: "queued", queuedId: queued.id, ...(queued.replaces ? { replacedId: queued.replaces } : {}) };
  }
  await launch(cfg, branch, cwd, e, provider, errandFollowUpPrompt(input.instruction), { instruction: input.instruction, origin: input.origin, sender: input.sender, secrets: input.secrets });
  return { status: "running" };
}

/** Launch a message that waited in an errand's queue (index.ts's queued launcher). */
export async function launchQueued(cfg: OrcaConfig, message: db.QueuedMessage): Promise<void> {
  const taskId = errandTaskId(message.branch);
  if (taskId === undefined) return;
  const e = (await live(taskId)) ?? {};
  const cwd = dir(taskId);
  await mkdir(cwd, { recursive: true });
  const provider = isAgentProvider(message.provider) ? message.provider : providerOf(e);
  await launch(cfg, message.branch, cwd, e, provider, withAttachments(errandFollowUpPrompt(message.instruction), message.attachments), {
    instruction: message.instruction, origin: message.origin, sender: message.sender, secrets: message.secrets,
  });
}

async function launch(
  cfg: OrcaConfig, branch: string, cwd: string, e: db.Fields, provider: AgentProvider, prompt: string,
  t: { instruction: string; origin?: TurnOrigin; sender?: Side; secrets?: string[] },
): Promise<void> {
  const next = continuation({
    provider, from: isAgentProvider(e.agentProvider) ? e.agentProvider : undefined,
    sessionId: e.sessionId as string | undefined,
    contextPct: agent.status(cwd).meta?.contextPct,
    transcript: await db.turns(ERRAND_REPO, branch),
  });
  const receipt = await agent.runAgent(cwd, prompt, {
    ...launchOptions(cfg, provider, e.preferredModel as string | undefined, e), ...next,
    branch, action: "followup", instruction: t.instruction, origin: t.origin,
    ...(t.sender ? { sender: t.sender } : {}), ...(t.secrets?.length ? { secrets: t.secrets } : {}),
  });
  await db.patchEnrichment(ERRAND_REPO, branch, { agentProvider: provider, sessionId: receipt.sessionId });
}
