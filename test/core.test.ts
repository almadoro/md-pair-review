import { describe, expect, it } from "vitest";
import { scan, stripReview } from "../src/critic";
import * as edits from "../src/edits";
import { render } from "../src/render";
import { computeStates, nextSnapshot } from "../src/review-state";

const apply = (src: string, r: edits.Replacement) => src.slice(0, r.start) + r.text + src.slice(r.end);
const bodies = (src: string) => scan(src).map((t) => t.comments[0]?.body);
const comment = (src: string, selected: string, occurrence = 0, block = 0) =>
  apply(src, edits.commentOnSelection(src, render(src).blocks[block]!, selected, occurrence, "c"));

describe("scan", () => {
  it("groups a highlight with the comments that follow it", () => {
    const src = "Say {==five minutes==}{>>use the setting<<}{>>agent: now reads settings.login<<} here.";
    const [thread] = scan(src);
    expect(src.slice(thread!.highlight!.textStart, thread!.highlight!.textEnd)).toBe("five minutes");
    expect(src.slice(thread!.start, thread!.end)).toBe("{==five minutes==}{>>use the setting<<}{>>agent: now reads settings.login<<}");
    expect(thread!.comments.map((c) => [c.author, c.body])).toEqual([
      ["reviewer", "use the setting"],
      ["agent", "now reads settings.login"],
    ]);
    expect(scan("{>>a<<}{>>agent(done): b<<}")[0]!.comments.map((c) => c.author)).toEqual(["reviewer", "agent"]);
  });

  it("ignores markup in code and front matter, and markup that spans a blank line", () => {
    expect(bodies("---\ndescription: {>>no<<}\n---\n\n```\n{>>no<<}\n```\n\n`{>>no<<}` {>>yes<<}\n\n{>>open\n\nnever closed<<}")).toEqual(["yes"]);
  });

  it("reads an empty front matter", () => {
    expect(bodies("---\n---\n\nText {>>c<<}\n\n---\n\nMore")).toEqual(["c"]);
  });
});

