// The review preview: shows what the extension renders and sends back what the reviewer does.

declare function acquireVsCodeApi(): { postMessage(message: unknown): void; setState(state: unknown): void };
declare global {
  interface Window {
    PAIR_REVIEW_URI: string;
  }
}

type State = "reviewed" | "changed" | "unreviewed" | "none";
type BlockView = { id: number; hash: string; line: number; state: State; diff?: Diff };
type Diff = { value: string; added?: boolean; removed?: boolean }[];
type CommentView = { author: "reviewer" | "agent"; body: string; html: string };
/** `was` is the text a thread was left on, once that's gone (no `diff`) or rewritten. */
type ThreadView = { id: number; quote?: string; was?: { text: string; diff?: Diff }; comments: CommentView[]; awaiting: boolean };
type RenderMessage = {
  type: "render";
  version: number;
  html: string;
  blocks: BlockView[];
  sections: Record<string, number[]>;
  threads: ThreadView[];
};
/** What identifies a thread across renders: the text it was left on and its first comment. */
const keyOf = (t: ThreadView) => `${t.was?.text ?? t.quote ?? ""}\u0000${t.comments[0]?.body ?? ""}`;

type ToWebview = RenderMessage | { type: "scrollTo"; line: number } | { type: "stale"; draft: string; body: string };

const vscode = acquireVsCodeApi();
vscode.setState({ uri: window.PAIR_REVIEW_URI });

const byId = (id: string) => document.getElementById(id)!;
const toolbar = byId("toolbar");
const page = byId("page");
const gutter = byId("gutter");
const content = byId("content");
const margin = byId("margin");

let data: RenderMessage | undefined;
let activeThread: number | undefined;
/** Open cards and text boxes are kept by thread key: ids shift when the file gets a thread above them. */
let expanded: string | undefined;
let replying: string | undefined;
let editing: string | undefined;
let resetArmed = false;
let ignoreScrollUntil = 0;
const openDiffs = new Set<number>();
const drafts = new Map<string, string>();

