// A task's decisions as a tree (POC; port of chorca's orca/web/src/lib/decisions.ts, research
// report /home/orca/research/chorca-decision-tree-2026-12-13). A decision is a choice an agent made
// where the task's words left more than one path open: the question, the options it saw, the one it
// took and why. A decision made because of another names it and the option taken there then, so it
// hangs under that option. Nothing is stored about being void: a decision is live while every
// decision above it still has the option it was made under, so an option chosen back makes what
// was decided under it live again.
//
// Orca's workers have no `orca` verb, so the write path is the `## Decisions` section of the final
// reply: one line per decision in a fixed form (`DECISION_FORM`). `parseDecisionLine` reads one
// line; a line that does not fit stays free text, as it always was. Pure.

export type TaskDecision = {
  uid: string; question: string; options: string[]; chosen: string; why?: string;
  /** The decision this one was made because of, and the option taken there then. */
  under?: { uid?: string; option?: string };
  createdAt?: number; updatedAt?: number;
  /** The user chose this decision's option: when, and what the agent chose before. No agent changes it. */
  operator?: { at?: number; was?: string };
  /** Nobody has taken it (a proposal, chorca PR 3): `chosen` is only the recommended option. */
  proposed?: boolean;
  /** The tasks the user started from its options (proposals only). */
  started?: { option?: string; taskUid?: string }[];
  /** The agent session that recorded it. */
  agent?: { repo: string; branch: string; archived?: boolean };
};

export type DecisionOption = { text: string; taken: boolean;
  /** What the agent took, when the user chose another option since. */
  sessions: boolean;
  /** The identities of the tasks started from this option. */
  started: string[];
  /** The decisions made under this option. */
  under: DecisionNode[] };
export type DecisionNode = { decision: TaskDecision;
  /** Every decision above it still has the option it was made under. */
  live: boolean;
  /** The option taken is the user's choice. */
  yours: boolean;
  options: DecisionOption[] };

export const DECISION_LIMITS = { perTask: 60, text: 200, why: 300, minOptions: 2, maxOptions: 6 } as const;

/** A task's decisions, oldest first; anything misshapen is left out. */
export const decisionsOf = (task: { decisions?: TaskDecision[] }): TaskDecision[] => (Array.isArray(task.decisions) ? task.decisions : [])
  .filter((d) => d && typeof d.uid === "string" && d.uid && typeof d.question === "string" && Array.isArray(d.options) && typeof d.chosen === "string")
  .sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0) || (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));

/** The tree: the decisions made because of no other at the top, each option holding the decisions
 *  made under it. A decision whose parent is not in the list is at the top. */
export function decisionTree(decisions: TaskDecision[]): DecisionNode[] {
  const known = new Set(decisions.map((d) => d.uid));
  const parentOf = (d: TaskDecision) => (d.under?.uid && d.under.uid !== d.uid && known.has(d.under.uid) ? d.under.uid : null);
  const build = (d: TaskDecision, live: boolean, seen: Set<string>): DecisionNode => {
    const yours = Number(d.operator?.at) > 0;
    const below = seen.has(d.uid) ? [] : decisions.filter((c) => parentOf(c) === d.uid);
    const inside = new Set(seen).add(d.uid);
    // An option a decision below was made under is drawn even if the options no longer list it.
    const texts = [...new Set([...d.options, ...below.map((c) => c.under?.option ?? "")].filter(Boolean))];
    return { decision: d, live, yours, options: texts.map((text) => ({
      text, taken: text === d.chosen, sessions: yours && text === d.operator?.was && text !== d.chosen,
      started: (Array.isArray(d.started) ? d.started : []).filter((t) => t && t.option === text && typeof t.taskUid === "string" && t.taskUid).map((t) => t.taskUid!),
      under: below.filter((c) => c.under?.option === text).map((c) => build(c, live && text === d.chosen, inside)),
    })) };
  };
  return decisions.filter((d) => parentOf(d) === null).map((d) => build(d, true, new Set()));
}

/** How many decisions stand, how many of those are the user's, how many are void, how many
 *  proposals wait for the user, and how many more lie on a path not chosen. */
