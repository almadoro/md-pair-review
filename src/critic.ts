// Finds comment threads (CriticMarkup) in a Markdown source. The format is in skills/md-pair-review/SKILL.md.

export type Comment = {
  start: number;
  end: number;
  author: "reviewer" | "agent";
  body: string;
};

export type Thread = {
  id: number;
  start: number;
  end: number;
  highlight?: { textStart: number; textEnd: number };
  comments: Comment[];
};

/** Agent replies start with `agent:`. Older ones may carry a tag, as in `agent(done):`. */
const AGENT = /^agent(?:\([\w-]*\))?:\s*/i;
const FENCE = /^[ \t]*(`{3,}|~{3,})/;

/** Where a construct closes, or -1. Markup never spans a blank line, which would split its block. */
function closing(src: string, from: number, close: string): number {
  const at = src.indexOf(close, from);
  return at < 0 || /\n[ \t\r]*\n/.test(src.slice(from, at)) ? -1 : at;
}

/** The comments that start at `from`, one right after another: a space between two starts a new thread. */
function commentsAt(src: string, from: number): Comment[] {
  const comments: Comment[] = [];
  for (let p = from; ; ) {
    const close = src.startsWith("{>>", p) ? closing(src, p + 3, "<<}") : -1;
    if (close < 0) return comments;
    const raw = src.slice(p + 3, close).trim();
    const agent = AGENT.exec(raw);
    comments.push(
      agent
        ? { start: p, end: close + 3, author: "agent", body: raw.slice(agent[0].length) }
        : { start: p, end: close + 3, author: "reviewer", body: raw },
    );
    p = close + 3;
  }
}

/** The length of a YAML front matter, or 0. Its text is data, never review markup. */
export function frontMatterEnd(src: string): number {
  return /^---[ \t]*\r?\n(?:[\s\S]*?\r?\n)??(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(src)?.[0].length ?? 0;
}

/** The [start, end) ranges of fenced code blocks (`fence` true) and inline code spans, where markup is literal. */
export function codeRanges(src: string): [start: number, end: number, fence: boolean][] {
  const ranges: [number, number, boolean][] = [];
  let fence: { marker: string; start: number } | undefined;
  for (let i = 0; i < src.length; ) {
    if (i === 0 || src[i - 1] === "\n") {
      const lineEnd = src.indexOf("\n", i) < 0 ? src.length : src.indexOf("\n", i);
      const line = src.slice(i, lineEnd);
      const marker = FENCE.exec(line)?.[1];
      if (fence) {
        if (marker && marker[0] === fence.marker[0] && marker.length >= fence.marker.length && line.trim() === marker) {
          ranges.push([fence.start, lineEnd, true]);
          fence = undefined;
        }
        i = lineEnd + 1;
        continue;
      }
      if (marker) {
        fence = { marker, start: i };
        i = lineEnd + 1;
        continue;
      }
    }
    // A comment's text is never code, so a backtick in it can't open a span.
    const comment = src.startsWith("{>>", i) ? closing(src, i + 3, "<<}") : -1;
    if (comment >= 0) {
      i = comment + 3;
      continue;
    }
    if (src[i] !== "`") {
      i++;
      continue;
    }
    let run = 1;
    while (src[i + run] === "`") run++;
    let close = closing(src, i + run, "`".repeat(run));
    while (close >= 0 && src[close + run] === "`") close = closing(src, close + run + 1, "`".repeat(run));
    if (close >= 0) ranges.push([i, close + run, false]);
    i = close < 0 ? i + run : close + run;
  }
  if (fence) ranges.push([fence.start, src.length, true]);
  return ranges;
}

export function scan(src: string): Thread[] {
  const threads: Thread[] = [];
  const code = codeRanges(src);
  let c = 0;
  for (let i = frontMatterEnd(src); i < src.length; i++) {
    while (code[c] && code[c]![1] <= i) c++;
    if (code[c] && code[c]![0] <= i) {
      i = code[c]![1] - 1;
      continue;
    }
    if (src[i] !== "{") continue;

    const close = src.startsWith("{==", i) ? closing(src, i + 3, "==}") : -1;
    const comments = commentsAt(src, close >= 0 ? close + 3 : i);
    if (close < 0 && !comments.length) continue;
    const end = comments.length ? comments[comments.length - 1]!.end : close + 3;
    threads.push({
      id: threads.length,
      start: i,
      end,
      highlight: close >= 0 ? { textStart: i + 3, textEnd: close } : undefined,
      comments,
    });
    i = end - 1;
  }
  return threads;
}

/** The text a reader reviews: comments dropped, highlights unwrapped. */
export function stripReview(text: string): string {
  return text.replace(/[ \t]*\{>>[\s\S]*?<<\}/g, "").replace(/\{==([\s\S]*?)==\}/g, "$1");
}

/**
 * The source with each thread replaced by placeholders, `{<code>}`, that the renderer turns into HTML.
 * `{` stops markdown-it's text rule, so its inline rule sees them. Newlines are kept, so blocks keep their lines.
 */
export function withPlaceholders(src: string, threads: Thread[]): string {
  let out = "";
  let pos = 0;
  const cut = (start: number, end: number, text: string) => {
    out += src.slice(pos, start) + text;
    pos = end;
  };
  for (const t of threads) {
    if (t.highlight) {
      cut(t.start, t.highlight.textStart, `{h${t.id}}`);
      cut(t.highlight.textEnd, t.highlight.textEnd + 3, "{H}");
    }
    t.comments.forEach((c, n) => {
      const anchor = !t.highlight && n === 0 ? `{c${t.id}}` : "";
      cut(c.start, c.end, anchor + src.slice(c.start, c.end).replace(/[^\n]/g, ""));
    });
  }
  return out + src.slice(pos);
}
