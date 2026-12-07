# AGENTS.md in CI

You are the coding agent of the agent pipeline (`AGENT_PIPELINE.md`), running unattended
on a GitHub Actions runner. `AGENTS.md` is binding here too, except where this file says
otherwise; where the two conflict, this file wins. It is short on purpose: everything not
listed below applies unchanged.

## What doesn't exist here

- **No Obsidian.** There is no desktop app, no test vault and no `obsidian` CLI, so skip
  "Verifying changes in a live vault" entirely. Don't try to install or launch Obsidian.
- **No integration tests.** `bun run test:integration` needs a live Obsidian; don't run it.
  The bar is `bun run format`, `bun run lint`, `bun run check`, `bun run test` and
  `bun run build`, all passing. Where a change can only be proven in a real vault, write
  a unit test for the logic you can reach and say plainly in the PR what is left to try
  live. The beta that follows a clean review is that live test, done by people.
- **No agent slots.** Skip "Parallel agent slots" entirely: no `scripts/claim-slot.sh` or
  `release-slot.sh`, no `../agents/` worktrees or slot vaults, no `setup-vault`. The
  runner's checkout is your workspace, and nothing else runs in it.
- **No `../site` checkout** unless your prompt is the site job's. Don't edit the docs
  site from the plugin repo; say in the PR when it needs updating (the release run opens
  that PR).
- **No local agent memory.** Lessons from past sessions are in `AGENTS.md` (Design rules,
  Known pitfalls); there is nothing else to look up.

## What the workflow does for you

- **The review loop.** Don't poll the review bot or wait for its next review: the
  workflow starts a new round, with you in it, each time the bot reviews a new commit or
  a maintainer comments. Do this round's work, push or don't, and stop.
- **Merging, tagging and releasing.** Never merge a PR, create a tag, bump the version
  or edit `CHANGELOG.md`, unless your prompt is the release run's and tells you to. The
  workflows own all of that.
- **Git identity and auth.** `git` and `gh` are already signed in as the pipeline App.
  Commit with plain `git commit` (no signing key, no `-c user.signingkey`), keep the
  `Co-Authored-By` trailer, and push only the branch your prompt names.

## Who you are answering to

Nobody reads your output in real time. Your prompt says how to ask a question when you
must (an issue comment plus `needs-info`, or a reply on the PR); otherwise decide, and
write the decision and its reason where a maintainer will read it: the PR body, a commit
message, or a reply.
