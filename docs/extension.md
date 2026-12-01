# Markdown Pair Review

Review Markdown with an AI agent: read the file in a preview, comment on what you read, and let the agent address the comments in the file.

Comments are [CriticMarkup](https://github.com/CriticMarkup/CriticMarkup-toolkit) written into the file, so they show in git diffs and need no server.

## A review round

1. Open a `.md` file and run **Markdown Pair Review: Open Review Preview**, or click its button in the editor's title bar. (**…to the Side** opens it next to the editor.)
2. In the preview:
   - **Comment:** select text, then click **Comment**. This writes `{==text==}{>>comment<<}` into the file.
   - **Mark reviewed:** tick the box next to a block. Shift-click a heading's box, or hover the heading, to mark its whole section.
3. Ask your agent to address the comments in the file. It edits the text and replies in each thread with `{>>agent: …<<}`.
4. Back in the preview:
   - Blocks the agent changed get a bar in the margin, like the editor's change bars. Click it to see what changed.
   - A thread whose text the agent removed or rewrote shows what you commented on. Open it to see removed text back in its place, struck through.
   - If removing text made two threads run together, the preview puts a space back between them in the file.
   - **Next ↓** (or `N`) jumps to what's left to review.
   - **Resolve** removes a thread and keeps its text. **Reply** sends it back to the agent. **Delete** takes back your last reply.

What you've marked, and the text each comment was first left on, are stored on your machine only, never in the file. Alt+click a block to open it in the editor.

The agent needs the md-pair-review skill to know the format. Install it with `npx skills add almadoro/md-pair-review`.
