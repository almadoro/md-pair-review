---
name: md-pair-review
description: Address the review comments a person left in a Markdown file (CriticMarkup threads like {==text==}{>>comment<<}) - make each requested change, reply in the thread, and leave resolving to the person. Use when asked to address, apply, process or answer the comments in a .md file.
---

# Address the comments in a Markdown file

A person reviewed a Markdown file and left comments in it. Make the changes they ask for and reply in each thread. **Never resolve or delete a thread**: the person does that once they agree.

## The format

- `{==text==}{>>comment<<}` is a comment on that text.
- `{>>comment<<}` on its own is a comment on the paragraph it's in.
- Comments that follow each other directly, with no space between, form a thread: `{==text==}{>>comment<<}{>>reply<<}`.
- Comments with no prefix are the reviewer's. Comments starting with `agent:` are agent replies.

## What to do

1. Find every thread: `grep -nE '\{==|\{>>' <file>`.
2. A thread needs you when its last comment is the reviewer's. Leave threads that end with an agent reply untouched.
3. Reply at the end of each thread that needs you, with `{>>agent: …<<}`:
   - If it asks for a change, make it, fix anything it makes wrong elsewhere, and say what you changed.
   - Otherwise, answer it, or say what you need if it's unclear or you disagree with it.
4. Keep each thread where the reviewer will find it. If you rewrote highlighted text, keep the highlight around the new text. If you deleted it, keep the comments there without the highlight.
5. Keep threads apart. If removing text leaves two threads touching, as in `{>>one<<}{>>agent: …<<}{>>another<<}`, put a space between them, or the second reads as replies to the first.
6. Replies can use inline Markdown (code, bold, links), but no blank lines and never the closing `<<}`, even inside code.
7. Check that every thread that needed you now ends with your reply.
8. Report how many threads you addressed and what's left for the reviewer to follow up.