const BUBBLE = "M3 2.75h10c.69 0 1.25.56 1.25 1.25v6c0 .69-.56 1.25-1.25 1.25H8.6L5.5 13.6v-2.35H3c-.69 0-1.25-.56-1.25-1.25V4c0-.69.56-1.25 1.25-1.25z";
const COMMENT_ICON = `<svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="${BUBBLE}" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>`;
const CHECK_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.75 8.25l2.75 2.75 5.75-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const withCode = (s: string) => esc(s).replace(/`([^`]+)`/g, "<code>$1</code>");
const diffHtml = (diff: Diff) => diff.map((p) => (p.added ? `<ins>${esc(p.value)}</ins>` : p.removed ? `<del>${esc(p.value)}</del>` : esc(p.value))).join("");
const blockEl = (id: number) => content.querySelector<HTMLElement>(`[data-b="${id}"]`);
const anchorEl = (id: number) => content.querySelector<HTMLElement>(`[data-t="${id}"]`);
const topOf = (e: Element) => e.getBoundingClientRect().top - page.getBoundingClientRect().top;
const toolbarHeight = () => toolbar.getBoundingClientRect().height;
const nestedList = (e: HTMLElement) => (e.tagName === "LI" ? e.querySelector(":scope > ul, :scope > ol") : null);
/** Highlights with no comment yet have no card. */
const threads = () => data?.threads.filter((t) => t.comments.length) ?? [];

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", html = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = className;
  e.innerHTML = html;
  return e;
}

function button(className: string, html: string, onClick: (e: MouseEvent) => void): HTMLButtonElement {
  const b = el("button", className, html);
  b.addEventListener("click", (e) => {
    e.stopPropagation();
    onClick(e);
  });
  return b;
}

/** Marks blocks by their text, so a mark made while the file changes lands on the same blocks. */
function setReviewed(blocks: number[], reviewed: boolean): void {
  vscode.postMessage({ type: "setReviewed", hashes: blocks.map((id) => data?.blocks[id]?.hash), reviewed });
}

/** A text box that sends on Ctrl/Cmd+Enter and cancels on Escape. Its text survives re-renders. */
function composer(draft: string, placeholder: string, label: string, submit: (body: string) => void, cancel: () => void): HTMLElement {
  const area = el("textarea");
  area.placeholder = placeholder;
  area.value = drafts.get(draft) ?? "";
  const fit = () => {
    area.style.height = "auto";
    area.style.height = `${area.scrollHeight + 2}px`;
  };
  area.addEventListener("input", () => {
    drafts.set(draft, area.value);
    fit();
  });
  const send = () => {
    const body = area.value.trim();
    if (!body) return;
    drafts.delete(draft);
    submit(body);
  };
  area.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) send();
    else if (e.key === "Escape") cancel();
    else return;
    e.preventDefault();
  });
  const actions = el("div", "mr-actions");
  actions.append(
    el("span", "mr-hint", "Ctrl+Enter"),
    button("", "Cancel", () => {
      drafts.delete(draft);
      cancel();
    }),
    button("mr-primary", label, send),
  );
  const box = el("div", "mr-composer");
  box.append(area, actions);
  setTimeout(() => {
    fit();
    area.focus();
  }, 0);
  return box;
}


window.addEventListener("message", (e: MessageEvent<ToWebview>) => {
  const m = e.data;
  if (m.type === "render") render(m);
  else if (m.type === "scrollTo") scrollToLine(m.line);
  else {
    // The edit was refused because the file changed: reopen its text box, with the text.
    drafts.set(m.draft, m.body);
    const [kind, ...rest] = m.draft.split(":");
    const key = rest.join(":");
    if (kind === "reply") [expanded, replying] = [key, key];
    if (kind === "edit") [expanded, editing] = [key, key];
    placeCards();
  }
});

function render(m: RenderMessage): void {
  const y = window.scrollY;
  data = m;
  content.innerHTML = m.html;
  decorate(m);
  renderToolbar(m);
  layout();
  window.scrollTo(0, y);
}

function decorate(m: RenderMessage): void {
  for (const b of m.blocks) {
    const e = blockEl(b.id);
    if (!e) continue;
    e.classList.add("mr-block", `mr-${b.state}`);
    if (b.diff && openDiffs.has(b.id)) e.insertBefore(diffBox(b), nestedList(e));
  }
  for (const [heading, members] of Object.entries(m.sections)) {
    const reviewable = members.filter((id) => m.blocks[id]?.state !== "none");
    const done = reviewable.every((id) => m.blocks[id]?.state === "reviewed");
    blockEl(Number(heading))?.append(
      button("mr-section", done ? "Unmark section" : "Mark section reviewed", () => setReviewed(reviewable, !done)),
    );
  }
}

function diffBox(b: BlockView): HTMLElement {
  const body = el("pre", "mr-diff-body", diffHtml(b.diff!));
  const added = b.diff!.every((p) => p.added);
  const actions = el("div", "mr-actions");
  actions.append(
    el("span", "mr-hint", added ? "New since you reviewed" : "Changed since you reviewed"),
    button("", "Hide", () => {
      openDiffs.delete(b.id);
      render(data!);
    }),
    button("mr-primary", "Mark reviewed", () => {
      openDiffs.delete(b.id);
      setReviewed([b.id], true);
    }),
  );
  const box = el("div", "mr-diff");
  box.append(body, actions);
  box.addEventListener("mousedown", (e) => e.stopPropagation());
  return box;
}

function renderToolbar(m: RenderMessage): void {
  const count = (s: State) => m.blocks.filter((b) => b.state === s).length;
  const reviewable = m.blocks.filter((b) => b.state !== "none").length;
  const share = reviewable ? count("reviewed") / reviewable : 1;
  const changed = count("changed");
  const awaiting = threads().filter((t) => t.awaiting).length;

  const stats = el(
    "div",
    "mr-stats",
    [
      `<span class="mr-stat mr-stat-progress">${Math.round(share * 100)}% reviewed</span>`,
      `<span class="mr-stat ${changed ? "mr-stat-changed" : ""}">${changed} changed</span>`,
      `<span class="mr-stat">${count("unreviewed")} unreviewed</span>`,
      `<span class="mr-stat ${awaiting ? "mr-stat-turn" : ""}">${awaiting} replies for you</span>`,
      `<span class="mr-stat">${threads().length - awaiting} waiting for the agent</span>`,
    ].join(""),
  );

  const next = button("mr-primary", "Next ↓", () => jump(1));
  next.title = "Next block to review or reply to (N; Shift+N goes back)";
  const reset = button("mr-subtle", resetArmed ? "Click again to forget" : "Reset", () => {
    if (resetArmed) {
      resetArmed = false;
      vscode.postMessage({ type: "reset" });
      return;
    }
    resetArmed = true;
    renderToolbar(m);
    setTimeout(() => {
      resetArmed = false;
      if (data) renderToolbar(data);
    }, 3000);
  });
  reset.title = "Forget what you marked in this file";
  const actions = el("div", "mr-toolbar-actions");
  actions.append(next, reset);

  const progress = el("div", "mr-progress", `<div class="mr-progress-fill${share === 1 ? " mr-progress-done" : ""}" style="width:${share * 100}%"></div>`);
  toolbar.replaceChildren(stats, actions, progress);
}


function layout(): void {
  if (!data) return;
  gutter.replaceChildren();
  margin.replaceChildren();

  for (const b of data.blocks) {
    const e = b.state === "none" ? null : blockEl(b.id);
    if (!e) continue;
    const top = topOf(e);
    if (b.diff) {
      // Like the editor's change bars: click to see what changed since you reviewed it.
      const added = b.diff.every((p) => p.added);
      const bar = button(`mr-bar${added ? " mr-bar-added" : ""}${openDiffs.has(b.id) ? " mr-bar-open" : ""}`, "", () => {
        if (!openDiffs.delete(b.id)) openDiffs.add(b.id);
        render(data!);
      });
      const nested = nestedList(e);
      bar.style.top = `${top}px`;
      bar.style.height = `${Math.max((nested ? topOf(nested) : top + e.getBoundingClientRect().height) - top, 8)}px`;
      bar.title = openDiffs.has(b.id) ? "Hide changes" : added ? "Added since you reviewed. Click to see it" : "Changed since you reviewed. Click to see what changed";
      gutter.append(bar);
    }
    const box = button(`mr-dot mr-dot-${b.state}`, b.state === "reviewed" ? CHECK_ICON : "", (ev) => {
      const ids = ((ev.shiftKey && data!.sections[b.id]) || [b.id]).filter((id) => data!.blocks[id]?.state !== "none");
      setReviewed(ids, b.state !== "reviewed");
    });
    box.style.top = `${top + 5}px`;
    box.title = b.state === "reviewed" ? "Reviewed. Click to unmark" : "Mark reviewed (Shift-click a heading for its section)";
    gutter.append(box);
  }

  placeCards();
}

/** Cards sit next to their text and stack downwards. The open one stays by its text and pushes those above it up. */
function placeCards(): void {
  const focused = document.activeElement instanceof HTMLElement && document.activeElement.matches(".mr-card") ? document.activeElement.dataset.t : undefined;
  showGhost();
  margin.replaceChildren();
  const cards = threads()
    .map((t) => {
      const card = threadCard(t);
      margin.append(card);
      return { t, card, top: topOf(anchorEl(t.id) ?? content) - 4, height: card.getBoundingClientRect().height };
    })
    .sort((a, b) => a.top - b.top);
  const ys = cards.map((c) => c.top);
  const below = (i: number) => Math.max(cards[i]!.top, ys[i - 1]! + cards[i - 1]!.height + 8);
  for (let i = 1; i < cards.length; i++) ys[i] = below(i);
  const open = cards.findIndex((c) => keyOf(c.t) === expanded);
  if (open >= 0) {
    ys[open] = cards[open]!.top;
    for (let i = open - 1; i >= 0; i--) ys[i] = Math.min(ys[i]!, ys[i + 1]! - cards[i]!.height - 8);
    for (let i = open + 1; i < cards.length; i++) ys[i] = below(i);
  }
  cards.forEach((c, i) => (c.card.style.top = `${ys[i]}px`));
  const last = cards.length - 1;
  page.style.minHeight = last >= 0 ? `${ys[last]! + cards[last]!.height + 40}px` : "";
  setActive(activeThread);
  if (focused) margin.querySelector<HTMLElement>(`[data-t="${focused}"]`)?.focus({ preventScroll: true });
}

/** While a thread on removed text is open, that text shows again where it was, struck through. */
function showGhost(): void {
  for (const g of content.querySelectorAll(".mr-ghost")) g.remove();
  const t = threads().find((t) => keyOf(t) === expanded);
  const anchor = t && anchorEl(t.id);
  if (!t?.was || t.was.diff || !anchor?.classList.contains("mr-anchor")) return;
  const ghost = el("del", "mr-ghost", withCode(t.was.text));
  ghost.dataset.t = String(t.id);
  anchor.after(ghost);
}

/** The text a thread was left on, for when the page no longer shows it. */
function wasBox(t: ThreadView, open: boolean): HTMLElement {
  const { text, diff } = t.was!;
  const box = el("div", `mr-was${diff ? "" : " mr-was-removed"}`);
  if (!open) {
    box.classList.add("mr-was-line");
    box.textContent = text;
    box.title = diff ? "Changed since you commented" : "Removed since you commented";
    return box;
  }
  box.append(
    el("div", "mr-was-label", diff ? "Changed since you commented" : "Removed since you commented"),
    // The old text alone, with what's gone from it marked: the page shows the new one.
    el("div", "mr-was-text", diff ? diffHtml(diff.filter((p) => !p.added)) : withCode(text)),
  );
  return box;
}

function expand(t: ThreadView | undefined): void {
  const key = t && keyOf(t);
  if (expanded === key) return;
  [expanded, editing, replying] = [key, undefined, undefined];
  placeCards();
  if (t) margin.querySelector<HTMLElement>(`[data-t="${t.id}"]`)?.focus({ preventScroll: true });
}

const author = (c: CommentView) => (c.author === "reviewer" ? "Reviewer" : "Agent");

function threadCard(t: ThreadView): HTMLElement {
  const key = keyOf(t);
  const open = expanded === key;
  const card = el(
    "div",
    `mr-card${open ? " mr-open" : ""}${t.awaiting ? " mr-awaiting" : ""}`,
    `<div class="mr-card-head"><span>${t.comments.length > 1 ? `${t.comments.length} comments` : "Comment"}</span>${t.awaiting ? '<span class="mr-turn" title="Your turn: the agent replied"></span>' : ""}</div>`,
  );
  card.dataset.t = String(t.id);
  card.tabIndex = 0;
  card.addEventListener("click", () => expand(t));
  card.addEventListener("keydown", (e) => {
    if (e.target !== card) return;
    if (e.key === "Enter" || e.key === " ") expand(t);
    else if (e.key === "Escape") expand(undefined);
    else return;
    e.preventDefault();
  });
  card.addEventListener("mouseenter", () => setActive(t.id));
  card.addEventListener("mouseleave", () => setActive(undefined));
  card.addEventListener("mousedown", (e) => e.stopPropagation());

  if (!open) {
    if (t.was) card.append(wasBox(t, false));
    const last = t.comments[t.comments.length - 1]!;
    card.append(el("div", `mr-entry mr-${last.author} mr-clamp`, `<span class="mr-author">${author(last)}:</span> ${last.html}`));
    return card;
  }

  if (t.was) card.append(wasBox(t, true));
  else if (t.quote) card.append(el("div", "mr-quote", withCode(t.quote)));
  t.comments.forEach((c, i) => {
    const entry = el("div", `mr-entry mr-${c.author}`, `<div class="mr-author">${author(c)}</div>`);
    const last = i === t.comments.length - 1;
    if (editing === key && last) {
      const draft = `edit:${key}`;
      if (!drafts.has(draft)) drafts.set(draft, c.body);
      entry.append(
        composer(draft, "Comment", "Save", (body) => {
          editing = undefined;
          vscode.postMessage({ type: "editComment", version: data!.version, draft, thread: t.id, index: i, body });
        }, () => {
          editing = undefined;
          placeCards();
        }),
      );
    } else {
      entry.append(el("div", "mr-body", c.html));
      // Only the last comment can change, and only if it's yours: a reply already answers the ones before it.
      if (c.author === "reviewer" && last) {
        const tools = el("span");
        tools.append(
          button("mr-edit", "Edit", () => {
            editing = key;
            placeCards();
          }),
        );
        // The first comment goes with Resolve.
        if (i > 0) {
          tools.append(button("mr-edit", "Delete", () => vscode.postMessage({ type: "deleteComment", version: data?.version, thread: t.id, index: i })));
        }
        entry.querySelector(".mr-author")!.append(tools);
      }
    }
    card.append(entry);
  });

  if (replying === key) {
    card.append(
      composer(`reply:${key}`, "Reply", "Reply", (body) => {
        replying = undefined;
        vscode.postMessage({ type: "reply", version: data!.version, draft: `reply:${key}`, thread: t.id, body });
      }, () => {
        replying = undefined;
        placeCards();
      }),
    );
  } else if (editing !== key) {
    const resolve = button("mr-primary", "Resolve", () => vscode.postMessage({ type: "resolve", version: data?.version, thread: t.id }));
    resolve.title = "Remove this comment from the file and keep the text";
    const actions = el("div", "mr-actions");
    actions.append(
      button("", "Reply", () => {
        replying = key;
        placeCards();
      }),
      resolve,
    );
    card.append(actions);
  }
  return card;
}

function setActive(id: number | undefined): void {
  activeThread = id;
  for (const e of document.querySelectorAll(".mr-active")) e.classList.remove("mr-active");
  if (id === undefined) return;
  for (const e of document.querySelectorAll(`[data-t="${id}"]`)) {
    e.classList.add("mr-active");
    // A comment without highlighted text is about its whole block: light that up instead.
    if (e.classList.contains("mr-anchor")) e.closest("[data-b]")?.classList.add("mr-active");
  }
}

content.addEventListener("mouseover", (e) => {
  const anchor = (e.target as HTMLElement).closest<HTMLElement>("[data-t]");
  setActive(anchor ? Number(anchor.dataset.t) : undefined);
});
content.addEventListener("click", (e) => {
  const anchor = (e.target as HTMLElement).closest<HTMLElement>("[data-t]");
  if (anchor && window.getSelection()?.isCollapsed) expand(threads().find((t) => t.id === Number(anchor.dataset.t)));
});
document.addEventListener("mousedown", (e) => {
  if (!(e.target instanceof Element && e.target.closest("[data-t]"))) expand(undefined);
});
new ResizeObserver(layout).observe(content);
content.addEventListener("load", layout, true);


let pop: HTMLElement | undefined;

function closePop(): void {
  pop?.remove();
  pop = undefined;
}

/** How many times the selected text appears before it in its block, for the extension to find it in the source. */
function occurrence(block: HTMLElement, range: Range, text: string): number {
  const before = document.createRange();
  before.setStart(block, 0);
  before.setEnd(range.startContainer, range.startOffset);
  const norm = (s: string) => s.replace(/\s+/g, " ");
  const haystack = norm(before.toString());
  const needle = norm(text).trim();
  let n = 0;
  for (let i = haystack.indexOf(needle); i >= 0; i = haystack.indexOf(needle, i + needle.length)) n++;
  return n;
}

content.addEventListener("mouseup", () =>
  setTimeout(() => {
    const selection = window.getSelection();
    if (!data || !selection?.rangeCount || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    const node = range.commonAncestorContainer;
    const block = (node instanceof HTMLElement ? node : node.parentElement)?.closest<HTMLElement>("[data-b]");
    const text = selection.toString();
    if (!block || !text.trim()) return;
    const target = { version: data.version, block: Number(block.dataset.b), text, occurrence: occurrence(block, range, text) };

    const rect = range.getBoundingClientRect();
    const origin = page.getBoundingClientRect();
    closePop();
    pop = el("div", "mr-pop");
    pop.style.top = `${rect.bottom - origin.top + 6}px`;
    pop.style.left = `${Math.max(0, rect.left - origin.left)}px`;
    pop.append(
      button("mr-primary mr-comment-button", `${COMMENT_ICON}<span>Comment</span>`, () => {
        pop!.classList.add("mr-pop-open");
        pop!.replaceChildren(
          composer("selection", `On “${text.trim().slice(0, 60)}”`, "Comment", (body) => {
            closePop();
            vscode.postMessage({ type: "addComment", draft: "selection", ...target, body });
          }, closePop),
        );
      }),
    );
    pop.addEventListener("mousedown", (e) => e.stopPropagation());
    page.append(pop);
  }),
);

document.addEventListener("mousedown", () => {
  if (!pop?.classList.contains("mr-pop-open")) closePop();
});


function jump(direction: 1 | -1): void {
  if (!data) return;
  const targets = [
    ...data.blocks.filter((b) => b.state === "unreviewed" || b.state === "changed").map((b) => blockEl(b.id)),
    ...threads().filter((t) => t.awaiting).map((t) => anchorEl(t.id)),
  ]
    .filter((e): e is HTMLElement => !!e)
    .map((e) => ({ e, top: topOf(e) }))
    .sort((a, b) => a.top - b.top);
  if (!targets.length) return;
  const pageTop = page.getBoundingClientRect().top + window.scrollY;
  const here = window.scrollY + toolbarHeight() + 12 - pageTop;
  const next =
    direction === 1
      ? (targets.find((t) => t.top > here + 4) ?? targets[0]!)
      : ([...targets].reverse().find((t) => t.top < here - 4) ?? targets[targets.length - 1]!);
  window.scrollTo({ top: pageTop + next.top - toolbarHeight() - 12, behavior: "smooth" });
  next.e.classList.add("mr-flash");
  setTimeout(() => next.e.classList.remove("mr-flash"), 900);
}

document.addEventListener("keydown", (e) => {
  if ((e.target as HTMLElement).closest("textarea, input") || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === "n") jump(1);
  else if (e.key === "N") jump(-1);
});

function decodeHash(hash: string): string {
  try {
    return decodeURIComponent(hash);
  } catch {
    return hash;
  }
}

const lineBlocks = () => [...content.querySelectorAll<HTMLElement>("[data-line]")];

function scrollToLine(line: number): void {
  const target = lineBlocks().filter((b) => Number(b.dataset.line) <= line).pop();
  if (!target) return;
  ignoreScrollUntil = Date.now() + 500;
  window.scrollTo(0, target.getBoundingClientRect().top + window.scrollY - toolbarHeight() - 8);
}

let scrollQueued = false;
window.addEventListener("scroll", () => {
  if (scrollQueued || Date.now() < ignoreScrollUntil) return;
  scrollQueued = true;
  requestAnimationFrame(() => {
    scrollQueued = false;
    const first = lineBlocks().find((b) => b.getBoundingClientRect().bottom > toolbarHeight());
    if (first) vscode.postMessage({ type: "scrolled", line: Number(first.dataset.line) });
  });
});

content.addEventListener("click", (e) => {
  const target = e.target as HTMLElement;
  if (e.altKey) {
    e.preventDefault();
    const block = target.closest<HTMLElement>("[data-line]");
    if (block) vscode.postMessage({ type: "reveal", line: Number(block.dataset.line) });
    return;
  }
  const href = target.closest("a")?.getAttribute("href");
  if (!href) return;
  e.preventDefault();
  if (href.startsWith("#")) document.getElementById(decodeHash(href.slice(1)))?.scrollIntoView();
  else vscode.postMessage({ type: "openLink", href });
});

vscode.postMessage({ type: "ready" });

export {};
