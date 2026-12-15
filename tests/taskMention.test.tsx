// The composer's @ picker lists tasks too: a pick inserts `@t1203 (title)`, and the orchestrator's
// wake prompt names each mentioned task with `orca task show`. Pure rules first, then the real
// composer against the fake api.
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { apiFake } from "./apiFake";
import * as store from "@/store";
import { ChatComposer } from "@/components/ChatComposer";
import { filterMentions, filterTaskMentions, mentionGroups, mentionLabel, orchestratorPrompt, taskMentionIds, taskMentionLabel, type TaskMention } from "@/workstream";
import type { TaskView } from "../shared/tasks";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
beforeAll(() => store.configReady);

const tasks: TaskMention[] = [
  { id: 1189, title: "Old done cleanup", done: true, at: 100 },
  { id: 1203, title: "At-mention tasks in chat", done: false, at: 300 },
  { id: 1210, title: "Fix the auth flow", done: false, at: 500 },
  { id: 1202, title: "Newer done tasks page", done: true, at: 400 },
];

describe("task mentions (pure)", () => {
  test("filterTaskMentions: open first, then done; the newest change first in each half", () => {
    expect(filterTaskMentions(tasks, "").map((t) => t.id)).toEqual([1210, 1203, 1202, 1189]);
  });
  test("filterTaskMentions: a word matches the ref, the number or a title word prefix", () => {
    expect(filterTaskMentions(tasks, "t1203").map((t) => t.id)).toEqual([1203]);
    expect(filterTaskMentions(tasks, "t12").map((t) => t.id)).toEqual([1210, 1203, 1202]);
    expect(filterTaskMentions(tasks, "118").map((t) => t.id)).toEqual([1189]);
    expect(filterTaskMentions(tasks, "at-men").map((t) => t.id)).toEqual([]); // a word is a word: `at-men` is not one
    expect(filterTaskMentions(tasks, "ment chat").map((t) => t.id)).toEqual([1203]);
    expect(filterTaskMentions(tasks, "tasks").map((t) => t.id)).toEqual([1203, 1202]);
    expect(filterTaskMentions(tasks, "t", 2).map((t) => t.id)).toEqual([1210, 1203]); // the limit
  });
  test("filterMentions: the Tasks group comes after Agents and before Workstreams and PRs", () => {
    const m = filterMentions([{ repo: "web", number: 7, title: "Auth PR", state: "open" }], [{ repo: "web", branch: "auth-ws", title: "Auth ws" }], "auth", 8,
      [{ name: "authbot", displayName: "Auth Bot" }], tasks);
    expect(mentionGroups(m).map((g) => g.label)).toEqual(["Agents", "Tasks", "Workstreams", "Pull requests"]);
    expect(m.filter((x) => x.kind === "task").map((x) => x.kind === "task" && x.ref.id)).toEqual([1210]);
  });
  test("taskMentionLabel / mentionLabel: `@t<id> (title)`, the title on one line and cut at 60", () => {
    expect(taskMentionLabel(tasks[1]!)).toBe("@t1203 (At-mention tasks in chat)");
    expect(mentionLabel({ kind: "task", ref: tasks[1]! }, [], 2, "web")).toBe("@t1203 (At-mention tasks in chat)");
    expect(taskMentionLabel({ id: 5, title: "  two\n lines  " })).toBe("@t5 (two lines)");
    expect(taskMentionLabel({ id: 5, title: "" })).toBe("@t5");
    const long = taskMentionLabel({ id: 9, title: "x".repeat(80) });
    expect(long.length).toBe("@t9 ()".length + 60);
    expect(long.endsWith("…)")).toBe(true);
  });
  test("taskMentionIds: each `@t<id>` once, in order; never inside a word, an email or a URL", () => {
    expect(taskMentionIds("see @t1203 (At-mention tasks) and @t1189, then @t1203 again")).toEqual([1203, 1189]);
    expect(taskMentionIds("(@t7) [@t8]\n@t9.")).toEqual([7, 8, 9]);
    expect(taskMentionIds("me@t1203.dev https://x.dev/@t12 a@t3")).toEqual([]);
    expect(taskMentionIds("@t12abc @t0 @tasks @t-1 @T44")).toEqual([44]);
  });
  test("orchestratorPrompt: the user's task mentions get a `## Tasks mentioned` section with the refs", () => {
    const p = orchestratorPrompt({ fresh: false, board: "(empty)", messages: ["close @t1202 (Old) and @t1189 (Older)"] });
    const at = p.indexOf("## Tasks mentioned");
    expect(at).toBeGreaterThan(p.indexOf("## From the user"));
    expect(p.slice(at)).toContain("orca task show <ref>");
    expect(p.slice(at)).toContain("- t1202\n- t1189");
    // No mention, no section; a worker report's `@t…` is not the user's.
    expect(orchestratorPrompt({ fresh: false, board: "(empty)", messages: ["hi"] })).not.toContain("## Tasks mentioned");
    expect(orchestratorPrompt({ fresh: false, board: "(empty)", messages: ["[worker finished] web/x — done: see @t5"] })).not.toContain("## Tasks mentioned");
  });
});

const flush = () => new Promise((r) => setTimeout(r, 0));
let root: Root | undefined;
let container: HTMLElement | undefined;

afterEach(async () => {
  apiFake.reset();
  await act(async () => { await store.refresh(); });
  act(() => root?.unmount());
  container?.remove();
  root = container = undefined;
});

const view = (o: Partial<TaskView>): TaskView => ({
  id: 1, title: "t", text: "", kind: "code", status: "pending", origin: "user", createdAt: 1, updatedAt: 1, agents: [], prs: [], shown: "pending", ...o,
});

describe("ChatComposer @ task pick", () => {
  test("typing @t12 lists the tasks (open first, done marked); a pick inserts `@t<id> (title)`", async () => {
    apiFake.tasksData = [
      view({ id: 1202, title: "Done thing", status: "done", shown: "done", updatedAt: 9, doneAt: 9 }),
      view({ id: 1203, title: "At-mention tasks", updatedAt: 5 }),
    ];
    container = document.createElement("div");
    document.body.appendChild(container);
    await act(async () => {
      root = createRoot(container!);
      root.render(<ChatComposer repo="r" onSubmit={async () => {}} />);
      await flush();
    });
    const box = container.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "see @t12");
      box.setSelectionRange(8, 8);
      box.dispatchEvent(new Event("input", { bubbles: true }));
      for (let i = 0; i < 5; i++) await flush();
    });
    const options = [...container.querySelectorAll('[role="option"][data-mention="task"]')];
    expect(options.map((o) => o.textContent)).toEqual(["t1203At-mention tasks", "t1202Done thingdone"]);
    expect([...container.querySelectorAll('[data-slot="mention-group-heading"]')].map((h) => h.textContent)).toContain("Tasks");
    await act(async () => { options[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true })); await flush(); });
    expect(box.value).toBe("see @t1203 (At-mention tasks) ");
  });
});
