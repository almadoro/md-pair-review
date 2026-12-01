import type { Thread } from "./critic";
import type { Block } from "./render";

/**
 * What a thread is on: the text it highlights, or else the block it sits in. The file only holds that text
 * as it is now, so the one from when the thread was first seen is kept beside the review state.
 */
export type Origin = { body: string; text: string; highlighted: boolean };

export function originOf(src: string, blocks: Block[], thread: Thread): Origin {
  const body = thread.comments[0]?.body ?? "";
  if (thread.highlight) return { body, text: src.slice(thread.highlight.textStart, thread.highlight.textEnd), highlighted: true };
  const line = src.slice(0, thread.start).split("\n").length - 1;
  const block = blocks.filter((b) => b.own.some(([s, e]) => s <= line && line < e)).pop();
  return { body, text: block?.text ?? "", highlighted: false };
}

/**
 * Each thread's origin: the known one with the same first comment, or what it's on now if it's new.
 * Threads that haven't changed claim theirs first, so two with the same comment don't swap.
 */
export function track(now: Origin[], known: Origin[]): Origin[] {
  const left = [...known];
  const take = (match: (o: Origin) => boolean) => {
    const i = left.findIndex(match);
    return i < 0 ? undefined : left.splice(i, 1)[0];
  };
  const same = now.map((n) => take((o) => o.body === n.body && o.highlighted === n.highlighted && o.text === n.text));
  return now.map((n, i) => same[i] ?? take((o) => o.body === n.body) ?? n);
}

/**
 * Where a space is missing: a known thread is gone, and its first comment now follows the comments of the
 * thread that was before it. Removing the text between two threads does that, and they read as one.
 */
export function runTogether(threads: Thread[], known: Origin[]): { at: number; body: string }[] {
  const used = new Set<number>();
  const places = threads.map((t) => {
    const i = known.findIndex((o, k) => !used.has(k) && o.body === (t.comments[0]?.body ?? ""));
    if (i >= 0) used.add(i);
    return i;
  });
  return threads.flatMap((t, n) => {
    if (places[n]! < 0) return [];
    let next = places[n]! + 1;
    return t.comments.slice(1).flatMap((c) => {
      if (c.author !== "reviewer" || !c.body || used.has(next) || known[next]?.body !== c.body) return [];
      used.add(next++);
      return [{ at: c.start, body: c.body }];
    });
  });
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** What a thread was on and what's left of it (`now` is empty if nothing is), or undefined if that hasn't changed. */
export function drift(origin: Origin, now: Origin): { text: string; now: string } | undefined {
  // A highlight that's gone means its text is: the block around it was never what the comment was about.
  if (!origin.highlighted && now.highlighted) return undefined;
  const left = origin.highlighted && !now.highlighted ? "" : now.text;
  return squash(origin.text) && squash(origin.text) !== squash(left) ? { text: origin.text, now: left.trim() } : undefined;
}
