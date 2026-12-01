import { diffWordsWithSpace } from "diff";
import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import type { Thread } from "./critic";
import * as edits from "./edits";
import { drift, originOf, runTogether, track, type Origin } from "./origins";
import { commentHtml, render, type Rendered } from "./render";
import { computeStates, nextSnapshot, type BlockState, type ReviewStore } from "./review-state";

export const VIEW_TYPE = "mdPairReview.review";

/** `version` is the document version of the render the reviewer acted on; `draft` names the text box a comment came from. */
type FromWebview =
  | { type: "ready" }
  | { type: "setReviewed"; hashes: string[]; reviewed: boolean }
  | { type: "addComment"; version: number; draft: string; block: number; text: string; occurrence: number; body: string }
  | { type: "reply"; version: number; draft: string; thread: number; body: string }
  | { type: "editComment"; version: number; draft: string; thread: number; index: number; body: string }
  | { type: "deleteComment"; version: number; thread: number; index: number }
  | { type: "resolve"; version: number; thread: number }
  | { type: "reveal"; line: number }
  | { type: "scrolled"; line: number }
  | { type: "openLink"; href: string }
  | { type: "reset" };

function threadView(src: string, t: Thread, origin: Origin, now: Origin) {
  const last = t.comments[t.comments.length - 1];
  const was = drift(origin, now);
  return {
    id: t.id,
    quote: t.highlight ? src.slice(t.highlight.textStart, t.highlight.textEnd) : undefined,
    // What the thread was left on, if that was removed (no diff) or rewritten since.
    was: was && { text: was.text, diff: was.now ? diffWordsWithSpace(was.text, was.now) : undefined },
    comments: t.comments.map((c) => ({ author: c.author, body: c.body, html: commentHtml(c.body) })),
    awaiting: last?.author === "agent",
  };
}

export class ReviewPanel {
  private static readonly panels = new Map<string, ReviewPanel>();

  private rendered?: Rendered;
  private states: BlockState[] = [];
  private origins: Origin[] = [];
  /** First comments of the threads separated so far: each only once, so undoing it sticks. */
  private readonly separated = new Set<string>();
  private separating = false;
  private version = -1;
  private timer?: NodeJS.Timeout;
  private ignoreEditorScrollUntil = 0;
  private readonly disposables: vscode.Disposable[] = [];

  static open(context: vscode.ExtensionContext, store: ReviewStore, uri: vscode.Uri, toSide: boolean): void {
    const existing = ReviewPanel.panels.get(uri.toString());
    if (existing) {
      existing.panel.reveal(toSide ? vscode.ViewColumn.Beside : undefined, toSide);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      VIEW_TYPE,
      `Review ${uri.path.split("/").pop()}`,
      toSide ? { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true } : vscode.ViewColumn.Active,
      ReviewPanel.options(context, uri),
    );
    new ReviewPanel(context, store, panel, uri);
  }

  static revive(context: vscode.ExtensionContext, store: ReviewStore, panel: vscode.WebviewPanel, uri: vscode.Uri): void {
    panel.webview.options = ReviewPanel.options(context, uri);
    new ReviewPanel(context, store, panel, uri);
  }

  static forDocument(uri: vscode.Uri): ReviewPanel | undefined {
    return ReviewPanel.panels.get(uri.toString());
  }

  private static options(context: vscode.ExtensionContext, uri: vscode.Uri): vscode.WebviewPanelOptions & vscode.WebviewOptions {
    const folder = vscode.workspace.getWorkspaceFolder(uri)?.uri;
    return {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [
        vscode.Uri.joinPath(context.extensionUri, "dist"),
        vscode.Uri.joinPath(context.extensionUri, "media"),
        vscode.Uri.joinPath(uri, ".."),
        ...(folder ? [folder] : []),
      ],
    };
  }

  private constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly store: ReviewStore,
    readonly panel: vscode.WebviewPanel,
    readonly uri: vscode.Uri,
  ) {
    ReviewPanel.panels.set(uri.toString(), this);
    panel.webview.html = this.html();
    panel.onDidDispose(() => this.dispose(), null, this.disposables);
    panel.webview.onDidReceiveMessage((m: FromWebview) => this.receive(m), null, this.disposables);
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.joinPath(uri, ".."), "*"));
    watcher.onDidChange((changed) => changed.toString() === this.key() && this.scheduleUpdate(), null, this.disposables);
    this.disposables.push(watcher);
  }

  private dispose(): void {
    ReviewPanel.panels.delete(this.uri.toString());
    clearTimeout(this.timer);
    for (const d of this.disposables) d.dispose();
  }

  private html(): string {
    const webview = this.panel.webview;
    const nonce = randomBytes(16).toString("base64");
    const asset = (...p: string[]) => webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, ...p));
    const base = webview.asWebviewUri(vscode.Uri.joinPath(this.uri, ".."));
    return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} https: data:; media-src ${webview.cspSource} https:; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<base href="${base}/">
