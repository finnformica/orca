// `orca task add|list|show|status|done|link|assign` (docs/design/task-first.md §10). The store is
// server/tasks.ts; the text is shared/tasks.ts. `list` and `show` read; the rest need "work"
// (shared/integrations.ts grantRefusal).
import * as tasks from "./tasks";
import type { OrcaConfig } from "./config";
import { resolveSource, type WakeInfo } from "./taskSource";
import { parseTaskId, parseTaskKind, parseTaskStatus, taskLine, taskRef, taskText, type TaskView } from "../shared/tasks";

type Args = Record<string, unknown> & { _?: string[] };

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const many = (v: unknown): string[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]).map(String).flatMap((s) => s.split(",")).map((s) => s.trim()).filter(Boolean);

const SWITCHES = ["no-pr", "remove", "all", "no-source", "force"] as const;

export const TASK_USAGE = "usage: orca task add|list|show|status|done|link|assign (orca task <sub> with no id shows its flags)";

function idOf(words: string[], sub: string, rest: string): number {
  const id = parseTaskId(words[1]);
  if (id === undefined) throw new Error(`usage: orca task ${sub} <id> ${rest}`.trim());
  return id;
}

function repoOf(cfg: OrcaConfig, v: unknown): string | undefined {
  const name = str(v);
  if (name === undefined) return undefined;
  if (!cfg.repos.some((r) => r.name === name)) throw new Error(`--repo must be one of: ${cfg.repos.map((r) => r.name).join(", ")}`);
  return name;
}

const brief = (t: TaskView): string => `${taskRef(t.id)} "${t.title}" (${t.kind}, ${t.shown}${t.owner ? `, owner ${t.owner}` : ""})`;

/** Run one `orca task …`. `agent` is the caller's name, recorded as who linked. `wake` is the caller's
 *  wake in flight: `add` links the task to the user message that started it (shared/taskSource.ts). */
export async function taskTool(cfg: OrcaConfig, agent: string, words: string[], args: Args, wake?: WakeInfo): Promise<string> {
  // A switch takes the next word as its value in bin/orca (`orca task done --no-pr t3`): give the word
  // back to the words, in its place after the subcommand.
  words = [...words];
  args = { ...args };
  for (const name of SWITCHES) {
    const v = args[name];
    if (typeof v === "string" && v) { words.splice(1, 0, v); args[name] = ""; }
  }
  const sub = words[0] ?? "";
  const by = `agent:${agent}`;
  try {
    switch (sub) {
      case "add": {
        // `--title` is required; the text may also be the words after `add`.
        const source = await resolveSource(args, wake, agent);
        const t = await tasks.create({
          title: str(args.title) ?? "", text: str(args.text) ?? words.slice(1).join(" ").trim(),
          ...(args.kind !== undefined ? { kind: args.kind } : {}), ...(repoOf(cfg, args.repo) ? { repo: repoOf(cfg, args.repo) } : {}),
          ...(str(args.owner) ? { owner: str(args.owner) } : {}), origin: "agent", ...(source ? { source } : {}),
        });
        const from = t.source ? ` From the user's message ${t.source.messageIds.map((id) => `#${id}`).join(", ")}.` : "";
        return `Added ${brief(t)}.${from} Start it with orca spawn --task ${taskRef(t.id)} …, or link an agent with orca task link ${taskRef(t.id)} --agent <name or repo/branch>.`;
      }
      case "list": {
        const status = args.status !== undefined ? parseTaskStatus(args.status) : undefined;
        if (args.status !== undefined && !status) throw new Error("--status must be pending, in_progress or done");
        const kind = args.kind !== undefined ? parseTaskKind(args.kind) : undefined;
        if (args.kind !== undefined && !kind) throw new Error("--kind must be code, research, review, deploy or ops");
        const rows = await tasks.list({
          all: args.all !== undefined, ...(status ? { status } : {}), ...(kind ? { kind } : {}),
          ...(repoOf(cfg, args.repo) ? { repo: repoOf(cfg, args.repo) } : {}), ...(str(args.owner) ? { owner: str(args.owner) } : {}),
        });
        return rows.length ? rows.map(taskLine).join("\n") : `No ${args.all !== undefined || status ? "" : "open "}tasks.`;
      }
      case "show": {
        const id = idOf(words, "show", "");
        const t = await tasks.get(id);
        if (!t) throw new Error(`no task ${taskRef(id)}`);
        return taskText(t);
      }
      case "status": {
        const id = idOf(words, "status", "pending|in_progress [--note \"…\"]");
        const raw = words[2] ?? args.status;
        const status = raw === undefined ? undefined : parseTaskStatus(raw);
        if (raw !== undefined && !status) throw new Error("the status must be pending or in_progress (for done: orca task done)");
        if (status === "done") throw new Error("use orca task done <id> [--report \"…\"] [--no-pr]: done needs a delivery record");
        if (!status && str(args.note) === undefined) throw new Error("usage: orca task status <id> pending|in_progress [--note \"…\"]");
        const t = await tasks.update(id, { ...(status ? { status } : {}), ...(typeof args.note === "string" ? { note: args.note } : {}) });
        return `${brief(t)}${t.note ? `. Note: ${t.note}` : ""}.`;
      }
      case "done": {
        const id = idOf(words, "done", "[--report \"…\"] [--no-pr]");
        const t = await tasks.update(id, { status: "done", ...(typeof args.report === "string" ? { report: args.report } : {}), noPr: args["no-pr"] !== undefined });
        return t.shown === "done"
          ? `Done: ${brief(t)}.`
          : `Marked done: ${brief(t)}. Its shown state is "${t.shown}" until its PRs settle.`;
      }
      case "link": {
        const id = idOf(words, "link", "[--agent <name or repo/branch>]… [--pr <repo>#<n>] [--force] [--remove]");
        const remove = args.remove !== undefined;
        const given = many(args.agent);
        const t = await tasks.link(id, { agents: given, prs: many(args.pr), remove, force: args.force !== undefined, by, ...(repoOf(cfg, args.repo) ? { defaultRepo: repoOf(cfg, args.repo) } : {}) });
        // One agent per task is the aim, not a rule: a second live agent links, and the answer says so.
        const live = t.agents.filter((a) => !a.archived);
        const note = !remove && given.length && live.length > 1 ? ` Note: ${taskRef(id)} has ${live.length} agents; the aim is one agent per task.` : "";
        return `${remove ? "Unlinked" : "Linked"}. ${brief(t)}: ${t.agents.length} agent${t.agents.length === 1 ? "" : "s"}, ${t.prs.length} PR${t.prs.length === 1 ? "" : "s"}.${note}`;
      }
      case "assign": {
        const id = idOf(words, "assign", "--to <agent>");
        const to = str(args.to) ?? str(words[2]);
        if (!to) throw new Error("usage: orca task assign <id> --to <agent>");
        const t = await tasks.update(id, { owner: to });
        return `Assigned ${brief(t)}.`;
      }
      default:
        throw new Error(TASK_USAGE);
    }
  } catch (e) {
    if (e instanceof tasks.TaskError) throw new Error(e.message);
    throw e;
  }
}
