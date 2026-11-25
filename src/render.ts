import MarkdownIt, { type Token } from "markdown-it";
import { createHash } from "node:crypto";
import { frontMatterEnd, scan, stripReview, withPlaceholders, type Thread } from "./critic";

/** A unit of review: a heading, paragraph, list item, table, code block, quote or rule. Lines are 0-based, `end` exclusive. */
export type Block = {
  id: number;
  kind: string;
  start: number;
  end: number;
  /** A list item's own lines, without the items nested in it. */
  own: [number, number][];
  level?: number;
  /** Its source without comments: what a diff shows. */
  text: string;
  /** Empty when there's nothing to review, such as a line holding only a comment. */
  hash: string;
};

export type Rendered = {
  html: string;
  blocks: Block[];
  threads: Thread[];
  /** Each heading's section: the blocks under it, itself included. */
  sections: Record<number, number[]>;
};

const TRACKED = new Set(["heading_open", "paragraph_open", "blockquote_open", "table_open", "fence", "code_block", "hr", "html_block"]);

function placeholderHtml(code: string): string {
  const id = code.slice(1);
  if (code[0] === "h") return `<mark class="mr-hl" data-t="${id}">`;
  if (code[0] === "H") return "</mark>";
  return `<span class="mr-anchor" data-t="${id}"></span>`;
}

const md = new MarkdownIt({ html: true, linkify: true });
const commentMd = new MarkdownIt({ linkify: true });

/** A comment's text as HTML: inline Markdown, no raw HTML. */
export const commentHtml = (body: string) => commentMd.renderInline(body);
md.inline.ruler.before("text", "pair_review", (state, silent) => {
  if (state.src.charCodeAt(state.pos) !== 0x7b || state.src.charCodeAt(state.pos + 1) !== 0xe000) return false;
  const end = state.src.indexOf("}", state.pos);
  if (!silent) state.push("pair_review", "", 0).content = state.src.slice(state.pos + 2, end);
  state.pos = end + 1;
  return true;
});
md.renderer.rules.pair_review = (tokens, idx) => placeholderHtml(tokens[idx]!.content);
for (const name of ["fence", "code_block", "html_block"] as const) {
  const original = md.renderer.rules[name]!;
  md.renderer.rules[name] = (tokens, idx, options, env, self) => {
    const token = tokens[idx]!;
    const html = original(tokens, idx, options, env, self);
    const block = token.meta?.reviewBlock as number | undefined;
    return block === undefined ? html : `<div data-b="${block}" data-line="${token.map![0]}">${html}</div>`;
  };
}

function frontMatterAsFence(src: string, text: string): string {
  const end = frontMatterEnd(src);
  if (!end) return text;
  const lines = text.split("\n");
  lines[0] = "```yaml";
  lines[src.slice(0, end).trimEnd().split("\n").length - 1] = "```";
  return lines.join("\n");
}

function parse(src: string, threads: Thread[]): Token[] {
  return md.parse(frontMatterAsFence(src, withPlaceholders(src, threads)), {});
}

function subtract([from, to]: [number, number], holes: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  let pos = from;
  for (const [s, e] of holes) {
    if (s > pos) out.push([pos, s]);
    pos = Math.max(pos, e);
  }
  if (pos < to) out.push([pos, to]);
  return out;
}

/** Marks each reviewable block's token with its id. Inside quotes, tables and list items, only list items count. */
function trackBlocks(tokens: Token[]): Omit<Block, "text" | "hash">[] {
  const blocks: Omit<Block, "text" | "hash">[] = [];
  const containers: string[] = [];
  const items: (number | undefined)[] = [];
  const nested = new Map<number, [number, number][]>();

  for (const token of tokens) {
    const contained = containers.some((c) => c === "blockquote_open" || c === "table_open");
    const inItem = containers.includes("list_item_open");
    const tracked = !!token.map && !contained && (token.type === "list_item_open" || (!inItem && TRACKED.has(token.type)));

    if (tracked) {
      const id = blocks.length;
      const [start, end] = token.map!;
      blocks.push({
        id,
        kind: token.type.replace(/_open$/, ""),
        start,
        end,
        own: [[start, end]],
        level: token.type === "heading_open" ? Number(token.tag.slice(1)) : undefined,
      });
      if (token.nesting === 1) {
        token.attrSet("data-b", String(id));
        token.attrSet("data-line", String(start));
      } else {
        token.meta = { reviewBlock: id };
      }
      const parent = token.type === "list_item_open" ? items[items.length - 1] : undefined;
      if (parent !== undefined) nested.set(parent, [...(nested.get(parent) ?? []), [start, end]]);
    }

    if (token.nesting === 1) {
      containers.push(token.type);
      if (token.type === "list_item_open") items.push(tracked ? blocks.length - 1 : undefined);
    } else if (token.nesting === -1 && containers.pop() === "list_item_open") {
      items.pop();
    }
  }

  for (const [id, holes] of nested) blocks[id]!.own = subtract([blocks[id]!.start, blocks[id]!.end], holes);
  return blocks;
}

function headingIds(tokens: Token[]): void {
  const seen = new Map<string, number>();
  tokens.forEach((token, i) => {
    if (token.type !== "heading_open") return;
    const base = (tokens[i + 1]?.content ?? "")
      .replace(/\{[^}]*\}/g, "")
      .toLowerCase()
      .trim()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/\s/g, "-");
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    token.attrSet("id", n ? `${base}-${n}` : base);
  });
}

function sectionsOf(blocks: Block[]): Record<number, number[]> {
  const sections: Record<number, number[]> = {};
  blocks.forEach((heading, i) => {
    if (heading.level === undefined) return;
    const members = [heading.id];
    for (const next of blocks.slice(i + 1)) {
      if (next.level !== undefined && next.level <= heading.level) break;
      members.push(next.id);
    }
    sections[heading.id] = members;
  });
  return sections;
}

function hashOf(text: string): string {
  if (!/[^\s#>*+\-_`~|:.)\d]/.test(text)) return "";
  return createHash("sha1").update(text.replace(/\s+/g, " ").trim()).digest("hex").slice(0, 16);
}

export function render(src: string): Rendered {
  let threads = scan(src);
  let tokens = parse(src, threads);

  // Markup in indented code and raw HTML stays literal: drop those threads and parse again.
  const literal = new Set(
    tokens
      .filter((t) => t.type === "code_block" || t.type === "html_block")
      .flatMap((t) => [...t.content.matchAll(/\{[hc](\d+)\}/g)].map((m) => Number(m[1]))),
  );
  if (literal.size) {
    threads = threads.filter((t) => !literal.has(t.id)).map((t, id) => ({ ...t, id }));
    tokens = parse(src, threads);
  }

  const tracked = trackBlocks(tokens);
  headingIds(tokens);

  const lines = src.split("\n");
  const frontMatter = frontMatterEnd(src) > 0;
  const blocks = tracked.map((b) => {
    const raw = b.own.map(([s, e]) => lines.slice(s, e).join("\n")).join("\n");
    const text = (frontMatter && b.start === 0 ? raw : stripReview(raw)).trimEnd();
    return { ...b, text, hash: hashOf(text) };
  });

  return { html: md.renderer.render(tokens, md.options, {}), blocks, threads, sections: sectionsOf(blocks) };
}