<link rel="stylesheet" href="${asset("media", "preview.css")}">
</head>
<body>
<div id="toolbar"></div>
<div id="page"><div id="gutter"></div><div id="content" class="markdown-body"></div><div id="margin"></div></div>
<script nonce="${nonce}">window.PAIR_REVIEW_URI = ${JSON.stringify(this.uri.toString())};</script>
<script nonce="${nonce}" src="${asset("dist", "preview.js")}"></script>
</body>
</html>`;
  }

  private key(): string {
    return this.uri.toString();
  }

  private document(): Thenable<vscode.TextDocument> {
    return vscode.workspace.openTextDocument(this.uri);
  }

  scheduleUpdate(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.update(), 150);
  }

  async update(): Promise<void> {
    const doc = await this.document();
    const src = doc.getText();
    const rendered = render(src);
    const states = computeStates(rendered.blocks, this.store.load(this.key()));
    const known = this.store.loadOrigins(this.key());
    // Until the file is repaired the origins stay as they are, so the thread that comes back finds its own.
    if (this.separating) return;
    const gaps = runTogether(rendered.threads, known).filter((g) => !this.separated.has(g.body));
    if (gaps.length && (await this.separate(doc, gaps))) return;
    const now = rendered.threads.map((t) => originOf(src, rendered.blocks, t));
    const origins = track(now, known);
    if (JSON.stringify(origins) !== JSON.stringify(known)) this.store.saveOrigins(this.key(), origins);
    this.rendered = rendered;
    this.states = states;
    this.origins = origins;
    this.version = doc.version;

    await this.panel.webview.postMessage({
      type: "render",
      version: doc.version,
      html: rendered.html,
      blocks: rendered.blocks.map((b, i) => {
        const s = states[i]!;
        return { id: b.id, hash: b.hash, line: b.start, state: s.state, diff: s.state === "changed" ? diffWordsWithSpace(s.prev ?? "", b.text) : undefined };
      }),
      sections: rendered.sections,
      threads: rendered.threads.map((t, i) => threadView(src, t, origins[i]!, now[i]!)),
    });
  }

  private async receive(m: FromWebview): Promise<void> {
    switch (m.type) {
      case "ready":
        return this.update();
      case "setReviewed": {
        if ((await this.document()).version !== this.version || !this.rendered) await this.update();
        const hashes = new Set(m.hashes);
        const marks = new Map(this.rendered!.blocks.flatMap((b, i) => (hashes.has(b.hash) ? [[i, m.reviewed] as const] : [])));
        this.store.save(this.key(), nextSnapshot(this.rendered!.blocks, this.states, marks));
        return this.update();
      }
      case "reset":
        this.store.delete(this.key());
        return this.update();
      case "addComment":
        return void this.edit(m.version, m, (src, r) => {
          const block = r.blocks[m.block];
          return block && edits.commentOnSelection(src, block, m.text, m.occurrence, m.body);
        });
      case "reply":
        return void this.edit(m.version, m, (_, r) => {
          const thread = r.threads[m.thread];
          return thread && edits.reply(thread, m.body);
        });
      case "editComment":
        return void this.edit(m.version, m, (_, r) => {
          const comments = r.threads[m.thread]?.comments ?? [];
          const comment = comments[m.index];
          return comment?.author === "reviewer" && m.index === comments.length - 1 ? edits.editComment(comment, m.body) : undefined;
        });
      case "deleteComment":
        return void this.edit(m.version, undefined, (_, r) => {
          const comments = r.threads[m.thread]?.comments ?? [];
          const comment = comments[m.index];
          return comment?.author === "reviewer" && m.index > 0 && m.index === comments.length - 1 ? edits.deleteComment(comment) : undefined;
        });
      case "resolve": {
        const origins = this.origins;
        const resolved = await this.edit(m.version, undefined, (src, r) => {
          const thread = r.threads[m.thread];
          return thread && edits.resolve(src, thread);
        });
        // Forget what it was on, or a thread with the same comment would take that for its own.
        if (resolved) this.store.saveOrigins(this.key(), origins.filter((_, i) => i !== m.thread));
        return;
      }
      case "reveal":
        return this.revealInEditor(m.line, true);
      case "scrolled":
        if (vscode.workspace.getConfiguration("mdPairReview").get("scrollSync")) await this.revealInEditor(m.line, false);
        return;
      case "openLink":
        return this.openLink(m.href);
    }
  }

  /**
   * Edits the file, unless it changed since the render the reviewer acted on: block and thread ids, and
   * offsets, would point elsewhere. Then the preview catches up and gets the comment back to send again.
   */
  private async edit(
    version: number,
    draft: { draft: string; body: string } | undefined,
    make: (src: string, rendered: Rendered) => edits.Replacement | undefined,
  ): Promise<boolean> {
    const doc = await this.document();
    if (!this.rendered || version !== this.version || doc.version !== this.version) {
      if (draft) {
        void this.panel.webview.postMessage({ type: "stale", draft: draft.draft, body: draft.body });
        void vscode.window.showWarningMessage("The file changed before your comment was saved. Your text is back in its box: send it again.");
      }
      await this.update();
      return false;
    }
    const r = make(doc.getText(), this.rendered);
    if (!r) return false;
    // Save so an agent reading the file sees the comment, but never save edits the user hasn't saved themselves.
    const unsaved = doc.isDirty;
    const edit = new vscode.WorkspaceEdit();
    edit.replace(doc.uri, new vscode.Range(doc.positionAt(r.start), doc.positionAt(r.end)), r.text);
    if (!(await vscode.workspace.applyEdit(edit))) return false;
    if (!unsaved) await doc.save();
    return true;
  }

  /** Puts back the space between threads that ran together, in the file, so the agent reads them as two as well. */
  private async separate(doc: vscode.TextDocument, gaps: { at: number; body: string }[]): Promise<boolean> {
    const unsaved = doc.isDirty;
    const edit = new vscode.WorkspaceEdit();
    for (const g of gaps) {
      edit.insert(doc.uri, doc.positionAt(g.at), " ");
      this.separated.add(g.body);
    }
    // No other update may run on the text from before this edit: its offsets would be off.
    this.separating = true;
    try {
      if (!(await vscode.workspace.applyEdit(edit))) return false;
      // A save can be refused, if the file changed on disk again: the space then stays in the editor, unsaved.
      if (!unsaved) await Promise.resolve(doc.save()).catch(() => false);
    } finally {
      this.separating = false;
    }
    vscode.window.setStatusBarMessage("Markdown Pair Review: separated threads that had run together", 6000);
    this.scheduleUpdate();
    return true;
  }

  private async revealInEditor(line: number, focus: boolean): Promise<void> {
    const range = new vscode.Range(line, 0, line, 0);
    const visible = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === this.key());
    if (visible && !focus) {
      this.ignoreEditorScrollUntil = Date.now() + 500;
      visible.revealRange(range, vscode.TextEditorRevealType.AtTop);
      return;
    }
    if (!focus) return;
    const editor = await vscode.window.showTextDocument(this.uri, {
      viewColumn: visible?.viewColumn ?? vscode.ViewColumn.One,
      selection: range,
    });
    editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
  }

  editorScrolled(editor: vscode.TextEditor): void {
    if (Date.now() < this.ignoreEditorScrollUntil) return;
    if (!vscode.workspace.getConfiguration("mdPairReview").get("scrollSync")) return;
    const line = editor.visibleRanges[0]?.start.line;
    if (line !== undefined) void this.panel.webview.postMessage({ type: "scrollTo", line });
  }

  private async openLink(href: string): Promise<void> {
    if (/^[a-z][\w+.-]*:/i.test(href) && !href.startsWith("file:")) {
      await vscode.env.openExternal(vscode.Uri.parse(href));
      return;
    }
    const [file] = href.split("#");
    if (!file) return;
    let path = file;
    try {
      path = decodeURIComponent(file);
    } catch {}
    const target = href.startsWith("file:") ? vscode.Uri.parse(file) : vscode.Uri.joinPath(this.uri, "..", path);
    await vscode.commands.executeCommand("vscode.open", target);
  }
}
