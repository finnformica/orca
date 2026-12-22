// The `orca-shot` screenshots a workstream's workers reported, as thumbnails: a row of them under a
// worker report in the chat, and the agent page's Screenshots card (every turn's, newest first).
// Each is the shared ExpandableImage — click for the lightbox, hover for Copy. A task's page draws
// the same card over every agent the task has (`sources`), newest run first.
import { useQueries } from "@tanstack/react-query";
import { queryClient, useRefetchOnChange } from "@/lib/queryClient";
import { api } from "../api";
import { VCard } from "@/components/console";
import { ExpandableImage } from "@/components/ExpandableImage";
import { ago, shotUrl as shotPath, type ShotRef, type TurnShots } from "../workstream";
import { apiUrl } from "@/lib/server";

const shotUrl = (id: string) => apiUrl(shotPath(id));
import { Tip } from "@/components/ui/tip";

const clock = (ms?: number) => (ms ? new Date(ms).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "");

/** A wrapping row of shot thumbnails, each captioned with its label and time. Siblings in the row
 *  are one lightbox gallery — Left/Right in the opened lightbox moves between them. */
export function ShotThumbs({ shots, className }: { shots: ShotRef[]; className?: string }) {
  if (!shots.length) return null;
  const images = shots.map((s) => ({ src: shotUrl(s.id), alt: s.label ?? "screenshot" }));
  return (
    <div data-slot="shot-thumbs" className={`flex flex-wrap gap-3 ${className ?? ""}`}>
      {shots.map((s, i) => (
        <figure key={s.id} data-slot="shot" className="m-0 w-40">
          <ExpandableImage src={shotUrl(s.id)} alt={s.label ?? "screenshot"} downloadName={`${s.id}.png`}
            gallery={shots.length > 1 ? { images, index: i } : undefined}
            className="block" imgClassName="h-24 w-40 rounded-md border object-cover object-top" />
          <figcaption className="text-muted-foreground mt-1 flex gap-1.5 truncate text-xs">
            {s.label && <span className="text-foreground font-medium">{s.label}</span>}
            {s.at ? <Tip label={new Date(s.at).toLocaleString()}><span>{clock(s.at)}</span></Tip> : <span>{clock(s.at)}</span>}
          </figcaption>
        </figure>
      ))}
    </div>
  );
}

/** The agent page's Screenshots: every shot the branch's turns reported, grouped by turn, newest
 *  first. Nothing at all while there are none — most workstreams never take one. `version` re-reads
 *  it (the row's agent status, so a run that just finished shows its shots). `sources` instead of
 *  `repo` / `branch` reads several agents (a task's): their runs merged, newest first, each run
 *  named by its agent. Each source reads the agent page's own query key, so the two share a fetch. */
const NO_SHOTS: TurnShots[] = [];
type ShotSource = { repo: string; branch: string; label?: string };
export function ScreenshotsCard({ repo, branch, sources, version }: { repo?: string; branch?: string; sources?: ShotSource[]; version?: unknown }) {
  const list = sources ?? (repo && branch ? [{ repo, branch }] : []);
  const reads = useQueries({
    queries: list.map((s) => ({ queryKey: ["shots", s.repo, s.branch], queryFn: () => api.shots(s.repo, s.branch).then((g) => (Array.isArray(g) ? g : [])) })),
  }, queryClient);
  const refetch = () => Promise.all(reads.map((r) => r.refetch()));
  useRefetchOnChange(refetch, version);
  const named = list.length > 1;
  const groups = reads.flatMap((r, i) => (r.data ?? NO_SHOTS).map((g) => ({ ...g, label: named ? list[i]!.label : undefined })))
    .sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  const count = groups.reduce((n, g) => n + g.shots.length, 0);
  if (!count) return null;
  return (
    <VCard slot="screenshots" title={`Screenshots (${count})`}>
      <div className="divide-y">
        {groups.map((g) => (
          <div key={g.runId} data-slot="shot-turn" className="space-y-2 p-4">
            <div className="text-muted-foreground text-xs">
              {g.label && <span data-slot="shot-agent" className="text-foreground font-medium">{g.label} · </span>}
              Run {g.at ? <Tip label={new Date(g.at).toLocaleString()}><span>{ago(g.at)}</span></Tip> : null}
            </div>
            <ShotThumbs shots={g.shots} />
          </div>
        ))}
      </div>
    </VCard>
  );
}
