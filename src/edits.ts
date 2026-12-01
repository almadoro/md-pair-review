import { codeRanges, frontMatterEnd, scan, type Comment, type Thread } from "./critic";
import type { Block } from "./render";

export type Replacement = { start: number; end: number; text: string };

/** A comment body that can't close its marker early, split its block or add a table cell. */
function clean(body: string): string {
  return body.replace(/<<\}/g, "<< }").replace(/(?<!\\)\|/g, "\\|").replace(/\s*\n\s*/g, " ").trim();
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** What can sit between two rendered characters in the source: emphasis, a link's brackets and target. */
const GAP = "(?:[*_~`\\[]|\\]\\([^)\\s]*\\))*";

/**
 * The source with what never shows as text in the preview blanked out, offsets kept: front matter, code blocks,
 * existing threads, link targets and HTML tags. A highlight can't touch the first three (`closed`), and wraps
 * a code span whole (`spans`), since markup inside code is literal.
 */
function commentable(src: string) {
  const out = [...src];
  const blank = (start: number, end: number) => {
    for (let i = start; i < end; i++) if (out[i] !== "\n") out[i] = "\0";
  };
  const code = codeRanges(src);
  const spans = code.filter(([, , fence]) => !fence);
  const closed = [
    [0, frontMatterEnd(src)] as const,
    ...code.filter(([, , fence]) => fence),
    ...scan(src).map((t) => [t.start, t.end] as const),
  ];
  const inSpan = (i: number) => spans.some(([s, e]) => s <= i && i < e);
  for (const [s, e] of closed) blank(s, e);
  for (const m of src.matchAll(/\]\(([^)\n]*)\)/g)) if (!inSpan(m.index)) blank(m.index + 2, m.index + m[0].length - 1);
  for (const m of src.matchAll(/<[^>\n]+>/g)) if (!inSpan(m.index)) blank(m.index, m.index + m[0].length);
  return { text: out.join(""), closed, spans };
}

/** How many of `d` open or close emphasis in text. An underscore inside a word does neither. */
function delimiters(text: string, d: string): number {
  let t = d.startsWith("_") ? text.replace(/(?<=[\p{L}\p{N}])_+(?=[\p{L}\p{N}])/gu, "") : text;
  if (d.length === 1) t = t.split(d + d).join("");
  return t.split(d).length - 1;
}

/** Grows [s, e) so it doesn't cut a link or an emphasis in half. */
function balance(src: string, s: number, e: number): [number, number] {
  const text = src.slice(s, e);
  if (text.split("[").length > text.split("]").length) {
    const link = /^[^\]\n]*\]\([^)\n]*\)/.exec(src.slice(e));
    if (link) e += link[0].length;
  } else if (text.split("](").length > text.split("[").length) {
    s = Math.max(src.lastIndexOf("[", s), 0);
  }
  const lineStart = src.lastIndexOf("\n", s - 1) + 1;
  const lineEnd = src.indexOf("\n", e) < 0 ? src.length : src.indexOf("\n", e);
  for (const d of ["**", "__", "~~", "*", "_"]) {
    if (delimiters(src.slice(s, e), d) % 2 === 0) continue;
    if (delimiters(src.slice(lineStart, s), d) % 2 === 1) {
      const open = src.lastIndexOf(d, s - 1);
      if (open >= lineStart) s = open;
    } else {
      const close = src.indexOf(d, e);
      if (close >= 0 && close < lineEnd) e = close + d.length;
    }
  }
  return [s, e];
}

function lineStarts(src: string): number[] {
  const starts = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === "\n") starts.push(i + 1);
  return starts;
}

/**
 * A comment on text selected in the preview: the occurrence-th match in the block's own lines gets highlighted.
 * Text that can't be highlighted (in code, say) gets a comment of its own that quotes it.
 */
