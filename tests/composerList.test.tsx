// The chat composer's Enter keys, Slack's rule: Enter and ⌘/Ctrl+Enter send; Shift+Enter breaks the
// line, and on a markdown list line it starts the next item (or ends the list on an empty item), like
// GitHub / Notion. Pure transform and key decision first, then the real ChatComposer in a DOM.
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { apiFake } from "./apiFake";
import * as store from "@/store";
import { ChatComposer, type ComposerCommand } from "@/components/ChatComposer";
import { COARSE_QUERY, enterAction, enterSends } from "@/lib/viewport";
import { listContinuation } from "@/workstream";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The transform with the caret at `|` in `s`. */
const enter = (s: string) => {
  const at = s.indexOf("|");
  const r = listContinuation(s.replace("|", ""), at, at);
  return r && r.text.slice(0, r.caret) + "|" + r.text.slice(r.caret);
};

describe("listContinuation", () => {
  test("bullets, numbers and task items continue with the same marker and indent", () => {
    expect(enter("- one|")).toBe("- one\n- |");
    expect(enter("* one|")).toBe("* one\n* |");
    expect(enter("+ one|")).toBe("+ one\n+ |");
    expect(enter("1. one|")).toBe("1. one\n2. |");
    expect(enter("9) nine|")).toBe("9) nine\n10) |");
    expect(enter("- [ ] task|")).toBe("- [ ] task\n- [ ] |");
    expect(enter("- [x] done|")).toBe("- [x] done\n- [ ] |");
    expect(enter("- a\n  - nested|")).toBe("- a\n  - nested\n  - |");
    expect(enter("1. a\n   3. nested|\n4. b")).toBe("1. a\n   3. nested\n   4. |\n4. b");
  });

  test("an empty item loses its marker and ends the list", () => {
    expect(enter("- a\n- |")).toBe("- a\n|");
    expect(enter("- a\n2. |")).toBe("- a\n|");
    expect(enter("- a\n- [ ] |")).toBe("- a\n|");
    expect(enter("- a\n  - |\nmore")).toBe("- a\n|\nmore");
  });

  test("the text after the caret moves to the new item", () => {
    expect(enter("- one |two")).toBe("- one \n- |two");
  });

  test("anything else is left to plain Enter", () => {
    expect(enter("plain text|")).toBeNull();
    expect(enter("-not a list|")).toBeNull();
    expect(enter("-| one")).toBeNull(); // caret inside the marker
    expect(enter("```\n- code|")).toBeNull(); // in an open fence
    expect(enter("```\nx\n```\n- after|")).toBe("```\nx\n```\n- after\n- |");
    expect(listContinuation("- one", 2, 4)).toBeNull(); // a selection
  });
});

describe("enterAction (the key matrix, pure)", () => {
  const k = (over: Partial<{ shiftKey: boolean; metaKey: boolean; ctrlKey: boolean; altKey: boolean; isComposing: boolean }> = {}) =>
    ({ shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, ...over });
  test("a keyboard: Enter and ⌘/Ctrl+Enter send, on a plain line and on a list line", () => {
    for (const onList of [false, true]) {
      expect(enterAction(k(), false, onList)).toBe("send");
      expect(enterAction(k({ metaKey: true }), false, onList)).toBe("send");
      expect(enterAction(k({ ctrlKey: true }), false, onList)).toBe("send");
    }
  });
  test("a keyboard: Shift+Enter continues a list line, else is the textarea's newline", () => {
    expect(enterAction(k({ shiftKey: true }), false, true)).toBe("list");
    expect(enterAction(k({ shiftKey: true }), false, false)).toBe("default");
    expect(enterAction(k({ shiftKey: true, metaKey: true }), false, true)).toBe("list"); // Shift wins
  });
  test("Alt+Enter and IME composition are left to the textarea, on every device", () => {
    for (const coarse of [false, true]) for (const onList of [false, true]) {
      expect(enterAction(k({ altKey: true }), coarse, onList)).toBe("default");
      expect(enterAction(k({ isComposing: true }), coarse, onList)).toBe("default");
      expect(enterAction(k({ isComposing: true, shiftKey: true }), coarse, onList)).toBe("default");
      expect(enterAction(k({ isComposing: true, metaKey: true }), coarse, onList)).toBe("default");
    }
  });
  test("a touch screen keeps today's rule: Enter is a newline (a list line continues), never a send", () => {
    expect(enterAction(k(), true, false)).toBe("default");
    expect(enterAction(k(), true, true)).toBe("list");
    expect(enterAction(k({ shiftKey: true }), true, true)).toBe("default");
    expect(enterAction(k({ metaKey: true }), true, false)).toBe("newline");
    expect(enterAction(k({ ctrlKey: true }), true, true)).toBe("newline");
  });
  test("enterSends follows it", () => {
    expect(enterSends(k(), false)).toBe(true);
    expect(enterSends(k({ metaKey: true }), false)).toBe(true);
    expect(enterSends(k({ ctrlKey: true }), false)).toBe(true);
    expect(enterSends(k({ shiftKey: true }), false)).toBe(false);
    expect(enterSends(k({ altKey: true }), false)).toBe(false);
    expect(enterSends(k(), true)).toBe(false);
  });
});

