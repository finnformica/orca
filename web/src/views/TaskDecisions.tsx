// A task's decisions as a tree, on the task page (POC; a simple port of chorca's views/Decisions.tsx,
// rules shared/taskDecisions.ts). An agent that meets a choice the task's words left open does not
// wait: it takes an option and writes the question, the options, the one it took and why in its
// final reply's `## Decisions` (server/decisions.ts stores them). The tree reads left to right: a
// question, its options with the taken one marked, and under each option the questions decided
// because of it. The user chooses another option, or types an own one: that choice is fixed, what
// was decided under the old option is drawn void, and ONE message tells the agent to redo the work
// from that point. Every decision and option is keyed by what it is, so a poll changes words and
// marks and leaves an open confirmation and a typed option where they are.
import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../api";
import { queryClient } from "@/lib/queryClient";
import { cn } from "@/lib/utils";
import { VCard } from "@/components/console";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { decisionCounts, decisionTree, decisionsOf, type DecisionNode, type DecisionOption, type TaskDecision } from "../../../shared/taskDecisions";

const LIVE_MS = 10_000;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

type Choose = (uid: string, option: string) => Promise<void>;

export function TaskDecisions({ taskId }: { taskId: number }) {
  const key = ["task-decisions", taskId];
  const q = useQuery({ queryKey: key, queryFn: () => api.taskDecisions(taskId).then((r) => r.decisions), refetchInterval: LIVE_MS }, queryClient);
  const [notice, setNotice] = useState("");
  const decisions = decisionsOf({ decisions: q.data ?? [] });
  if (!decisions.length) return null; // nothing to show: the card appears with the first decision
  const tree = decisionTree(decisions);
  const counts = decisionCounts(tree);
  const choose: Choose = async (uid, option) => {
    const r = await api.chooseDecision(taskId, uid, option);
    queryClient.setQueryData<TaskDecision[]>(key, r.decisions);
    setNotice(r.sent);
  };
  const summary = [`${plural(counts.live, "decision")} ${counts.live === 1 ? "stands" : "stand"}`, counts.yours ? `${counts.yours} yours` : "", counts.void ? `${counts.void} void` : ""]
    .filter(Boolean).join(" · ");
  return (
    <VCard title="Decisions" slot="task-decisions" aside={<span className="text-muted-foreground text-xs" data-slot="decisions-count">{summary}</span>} bodyClass="space-y-3 px-4 py-3">
      <p className="text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-1 text-xs" data-slot="decisions-legend">
        <span className="flex items-center gap-1.5"><i aria-hidden className="h-3 w-5 rounded-sm border border-emerald-600 bg-emerald-500/10" />the agent chose this</span>
        <span className="flex items-center gap-1.5"><i aria-hidden className="h-3 w-5 rounded-sm border border-violet-600 bg-violet-500/10" />you chose this</span>
        <span className="flex items-center gap-1.5"><i aria-hidden className="h-3 w-5 rounded-sm border" />not taken</span>
        <span className="flex items-center gap-1.5"><i aria-hidden className="h-3 w-5 rounded-sm border border-dashed" />void: made under an option no longer taken</span>
      </p>
      {notice && <p role="status" className="text-xs" data-slot="decisions-sent">{notice}</p>}
      <div className="overflow-auto pb-2" data-slot="decisions-canvas">
        <div className="flex w-max flex-col gap-6">
          {tree.map((n) => <Decision key={n.decision.uid} node={n} choose={choose} />)}
        </div>
      </div>
    </VCard>
  );
}

/** One decision: its question, then its options in a column, each with what was decided under it. */
function Decision({ node, choose }: { node: DecisionNode; choose: Choose }) {
  const d = node.decision;
  return (
    <div className="flex items-start" data-decision={d.uid} data-live={node.live} data-yours={node.yours}>
      <div className={cn("w-56 shrink-0 rounded-lg border px-3 py-2", node.live ? "bg-background border-foreground/50" : "text-muted-foreground border-dashed")}>
        <p className="text-[13px] leading-snug font-semibold" data-slot="decision-question">{d.question}</p>
        <p className="text-muted-foreground mt-1 text-[11px]" data-slot="decision-by">
          <span className="tabular-nums">{d.uid}</span> · {!node.live ? "void" : node.yours ? <span className="text-violet-700 dark:text-violet-300">you chose</span>
            : `the agent chose${d.agent ? ` (${d.agent.branch})` : ""}`}
        </p>
      </div>
      <span aria-hidden className={cn("mt-5 w-6 shrink-0 border-t", !node.live && "border-dashed")} />
      <div className={cn("flex flex-col gap-2 border-l", !node.live && "border-dashed")}>
        {node.options.map((o) => <Option key={o.text} node={node} option={o} choose={choose} />)}
        {node.live && <Other uid={d.uid} question={d.question} choose={choose} />}
      </div>
    </div>
  );
}