export function commentOnSelection(src: string, block: Block, selected: string, occurrence: number, body: string): Replacement {
  const starts = lineStarts(src);
  const lineEnd = (line: number) => (starts[line + 1] ?? src.length + 1) - 1;
  const words = selected.trim().split(/\s+/).filter(Boolean);

  if (words.length) {
    const pattern = new RegExp(words.map((w) => [...w].map(escape).join(GAP)).join(`${GAP}\\s+${GAP}`), "g");
    const { text, closed, spans } = commentable(src);
    const matches: [number, number][] = [];
    for (const [first, last] of block.own) {
      const from = starts[first]!;
      for (const m of text.slice(from, lineEnd(last - 1)).matchAll(pattern)) {
        let [s, e] = balance(src, from + m.index, from + m.index + m[0].length);
        for (const [cs, ce] of spans) if (s < ce && cs < e) [s, e] = [Math.min(s, cs), Math.max(e, ce)];
        if (!closed.some(([cs, ce]) => s < ce && cs < e)) matches.push([s, e]);
      }
    }
    const match = matches[Math.min(occurrence, matches.length - 1)];
    if (match) {
      const [s, e] = match;
      // A space keeps a comment that follows from joining this thread.
      const gap = src.startsWith("{>>", e) ? " " : "";
      return { start: s, end: e, text: `{==${src.slice(s, e)}==}{>>${clean(body)}<<}${gap}` };
    }
  }

  const quote = clean(selected).slice(0, 80);
  const comment = `{>>${quote ? `"${quote}": ` : ""}${clean(body)}<<}`;
  if (["paragraph", "heading", "list_item"].includes(block.kind)) {
    // Before a hard line break (two spaces or a backslash), so it stays one.
    const line = src.slice(starts[block.start], lineEnd(block.start)).replace(/\r$/, "");
    const at = (starts[block.start] ?? 0) + line.length - (/( {2,}|\\)$/.exec(line)?.[0].length ?? 0);
    return { start: at, end: at, text: ` ${comment}` };
  }
  const at = lineEnd(block.end - 1);
  return { start: at, end: at, text: `\n\n${comment}` };
}

/** Rewrites a reviewer's comment. */
export function editComment(comment: Comment, body: string): Replacement {
  return { start: comment.start, end: comment.end, text: `{>>${clean(body)}<<}` };
}

/** Removes a reply. Replies sit right after the comment before them, so nothing is left between the two. */
export function deleteComment(comment: Comment): Replacement {
  return { start: comment.start, end: comment.end, text: "" };
}

export function reply(thread: Thread, body: string): Replacement {
  return { start: thread.end, end: thread.end, text: `{>>${clean(body)}<<}` };
}

/** Removes a thread's comments and keeps the text it highlighted. A thread on a line of its own takes the line with it. */
export function resolve(src: string, thread: Thread): Replacement {
  if (thread.highlight) {
    return { start: thread.start, end: thread.end, text: src.slice(thread.highlight.textStart, thread.highlight.textEnd) };
  }
  const lineStart = src.lastIndexOf("\n", thread.start - 1) + 1;
  const next = src.indexOf("\n", thread.end);
  const alone = !src.slice(lineStart, thread.start).trim() && !src.slice(thread.end, next < 0 ? src.length : next).trim();
  if (!alone) {
    // One of the spaces around it goes too, but never the one a list, quote or heading marker needs, nor the only one between two words.
    const prefix = src.slice(lineStart, thread.start);
    const rest = src.slice(thread.end);
    if (!prefix || /^(?:[ \t>]*(?:[-*+]|\d+[.)]|#{1,6}))*[ \t>]* $/.test(prefix)) {
      if (rest[0] === " ") return { start: thread.start, end: thread.end + 1, text: "" };
      return { start: prefix && /^\r?(?:\n|$)/.test(rest) ? thread.start - 1 : thread.start, end: thread.end, text: "" };
    }
    // A word comes next, maybe behind an opening quote or emphasis. A closing one, or punctuation, takes no space before it.
    const word = /^[*_~"']*(?:[\p{L}\p{N}(\[{`<“‘]|\\[^\r\n])/u.test(rest);
    return { start: src[thread.start - 1] === " " && !word ? thread.start - 1 : thread.start, end: thread.end, text: "" };
  }
  let start = lineStart;
  let end = next < 0 ? src.length : next + 1;
  // Take one blank line along only if one stays to separate the blocks around it.
  if (lineStart === 0 || /\n[ \t\r]*\n$/.test(src.slice(0, lineStart))) end += /^[ \t\r]*\n/.exec(src.slice(end))?.[0].length ?? 0;
  if (next < 0 && start > 0) start--;
  return { start, end, text: "" };
}
