# Markdown Pair Review

Review Markdown with an AI agent: read the file in a preview, comment on what you read, and let the agent address the comments in the file.

## Why

Markdown files now carry instructions that matter as much as code, often more: skills, `AGENTS.md`, plans and specs that agents read and follow. They're worth a human review.

But they're dense, and longer to read than most code files. There was no easy way to review one, remember which parts you'd already reviewed, and give an agent feedback on it, without moving the text to another service or platform.

Markdown Pair Review keeps all of it in the file and your editor: comments live in the Markdown, and what you've reviewed stays on your machine.

## What's here

- **VS Code extension:** a review preview to comment in, mark what you've reviewed, and see what changed since. How to use it: [docs/extension.md](docs/extension.md).
- **Agent skill** (`skills/md-pair-review`): tells any coding agent how to address the comments.

## Install

```sh
pnpm install
pnpm package
code --install-extension md-pair-review-0.1.0.vsix
```

Install the skill with [skills](https://github.com/vercel-labs/skills):

```sh
npx skills add almadoro/md-pair-review
```

## Develop

`pnpm test`, `pnpm typecheck`, and F5 in VS Code to try the extension in a new window.