export function decisionCounts(tree: DecisionNode[]): { live: number; yours: number; void: number; proposed: number; aside: number } {
  const counts = { live: 0, yours: 0, void: 0, proposed: 0, aside: 0 };
  const walk = (nodes: DecisionNode[]) => { for (const n of nodes) {
    if (n.decision.proposed && !n.yours) { if (n.live) counts.proposed++; else counts.aside++; }
    else if (n.live) { counts.live++; if (n.yours) counts.yours++; } else counts.void++;
    for (const o of n.options) walk(o.under);
  } };
  walk(tree);
  return counts;
}

/** A task row's line about its tree: what was decided for the user, and what is proposed to them. */
export function decisionsLink(decisions: TaskDecision[]): string {
  const waiting = decisions.filter((d) => d.proposed && !(Number(d.operator?.at) > 0)).length;
  const made = decisions.length - waiting;
  const changed = decisions.some((d) => Number(d.operator?.at) > 0);
  return [made ? `${made === 1 ? "1 decision" : `${made} decisions`} made for you${changed ? ", some changed by you" : ""}` : "",
    waiting ? `${waiting === 1 ? "1 proposal" : `${waiting} proposals`} for you to start` : ""].filter(Boolean).join(", ") + ": see the tree";
}

/** The decisions that lie under `option` of decision `uid`, at every depth: void once another
 *  option is chosen there. Oldest first. */
export function decisionsUnder(decisions: TaskDecision[], uid: string, option: string): TaskDecision[] {
  const out: TaskDecision[] = [];
  const seen = new Set<string>([uid]);
  const walk = (parent: string, opt?: string) => {
    for (const d of decisions) {
      if (d.under?.uid !== parent || seen.has(d.uid) || (opt !== undefined && d.under.option !== opt)) continue;
      seen.add(d.uid);
      out.push(d);
      walk(d.uid);
    }
  };
  walk(uid, option);
  return out;
}

// ── The write path: one line in the `## Decisions` section ──────────────────────────────────────

/** The form an agent writes, for the outcome contract (shared/agent.ts OUTCOME_CONTRACT). */
export const DECISION_FORM = "Q: <question> | Options: <option>; <option> | Chose: <number> | Why: <reason> | Under: -";

/** A parent named in a reply: `n` is the n-th decision line of the same reply (1-based), `uid` a
 *  stored decision (`d12`). `option` is the option's number (1-based) or its text. */
export type ParsedUnder = { line?: number; uid?: string; option: number | string };
export type ParsedDecision = { question: string; options: string[]; chosen: string; why?: string; under?: ParsedUnder };

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** One `## Decisions` item in the fixed form, or undefined (the line stays free text). Tolerant:
 *  any field order, any case, `**bold**` labels, a `Chose:` by number or by option text, and
 *  options split on `;`. Needs a question, 2 to 6 options and a chosen option among them. */