/** One option. The taken one says why; another one of a live decision asks once before it becomes
 *  the user's choice. The confirmation is this option's own state. */
function Option({ node, option: o, choose }: { node: DecisionNode; option: DecisionOption; choose: Choose }) {
  const [asked, setAsked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const d = node.decision;
  const can = node.live && !o.taken;
  const confirm = async () => {
    setBusy(true); setError("");
    try { await choose(d.uid, o.text); setAsked(false); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    setBusy(false);
  };
  const tone = !node.live ? "border-dashed text-muted-foreground" : o.taken ? (node.yours ? "border-violet-600 bg-violet-500/10" : "border-emerald-600 bg-emerald-500/10") : "bg-background";
  const tag = o.taken ? (node.yours ? "your choice" : "taken") : o.sessions ? "the agent's choice" : "not taken";
  return (
    <div className="flex items-start" data-option={o.text} data-taken={o.taken}>
      <span aria-hidden className={cn("mt-4 w-4 shrink-0 border-t", !node.live && "border-dashed", o.taken && node.live && (node.yours ? "border-violet-600" : "border-emerald-600"))} />
      <div className={cn("flex w-64 shrink-0 flex-col gap-1 rounded-lg border px-2.5 py-1.5", tone)}>
        <p className={cn("font-mono text-[10px] tracking-wide uppercase", !node.live ? "" : o.taken ? (node.yours ? "text-violet-700 dark:text-violet-300" : "text-emerald-700 dark:text-emerald-400") : "text-muted-foreground")} data-slot="option-tag">{tag}</p>
        <p className="text-[13px] leading-snug" data-slot="option-text">{o.text}</p>
        {((o.taken && !node.yours) || o.sessions) && d.why && <p className="text-muted-foreground text-xs" data-slot="option-why">Why: {d.why}</p>}
        {can && (asked
          ? <span className="flex flex-wrap items-center gap-1">
              <Button size="sm" className="h-7 text-xs" disabled={busy} aria-busy={busy} onClick={() => void confirm()}>{busy ? "Saving…" : "Confirm"}</Button>
              <Button size="sm" variant="outline" className="h-7 text-xs" disabled={busy} aria-label="Keep the choice as it is" onClick={() => { setAsked(false); setError(""); }}>Keep</Button>
              <span className="text-muted-foreground text-[11px]">The agent goes back to this point.</span>
            </span>
          : <span><Button size="sm" variant="outline" className="h-7 text-xs" aria-label={`Choose instead: ${o.text}`} onClick={() => setAsked(true)}>Choose this instead</Button></span>)}
        {error && <span role="alert" className="text-destructive text-xs">{error}</span>}
      </div>
      {o.under.length > 0 && <>
        <span aria-hidden className={cn("mt-4 w-6 shrink-0 border-t", !o.under[0]!.live && "border-dashed")} />
        <div className="flex flex-col gap-3">{o.under.map((n) => <Decision key={n.decision.uid} node={n} choose={choose} />)}</div>
      </>}
    </div>
  );
}

/** An option in the user's own words. The draft is this form's own state: a poll never writes it. */
function Other({ uid, question, choose }: { uid: string; question: string; choose: Choose }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!text.trim()) return;
    setBusy(true); setError("");
    try { await choose(uid, text.trim()); setText(""); } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    setBusy(false);
  };
  return (
    <form className="flex items-start" data-slot="option-other" onSubmit={(e) => void submit(e)}>
      <span aria-hidden className="mt-4 w-4 shrink-0 border-t border-dashed" />
      <span className="flex flex-col gap-1">
        <span className="flex items-center gap-1">
          <Input value={text} onChange={(e) => setText(e.target.value)} maxLength={200} placeholder="another option…" aria-label={`Another option for: ${question}`}
            className="h-8 w-52 border-dashed bg-transparent text-[13px]" />
          <Button type="submit" size="sm" variant="outline" className="h-8 text-xs" disabled={busy || !text.trim()}>{busy ? "Saving…" : "Choose"}</Button>
        </span>
        {error && <span role="alert" className="text-destructive text-xs">{error}</span>}
      </span>
    </form>
  );
}