beforeAll(() => store.configReady);
const flush = () => new Promise((r) => setTimeout(r, 0));
let root: Root | undefined;
let container: HTMLElement | undefined;
const realMatchMedia = window.matchMedia;
afterEach(async () => {
  act(() => root?.unmount()); container?.remove(); root = container = undefined; localStorage.clear();
  window.matchMedia = realMatchMedia;
  apiFake.reset();
  await act(async () => { await store.refresh(); });
});

/** Answer `(pointer: coarse)` as a touch screen does. afterEach puts the real matchMedia back. */
function touchScreen() {
  window.matchMedia = ((q: string) => ({ matches: q === COARSE_QUERY, media: q, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
}

async function mount(sent: string[], opts: { commands?: ComposerCommand[]; repo?: string } = {}) {
  container = document.createElement("div");
  document.body.appendChild(container);
  await act(async () => {
    root = createRoot(container!);
    root.render(<ChatComposer repo={opts.repo} commands={opts.commands} onSubmit={async (t) => { sent.push(t); }} />);
    await flush();
  });
  return container.querySelector("textarea")!;
}
const type = async (el: HTMLTextAreaElement, text: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, text);
    el.setSelectionRange(text.length, text.length);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
  });
  el.setSelectionRange(text.length, text.length);
};
/** Press Enter (with `init`'s modifiers); answers whether the composer took it (preventDefault). */
const key = async (el: HTMLTextAreaElement, init: KeyboardEventInit = {}) => {
  const ev = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init });
  await act(async () => { el.dispatchEvent(ev); await flush(); });
  return ev.defaultPrevented;
};

/** Stands in for the box's real layout (happy-dom has none): each logical line is `lineHeight` px
 *  tall, only `clientHeight` px of the box is visible, and `scrollTop` is a real settable value —
 *  the same shape the scroll-into-view fix reads. */
function mockScroll(el: HTMLTextAreaElement, clientHeight: number, lineHeight: number) {
  let top = 0;
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => ((el.value.match(/\n/g)?.length ?? 0) + 1) * lineHeight });
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => clientHeight });
  Object.defineProperty(el, "scrollTop", { configurable: true, get: () => top, set: (v: number) => { top = v; } });
}

