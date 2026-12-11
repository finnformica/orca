// What the chat composer gets from a paste event, as Files or text. Pure, so it's testable without
// a browser.
//
// Why a copied file's path is not text to keep: a non-image file (an .xlsx, a PDF) copied in the
// Files app may arrive as a plain-text path (`file://…`, or an iOS app container path) rather than
// the file itself. The path means nothing to an agent, so `isFilePathText` catches it and the
// composer says to use the paperclip's native file picker instead (CLIPBOARD_EMPTY).

export type PasteItem = { kind: string; type: string; getAsFile(): File | null };
export type PasteData = { items?: ArrayLike<PasteItem> | null; files?: ArrayLike<File> | null };

/** The files of a paste event. Screenshots often come only through `items` (getAsFile), so read
 *  those first; an engine that fills only `.files` still attaches. Never both: a browser that fills
 *  both lists the same file twice. */
export function pastedFiles(data: PasteData | null | undefined): File[] {
  if (!data) return [];
  const fromItems = Array.from(data.items ?? [])
    .filter((it) => it.kind === "file")
    .map((it) => it.getAsFile())
    .filter((f): f is File => Boolean(f));
  return fromItems.length ? fromItems : Array.from(data.files ?? []);
}

/** Text that is only a copied file's path (`file://…`, or an iOS app container path): the file
 *  itself did not come through, and the path means nothing to an agent. */
export function isFilePathText(text: string): boolean {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.length > 0 && lines.every((l) => /^file:\/\//i.test(l) || /^\/(private\/)?var\/mobile\//.test(l));
}

/** Nothing usable came through: a paste of only a copied file's path, with no file behind it. */
export const CLIPBOARD_EMPTY = "Nothing to paste. iOS gives a web page only images and text, not a copied file. Tap the paperclip, then Choose File.";
