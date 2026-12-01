import { describe, expect, it } from "vitest";
import { scan, stripReview } from "../src/critic";
import * as edits from "../src/edits";
import { drift, originOf, runTogether, track } from "../src/origins";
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

  it("keeps the space a list marker needs, and the one between two words", () => {
    const resolved = (src: string) => apply(src, edits.resolve(src, scan(src)[0]!));
    expect(resolved("- one\n- {>>c<<}{>>agent: d<<}Two\n- three")).toBe("- one\n- Two\n- three");
    expect(resolved("- one\n- {>>c<<} Two")).toBe("- one\n- Two");
    expect(resolved("1. {>>c<<}Two")).toBe("1. Two");
    expect(resolved("  > {>>c<<}Two")).toBe("  > Two");
    expect(resolved("- one {>>c<<}\n- two")).toBe("- one\n- two");
    expect(resolved("Keep {>>c<<}this and that.")).toBe("Keep this and that.");
    expect(resolved("Keep this {>>c<<}, and that.")).toBe("Keep this, and that.");
    expect(resolved("- - {>>c<<}. note")).toBe("- - . note");
    expect(resolved("para\n{>>c<<} Two")).toBe("para\nTwo");
    expect(resolved("- {>>c<<}\n- two")).toBe("-\n- two");
  });

  it("leaves no space before what closes a phrase", () => {
    const resolved = (src: string) => apply(src, edits.resolve(src, scan(src)[0]!));
    expect(resolved("**bold {>>c<<}** rest")).toBe("**bold** rest");
    expect(resolved("Keep {>>c<<}*this* too")).toBe("Keep *this* too");
    expect(resolved('He said "go {>>c<<}" ok')).toBe('He said "go" ok');
    expect(resolved("a {>>c<<}— b")).toBe("a— b");
    expect(resolved("line one {>>c<<}\\\nline two")).toBe("line one\\\nline two");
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

describe("what a thread was left on", () => {
  const origins = (src: string) => {
    const { blocks, threads } = render(src);
    return threads.map((t) => originOf(src, blocks, t));
  };
  /** What the threads of `after` show, having first been seen in `before`. */
  const was = (before: string, after: string) => {
    const now = origins(after);
    return track(now, origins(before)).map((o, i) => drift(o, now[i]!));
  };

  it("is the highlighted text, or the block of a comment without one", () => {
    expect(origins("# T\n\nSay {==five minutes==}{>>a<<} here.\n\n- one {>>b<<}\n  - nested")).toEqual([
      { body: "a", text: "five minutes", highlighted: true },
      { body: "b", text: "- one", highlighted: false },
    ]);
  });

  it("is kept when the text is removed or rewritten", () => {
    expect(was("Say {==five minutes==}{>>drop<<} here.", "Say {>>drop<<}{>>agent: done<<} here.")).toEqual([{ text: "five minutes", now: "" }]);
    expect(was("Say {==five minutes==}{>>shorter<<} here.", "Say {==5 min==}{>>shorter<<}{>>agent: done<<} here.")).toEqual([
      { text: "five minutes", now: "5 min" },
    ]);
    expect(was("Intro.\n\nOld text. {>>drop<<}", "Intro.\n\n{>>drop<<}{>>agent: done<<}")).toEqual([{ text: "Old text.", now: "" }]);
    expect(was("Say {==five minutes==}{>>ok?<<} here.", "Say {==five minutes==}{>>ok?<<}{>>agent: yes<<} here.")).toEqual([undefined]);
  });

  it("finds threads that ran together when the text between them went", () => {
    const before = "Keep {==this==}{>>why?<<} and then {==that==}{>>drop<<} too.";
    const after = "Keep {==this==}{>>why?<<}{>>agent: because<<}{>>drop<<}{>>agent: done<<} too.";
    const gaps = runTogether(scan(after), origins(before));
    expect(gaps).toEqual([{ at: after.indexOf("{>>drop"), body: "drop" }]);
    const fixed = after.slice(0, gaps[0]!.at) + " " + after.slice(gaps[0]!.at);
    expect(runTogether(scan(fixed), origins(before))).toEqual([]);
    expect(was(before, fixed)).toEqual([undefined, { text: "that", now: "" }]);
    // A reply is no lost thread, even one that repeats another thread's comment.
    expect(runTogether(scan("{==a==}{>>why?<<}{>>agent: x<<}{>>drop<<} {==that==}{>>drop<<}"), origins(before))).toEqual([]);
    // Nor is one that repeats the comment of a thread that's gone from somewhere else.
    const apart = "{==a==}{>>why?<<} b {==c==}{>>keep<<} d {==e==}{>>drop<<}";
    expect(runTogether(scan("{==a==}{>>why?<<}{>>agent: x<<}{>>drop<<} b {==c==}{>>keep<<} d"), origins(apart))).toEqual([]);
  });

  it("tells threads with the same comment apart", () => {
    const before = "A {==one==}{>>drop<<} b {==two==}{>>drop<<} c {==three==}{>>drop<<}";
    expect(was(before, "A {>>drop<<} b {==two==}{>>drop<<} c {>>drop<<}")).toEqual([{ text: "one", now: "" }, undefined, { text: "three", now: "" }]);
  });
});