describe("render", () => {
  it("tracks blocks, with list items apart from the items nested in them", () => {
    const { blocks, sections } = render("# Title\n\nIntro.\n\n- one\n  - nested\n- two\n\n```js\ncode\n```\n");
    expect(blocks.map((b) => [b.kind, b.text])).toEqual([
      ["heading", "# Title"],
      ["paragraph", "Intro."],
      ["list_item", "- one"],
      ["list_item", "  - nested"],
      ["list_item", "- two"],
      ["fence", "```js\ncode\n```"],
    ]);
    expect(sections[0]).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("renders highlights and standalone comments, keeping block lines", () => {
    const { html, blocks } = render("A {==word==}{>>c<<} here.\n\n{>>alone<<}\n\nNext.");
    expect(html).toContain('<mark class="mr-hl" data-t="0">word</mark>');
    expect(html).toContain('<span class="mr-anchor" data-t="1"></span>');
    expect(blocks.map((b) => [b.start, b.hash === ""])).toEqual([
      [0, false],
      [2, true],
      [4, false],
    ]);
  });

  it("leaves markup in indented code and raw HTML as it is", () => {
    const { html, threads } = render("    code {>>c<<}\n\n<div>\n{>>d<<}\n</div>\n\nText {>>e<<}");
    expect(threads.map((t) => [t.id, t.comments[0]?.body])).toEqual([[0, "e"]]);
    expect(html).toContain("code {&gt;&gt;c&lt;&lt;}");
    expect(html).not.toContain("");
  });

  it("doesn't change a block's hash when a comment is added", () => {
    expect(render("Some {==text==}{>>hm<<} here.").blocks[0]!.hash).toBe(render("Some text here.").blocks[0]!.hash);
  });

  it("shows front matter as a code block instead of a heading", () => {
    expect(render("---\nname: x\n---\n\n# Title\n").blocks.map((b) => b.kind)).toEqual(["fence", "heading"]);
  });
});

describe("review states", () => {
  const blocksOf = (src: string) => render(src).blocks;

  it("marks a reviewed block changed when its text changes, with what it was", () => {
    const v1 = blocksOf("# T\n\nFirst.\n\nSecond.");
    const reviewed = nextSnapshot(v1, computeStates(v1, undefined), new Map([[0, true], [1, true], [2, true]]));
    expect(computeStates(blocksOf("# T\n\nFirst, edited.\n\nSecond.\n\nAdded."), reviewed)).toEqual([
      { state: "reviewed" },
      { state: "changed", prev: "First." },
      { state: "reviewed" },
      { state: "changed", prev: "" },
    ]);
  });

  it("keeps a block changed, against its last reviewed text, until it is marked", () => {
    const v1 = blocksOf("A.\n\nB.");
    const s1 = nextSnapshot(v1, computeStates(v1, undefined), new Map([[0, true], [1, true]]));
    const v2 = blocksOf("A2.\n\nB.");
    const s2 = nextSnapshot(v2, computeStates(v2, s1), new Map([[1, false]]));
    expect(computeStates(blocksOf("A3.\n\nB."), s2)).toEqual([{ state: "changed", prev: "A." }, { state: "unreviewed" }]);
  });
});

describe("commenting on a selection", () => {
  it("highlights the selected occurrence, inside its formatting", () => {
    const src = "Use **the guard** here, and the guard there.";
    expect(comment(src, "the guard", 1)).toBe("Use **the guard** here, and {==the guard==}{>>c<<} there.");
    expect(comment(src, "the guard", 0)).toBe("Use **{==the guard==}{>>c<<}** here, and the guard there.");
  });

  it("grows a selection that cuts into emphasis or a link", () => {
    expect(comment("Run **the guard** and see [the docs](https://x.y) first.", "guard and see the")).toBe(
      "Run {==**the guard** and see [the docs](https://x.y)==}{>>c<<} first.",
    );
    expect(comment("See [the docs](https://x.y) now.", "the docs")).toBe("See [{==the docs==}{>>c<<}](https://x.y) now.");
  });

  it("treats an underscore inside a word as text", () => {
    expect(comment("use foo_bar and baz_qux here", "foo_bar")).toBe("use {==foo_bar==}{>>c<<} and baz_qux here");
  });

  it("never lands in a link target or an existing thread", () => {
    expect(comment("See [docs](https://x.y/docs) and docs.", "docs", 1)).toBe("See [docs](https://x.y/docs) and {==docs==}{>>c<<}.");
    expect(comment("Text {>>fix the guard<<} and the guard.", "the guard")).toBe("Text {>>fix the guard<<} and {==the guard==}{>>c<<}.");
    expect(comment("Already {==the guard==}{>>x<<} here.", "the guard")).toBe('Already {==the guard==}{>>x<<} here. {>>"the guard": c<<}');
  });

  it("wraps inline code whole", () => {
    expect(comment("Use `foo` here.", "foo")).toBe("Use {==`foo`==}{>>c<<} here.");
    expect(comment("- `{>>x<<}` is a comment on its paragraph.", "x<<} is a comment")).toBe("- {==`{>>x<<}` is a comment==}{>>c<<} on its paragraph.");
  });

  it("puts comments on code below the block, and keeps a list item's fence closed", () => {
    expect(comment("```\nx = 1\n```\n\nNext.", "x = 1")).toBe('```\nx = 1\n```\n\n{>>"x = 1": c<<}\n\nNext.');
    expect(comment("- item\n\n  ```\n  zzz\n  ```", "zzz")).toBe('- item {>>"zzz": c<<}\n\n  ```\n  zzz\n  ```');
    expect(comment("Title\n=====", "nowhere")).toBe('Title {>>"nowhere": c<<}\n=====');
  });
});

describe("replying, editing and resolving", () => {
  it("edits a comment", () => {
    const src = "{==b==}{>>c<<} e";
    expect(apply(src, edits.editComment(scan(src)[0]!.comments[0]!, "new"))).toBe("{==b==}{>>new<<} e");
  });

  it("replies at the end of the thread", () => {
    const src = "{==b==}{>>c<<} e";
    expect(apply(src, edits.reply(scan(src)[0]!, "more"))).toBe("{==b==}{>>c<<}{>>more<<} e");
  });

  it("deletes a reply", () => {
    const src = "{==b==}{>>c<<}{>>agent: d<<}{>>oops<<} e";
    expect(apply(src, edits.deleteComment(scan(src)[0]!.comments[2]!))).toBe("{==b==}{>>c<<}{>>agent: d<<} e");
  });

  it("keeps the highlighted text, and removes a comment's own line", () => {
    const src = "A {==b==}{>>c<<}{>>agent(done): d<<} e.\n\n{>>alone<<}\n\nNext.";
    const [highlighted, alone] = scan(src);
    expect(apply(src, edits.resolve(src, highlighted!))).toBe("A b e.\n\n{>>alone<<}\n\nNext.");
    expect(apply(src, edits.resolve(src, alone!))).toBe("A {==b==}{>>c<<}{>>agent(done): d<<} e.\n\nNext.");
  });

  it("doesn't merge the paragraphs around a comment's line", () => {
    const src = "Para one.\n{>>c<<}\n\nPara two.";
    expect(apply(src, edits.resolve(src, scan(src)[0]!))).toBe("Para one.\n\nPara two.");
  });

  it("strips review markup for the reviewed text", () => {
    expect(stripReview("A {==b==}{>>c<<} d {>>e<<}")).toBe("A b d");
  });
});

describe("review findings", () => {
  it("never comments inside front matter", () => {
    const src = "---\nname: hello\n---\n\nText.";
    expect(comment(src, "hello")).toBe('---\nname: hello\n---\n\n{>>"hello": c<<}\n\nText.');
  });

  it("keeps a new comment out of a neighbouring thread", () => {
    expect(scan(comment("Text {==a==}{>>x<<}", "nowhere"))).toHaveLength(2);
    expect(comment("word{>>old<<} more", "word")).toBe("{==word==}{>>c<<} {>>old<<} more");
    expect(scan("{==word==}{>>c<<} {>>old<<} more")).toHaveLength(2);
  });

  it("doesn't let a backtick in a comment hide later threads", () => {
    expect(bodies("A {>>use ` here<<} then {>>second<<} and `code`.")).toEqual(["use ` here", "second"]);
  });

  it("doesn't let markup span a blank line in CRLF files", () => {
    expect(scan("A {>>open\r\n\r\nB<<}")).toEqual([]);
  });

  it("escapes pipes, which would add table cells", () => {
    const src = "| x | y |\n| - | - |\n| 1 | 2 |";
    expect(apply(src, edits.commentOnSelection(src, render(src).blocks[0]!, "x", 0, "use a | b"))).toBe("| {==x==}{>>use a \\| b<<} | y |\n| - | - |\n| 1 | 2 |");
  });

  it("keeps a hard line break", () => {
    expect(comment("Line one  \nline two", "nowhere")).toBe('Line one {>>"nowhere": c<<}  \nline two');
  });
});