export function parseDecisionLine(raw: string): ParsedDecision | undefined {
  const line = raw.replace(/\*\*/g, "").replace(/`/g, "").trim();
  if (!/^\s*(q|question)\s*:/i.test(line)) return undefined;
  const fields = new Map<string, string>();
  for (const part of line.split("|")) {
    const m = part.match(/^\s*([a-z ]+?)\s*:\s*([\s\S]*?)\s*$/i);
    if (!m) return undefined;
    const key = m[1]!.toLowerCase().replace(/\s+/g, " ");
    const name = key === "question" ? "q" : key === "option" ? "options" : key === "chosen" || key === "choice" ? "chose" : key === "parent" ? "under" : key;
    fields.set(name, m[2]!);
  }
  const question = fields.get("q")?.trim();
  const options = (fields.get("options") ?? "").split(";").map((o) => o.trim().replace(/^\d+[.)]\s*/, "")).filter(Boolean);
  const chose = fields.get("chose")?.trim() ?? "";
  if (!question || options.length < DECISION_LIMITS.minOptions || options.length > DECISION_LIMITS.maxOptions) return undefined;
  if (new Set(options).size !== options.length) return undefined;
  const n = /^\d+$/.test(chose) ? Number(chose) : NaN;
  const chosen = Number.isInteger(n) ? options[n - 1] : options.find((o) => o.toLowerCase() === chose.toLowerCase());
  if (!chosen) return undefined;
  const why = fields.get("why")?.trim();
  const under = parseUnder(fields.get("under"));
  if (under === null) return undefined;
  return {
    question: clip(question, DECISION_LIMITS.text), options: options.map((o) => clip(o, DECISION_LIMITS.text)), chosen: clip(chosen, DECISION_LIMITS.text),
    ...(why ? { why: clip(why, DECISION_LIMITS.why) } : {}), ...(under ? { under } : {}),
  };
}

/** `-` / empty: none. `2/1`: decision line 2 of this reply, option 1. `d12/2` or `d12/<text>`: a
 *  stored decision. null when it says something else (the line stays free text). */
function parseUnder(raw: string | undefined): ParsedUnder | undefined | null {
  const v = raw?.trim() ?? "";
  if (!v || v === "-" || /^none$/i.test(v)) return undefined;
  const m = v.match(/^(d?)(\d+)\s*[/>#]\s*(.+)$/i);
  if (!m) return null;
  const opt = m[3]!.trim();
  const option = /^\d+$/.test(opt) ? Number(opt) : opt;
  return m[1] ? { uid: `d${m[2]}`, option } : { line: Number(m[2]), option };
}

/** Every decision item of a reply that fits the form, in order. `line` refs count only these. */
export function parseDecisionLines(items: string[]): ParsedDecision[] {
  return items.map(parseDecisionLine).filter((d): d is ParsedDecision => !!d);
}

/** The option text a parsed parent names, given the parent's options. */
export function underOption(under: ParsedUnder, options: string[]): string | undefined {
  return typeof under.option === "number" ? options[under.option - 1] : options.find((o) => o.toLowerCase() === String(under.option).toLowerCase()) ?? String(under.option);
}

// ── The user's choice ───────────────────────────────────────────────────────────────────────────

/** Why the user's choice is refused, or "" when it is fine. */
export function chooseRefusal(d: TaskDecision | undefined, option: string): string {
  if (!d) return "no such decision";
  const o = option.trim();
  if (!o) return "an option is required";
  if (o.length > DECISION_LIMITS.text) return `an option is at most ${DECISION_LIMITS.text} characters`;
  if (o === d.chosen) return "that option is already chosen";
  if (!d.options.includes(o) && d.options.length >= DECISION_LIMITS.maxOptions + 1) return "this decision has too many options";
  return "";
}

/** The decision after the user chose `option`: the operator mark keeps what the agent chose first,
 *  and an own option joins the list. */
export function applyChoice(d: TaskDecision, option: string, now: number): TaskDecision {
  const o = option.trim();
  return {
    ...d, chosen: o, options: d.options.includes(o) ? d.options : [...d.options, o], updatedAt: now,
    operator: { at: now, was: d.operator?.was ?? d.chosen },
  };
}

/** The one message to the agent after the user's choice: the question, the old and new option, the
 *  decisions now void, and "redo from this point". */
export function redoMessage(taskId: number, before: TaskDecision, option: string, voided: TaskDecision[]): string {
  return [
    `[decision changed] The user changed a decision on task t${taskId}. Redo the work from this point.`,
    "",
    `Decision ${before.uid}: ${before.question}`,
    `- You chose: ${before.chosen}`,
    `- The user chose: ${option}`,
    ...(voided.length ? ["", "These later decisions were made under your old option and are now void. Decide them again if they still apply:",
      ...voided.map((d) => `- ${d.uid}: ${d.question} (you chose: ${d.chosen})`)] : []),
    "",
    "The user's choice is fixed: do not change it. Undo what your old option needed, and build the new one.",
    `Record each new decision under this one with "Under: ${before.uid}/<option number>" (option numbers below).`,
    ...[...before.options, ...(before.options.includes(option) ? [] : [option])].map((o, i) => `${i + 1}. ${o}`),
  ].join("\n");
}
