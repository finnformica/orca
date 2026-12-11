// Files from a paste event in the chat composer. Pure parse first, then the real ChatComposer in a
// DOM: a paste event (items, or `.files` only), on desktop and on a phone, where the paperclip
// opens the native file picker the same way (Finn asked for this instead of #521's phone menu).
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import "./apiFake";
import * as store from "@/store";
import { ChatComposer } from "@/components/ChatComposer";
import { NARROW_QUERY } from "@/lib/viewport";
import { CLIPBOARD_EMPTY, isFilePathText, pastedFiles } from "@/lib/clipboardFiles";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const png = (name = "image.png") => new File([new Uint8Array([137, 80, 78, 71])], name, { type: "image/png" });
// Finn's case (2026-11-27): a bank statement copied in the iOS Files app.
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const xlsx = () => new File([new Uint8Array(17 * 1024)], "account_statement.xlsx", { type: XLSX });
const fileItem = (f: File) => ({ kind: "file", type: f.type, getAsFile: () => f });

describe("pastedFiles", () => {
  test("reads the files of `items` (a desktop screenshot paste)", () => {
    const f = png();
    expect(pastedFiles({ items: [fileItem(f), { kind: "string", type: "text/plain", getAsFile: () => null }], files: [f] })).toEqual([f]);
  });
  test("falls back to `.files` when `items` has no file", () => {
    const f = png();
    expect(pastedFiles({ items: [], files: [f] })).toEqual([f]);
  });
  test("an .xlsx in `.files` only (WebKit's paste of a copied file) attaches", () => {
    const f = xlsx();
    expect(pastedFiles({ items: [], files: [f] })).toEqual([f]);
    expect(pastedFiles({ items: [fileItem(f)], files: [f] })).toEqual([f]);
  });
  test("text only, or no data, is no file", () => {
    expect(pastedFiles({ items: [{ kind: "string", type: "text/plain", getAsFile: () => null }], files: [] })).toEqual([]);
    expect(pastedFiles(null)).toEqual([]);
  });
});

describe("isFilePathText", () => {
  test("a copied file's path is not text to keep", () => {
    expect(isFilePathText("file:///private/var/mobile/Library/Mobile%20Documents/account_statement.xlsx")).toBe(true);
    expect(isFilePathText("/private/var/mobile/Containers/Shared/AppGroup/x/account_statement.xlsx\n")).toBe(true);
    expect(isFilePathText("see file:///tmp/a.xlsx")).toBe(false);
    expect(isFilePathText("https://example.com/a.xlsx")).toBe(false);
    expect(isFilePathText("")).toBe(false);
  });
});

const flush = () => new Promise((r) => setTimeout(r, 0));
let root: Root | undefined;
let container: HTMLElement | undefined;
const realMatchMedia = window.matchMedia;
beforeAll(() => store.configReady);
beforeEach(() => { localStorage.clear(); });
afterEach(() => {
  act(() => root?.unmount()); container?.remove(); root = container = undefined; localStorage.clear();
  window.matchMedia = realMatchMedia;
});

const phone = () => {
  window.matchMedia = ((query: string) => ({ matches: query === NARROW_QUERY, media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
};

async function mount() {
  container = document.createElement("div");
  document.body.appendChild(container);
  await act(async () => {
    root = createRoot(container!);
    root.render(<ChatComposer onSubmit={async () => {}} />);
    await flush();
  });
  return container.querySelector("textarea")!;
}
const chips = () => container!.querySelectorAll('[data-slot="chat-composer-attachments"] > *').length;
async function pasteEvent(el: HTMLElement, data: object) {
  await act(async () => {
    const ev = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "clipboardData", { value: { getData: () => "", ...data } });
    el.dispatchEvent(ev);
    await flush();
  });
}

test("a paste event with an image in `items` attaches it (desktop, unchanged)", async () => {
  const el = await mount();
  await pasteEvent(el, { items: [fileItem(png())], files: [] });
  expect(chips()).toBe(1);
});

test("a paste event with the image only in `.files` attaches it too", async () => {
  const el = await mount();
  await pasteEvent(el, { items: [], files: [png()] });
  expect(chips()).toBe(1);
});

test("a paste event with an .xlsx (iOS long-press Paste of a copied file) attaches it", async () => {
  const el = await mount();
  await pasteEvent(el, { items: [], files: [xlsx()] });
  expect(chips()).toBe(1);
  expect(container!.querySelector('[data-slot="chat-composer-attachments"]')?.textContent).toContain("account_statement.xlsx");
});

test("a paste of only a file's path puts no path in the box and says how to attach", async () => {
  const el = await mount();
  await pasteEvent(el, { items: [], files: [], getData: (t: string) => (t === "text/plain" ? "file:///private/var/mobile/account_statement.xlsx" : "") });
  expect(el.value).toBe("");
  expect(container!.querySelector('[data-slot="chat-composer-error"]')?.textContent).toBe(CLIPBOARD_EMPTY);
});

test("desktop: the paperclip opens the native file picker at once, no menu", async () => {
  await mount();
  const input = container!.querySelector<HTMLInputElement>('input[type="file"]')!;
  let opened = 0;
  input.click = () => { opened++; };
  const attach = container!.querySelector<HTMLElement>('[data-slot="composer-attach"]')!;
  expect(attach.getAttribute("aria-haspopup")).toBeNull();
  await act(async () => { attach.click(); await flush(); });
  expect(opened).toBe(1);
});

test("phone: the paperclip opens the native file picker at once, same as desktop", async () => {
  phone();
  await mount();
  const input = container!.querySelector<HTMLInputElement>('input[type="file"]')!;
  let opened = 0;
  input.click = () => { opened++; };
  const attach = container!.querySelector<HTMLElement>('[data-slot="composer-attach"]')!;
  expect(attach.getAttribute("aria-haspopup")).toBeNull();
  await act(async () => { attach.click(); await flush(); });
  expect(opened).toBe(1);
  expect(document.querySelector('[data-slot="composer-attach-menu"]')).toBeNull();
});

test("phone: a file picked from the native picker attaches", async () => {
  phone();
  await mount();
  const input = container!.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { configurable: true, value: [xlsx()] });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); await flush(); });
  expect(chips()).toBe(1);
  expect(container!.querySelector('[data-slot="chat-composer-attachments"]')?.textContent).toContain("account_statement.xlsx");
});
