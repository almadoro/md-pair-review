import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Origin } from "./origins";

/**
 * Every block of the file as of the reviewer's last mark, in order. `prev` is a changed block's text
 * when it was last reviewed.
 */
type Entry = { h: string; text: string; reviewed: boolean; prev?: string };
export type Snapshot = { version: 1; entries: Entry[] };

export type BlockState = { state: "reviewed" | "changed" | "unreviewed" | "none"; prev?: string };
type Current = { hash: string; text: string };

function lcs(a: string[], b: string[]): [number, number][] {
  const m = b.length + 1;
  const table = new Uint32Array((a.length + 1) * m);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * m + j] = a[i] === b[j] ? table[(i + 1) * m + j + 1]! + 1 : Math.max(table[(i + 1) * m + j]!, table[i * m + j + 1]!);
    }
  }
  const pairs: [number, number][] = [];
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (a[i] === b[j]) pairs.push([i++, j++]);
    else if (table[(i + 1) * m + j]! >= table[i * m + j + 1]!) i++;
    else j++;
  }
  return pairs;
}

/**
 * Each block's state against the snapshot. A block that matches an entry keeps its state. One that doesn't
 * is paired, in order, with the unmatched entries in the same place: it replaced them, so it changed if they
 * were reviewed. One with nothing to pair with is new, and counts as changed too.
 */
export function computeStates(current: Current[], snapshot: Snapshot | undefined): BlockState[] {
  if (!snapshot) return current.map((c) => ({ state: c.hash ? "unreviewed" : "none" }));
  const { entries } = snapshot;
  const reviewed = new Set(entries.filter((e) => e.reviewed).map((e) => e.h));
  const stateOf = (e: Entry): BlockState =>
    e.reviewed ? { state: "reviewed" } : e.prev !== undefined ? { state: "changed", prev: e.prev } : { state: "unreviewed" };

  const states: BlockState[] = [];
  const pairs: [number, number][] = [...lcs(entries.map((e) => e.h), current.map((c) => c.hash)), [entries.length, current.length]];
  let ei = 0;
  for (const [pe, pc] of pairs) {
    for (let k = 0; states.length < pc; k++) {
      const old = entries[ei + k];
      if (reviewed.has(current[states.length]!.hash)) states.push({ state: "reviewed" });
      else if (!old || ei + k >= pe) states.push({ state: "changed", prev: "" });
      else states.push(old.reviewed ? { state: "changed", prev: old.text } : stateOf(old));
    }
    if (pc < current.length) states.push(stateOf(entries[pe]!));
    ei = pe + 1;
  }
  return states.map((s, i) => (current[i]!.hash ? s : { state: "none" }));
}

/** The snapshot after `marks` (block index → reviewed or not). Every other block keeps its state. */
export function nextSnapshot(current: Current[], states: BlockState[], marks: Map<number, boolean>): Snapshot {
  return {
    version: 1,
    entries: current.map((c, i) => {
      const mark = marks.get(i);
      const { state, prev } = states[i]!;
      if (mark !== undefined) return { h: c.hash, text: c.text, reviewed: mark };
      return { h: c.hash, text: c.text, reviewed: state === "reviewed", ...(state === "changed" ? { prev: prev ?? "" } : {}) };
    }),
  };
}

/** One JSON file per Markdown file, in the extension's storage: personal, never in the repo. */
export class ReviewStore {
  constructor(private readonly dir: string) {}

  private file(key: string, kind = "reviews"): string {
    return path.join(this.dir, kind, `${createHash("sha1").update(key).digest("hex")}.json`);
  }

  load(key: string): Snapshot | undefined {
    try {
      const data = JSON.parse(fs.readFileSync(this.file(key), "utf8")) as Snapshot;
      return data.version === 1 ? data : undefined;
    } catch {
      return undefined;
    }
  }

  save(key: string, snapshot: Snapshot): void {
    fs.mkdirSync(path.dirname(this.file(key)), { recursive: true });
    fs.writeFileSync(this.file(key), JSON.stringify(snapshot));
  }

  delete(key: string): void {
    fs.rmSync(this.file(key), { force: true });
  }

  /** What each of the file's threads was first left on, in thread order. */
  loadOrigins(key: string): Origin[] {
    try {
      const data = JSON.parse(fs.readFileSync(this.file(key, "origins"), "utf8")) as { version: number; origins: Origin[] };
      const ok = (o: Origin) => typeof o?.body === "string" && typeof o.text === "string" && typeof o.highlighted === "boolean";
      return data.version === 1 && Array.isArray(data.origins) && data.origins.every(ok) ? data.origins : [];
    } catch {
      return [];
    }
  }

  /** Never throws: without them the preview only loses what threads were first left on. */
  saveOrigins(key: string, origins: Origin[]): void {
    const file = this.file(key, "origins");
    try {
      if (!origins.length) return fs.rmSync(file, { force: true });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ version: 1, origins }));
    } catch {}
  }
}