describe("ChatComposer Enter keys (Slack's rule)", () => {
  test("Shift+Enter on a list line continues the list; on an empty item it ends it; then Enter sends", async () => {
    const sent: string[] = [];
    const el = await mount(sent);
    await type(el, "Plan:\n1. read");
    expect(await key(el, { shiftKey: true })).toBe(true);
    expect(el.value).toBe("Plan:\n1. read\n2. ");
    expect(el.selectionStart).toBe(el.value.length);
    expect(sent).toEqual([]);
    await key(el, { shiftKey: true });
    expect(el.value).toBe("Plan:\n1. read\n");
    await key(el);
    expect(sent).toEqual(["Plan:\n1. read"]);
  });

  test("Enter on a list line sends", async () => {
    const sent: string[] = [];
    const el = await mount(sent);
    await type(el, "- one");
    expect(await key(el)).toBe(true);
    expect(sent).toEqual(["- one"]);
  });

  test("Enter on an empty list item sends what is there", async () => {
    const sent: string[] = [];
    const el = await mount(sent);
    await type(el, "- one\n- ");
    await key(el);
    expect(sent).toEqual(["- one\n-"]);
  });

  for (const mod of ["metaKey", "ctrlKey"] as const) {
    test(`${mod === "metaKey" ? "⌘" : "Ctrl"}+Enter sends, on a plain line and on a list line`, async () => {
      const sent: string[] = [];
      const el = await mount(sent);
      await type(el, "hello");
      expect(await key(el, { [mod]: true })).toBe(true);
      expect(sent).toEqual(["hello"]);
      await type(el, "- one");
      await key(el, { [mod]: true });
      expect(sent).toEqual(["hello", "- one"]);
    });
  }

  test("Enter off a list line sends; Shift+Enter there is the textarea's own newline", async () => {
    const sent: string[] = [];
    const el = await mount(sent);
    await type(el, "hello");
    expect(await key(el, { shiftKey: true })).toBe(false); // not prevented: the textarea puts the newline in
    expect(sent).toEqual([]);
    expect(el.value).toBe("hello");
    await key(el);
    expect(sent).toEqual(["hello"]);
  });

  test("Alt+Enter is left to the textarea, on a plain line and on a list line", async () => {
    const sent: string[] = [];
    const el = await mount(sent);
    for (const text of ["hello", "- one"]) {
      await type(el, text);
      expect(await key(el, { altKey: true })).toBe(false);
      expect(el.value).toBe(text);
    }
    expect(sent).toEqual([]);
  });

  test("mid-IME composition no Enter acts", async () => {
    const sent: string[] = [];
    const el = await mount(sent);
    for (const text of ["hello", "- one"]) {
      await type(el, text);
      for (const init of [{}, { shiftKey: true }, { metaKey: true }, { ctrlKey: true }]) {
        expect(await key(el, { ...init, isComposing: true })).toBe(false);
        expect(await key(el, { ...init, keyCode: 229 })).toBe(false); // Safari's composition signal
        expect(el.value).toBe(text);
      }
    }
    expect(sent).toEqual([]);
  });

  test("a touch screen: Enter is a newline and continues a list line; ⌘/Ctrl+Enter put a newline in; nothing sends", async () => {
    touchScreen();
    const sent: string[] = [];
    const el = await mount(sent);
    await type(el, "hello");
    expect(await key(el)).toBe(false); // the on-screen keyboard's Return: the textarea's newline
    expect(await key(el, { shiftKey: true })).toBe(false);
    await key(el, { metaKey: true });
    expect(el.value).toBe("hello\n");
    await key(el, { ctrlKey: true });
    expect(el.value).toBe("hello\n\n");
    await type(el, "- one");
    await key(el);
    expect(el.value).toBe("- one\n- ");
    await key(el);
    expect(el.value).toBe("- one\n");
    expect(sent).toEqual([]);
  });

  test("with the slash menu open Enter runs the command; Shift+Enter still breaks the line", async () => {
    const ran: string[] = [];
    const commands: ComposerCommand[] = [{ name: "compact", description: "Compact", icon: null, run: () => { ran.push("compact"); } }];
    const sent: string[] = [];
    const el = await mount(sent, { commands });
    await type(el, "- /comp");
    expect(container!.querySelector('[data-slot="chat-composer-commands"]')).not.toBeNull();
    await key(el);
    expect(ran).toEqual(["compact"]);
    expect(sent).toEqual([]);
    await type(el, "- /comp");
    await key(el, { shiftKey: true }); // not the menu's key: the list continues
    expect(ran).toEqual(["compact"]);
    expect(el.value).toBe("- /comp\n- ");
    expect(sent).toEqual([]);
  });

  test("with the @ picker open Enter picks a PR, not a send; Shift+Enter still breaks the line", async () => {
    apiFake.prsData = [{ branch: "auth", number: 6101, title: "Fix auth flow", url: "u", isDraft: false }];
    await act(async () => { await store.refresh(); });
    const sent: string[] = [];
    const el = await mount(sent, { repo: "r" });
    await type(el, "- see @");
    expect(container!.querySelector('[role="listbox"]')).not.toBeNull();
    await key(el);
    expect(el.value).toBe("- see #6101 ");
    expect(sent).toEqual([]);
    await type(el, "- see @");
    await key(el, { shiftKey: true });
    expect(el.value).toBe("- see @\n- ");
    expect(sent).toEqual([]);
  });

  test("Shift+Enter on a list line near the bottom scrolls the new item into view", async () => {
    const sent: string[] = [];
    const el = await mount(sent);
    const lines = Array.from({ length: 9 }, (_, i) => `- item ${i + 1}`).join("\n");
    await type(el, `${lines}\n- item 10`);
    mockScroll(el, 60, 20); // 3 lines visible, 11 lines once the new item lands
    let revealed = false;
    el.scrollIntoView = ((opts?: ScrollIntoViewOptions) => { revealed = opts?.block === "nearest"; }) as typeof el.scrollIntoView;
    await key(el, { shiftKey: true });
    expect(el.value).toBe(`${lines}\n- item 10\n- `);
    expect(el.scrollTop).toBe(160); // 11 lines × 20px, minus the 60px visible — the new item's line pinned to the bottom edge
    expect(revealed).toBe(true); // and any ancestor asked to reveal the box itself
  });
});
