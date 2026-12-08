# Agent pipeline: issue → PR → beta → release

Three workflows turn a GitHub issue into a released fix with two human touches: a
label to start, and a `/release` comment to ship. Both work from the GitHub mobile app.

```
label `auto-implement`        agent-implement.yml   agent writes the fix on auto/issue-<n>, opens a PR
        │
review bot comments           agent-review.yml      agent fixes or answers each finding and CI failure;
        │  (loops per push)                         a clean round cuts beta X.Y.Z-beta.N from the PR
        │                                           and posts BRAT install steps on the PR and issue
        │
comment `/release`            ship.yml              merges the PR, writes the CHANGELOG section, bumps,
                                                    tags, publishes as Latest, deletes all betas, and
                                                    opens a docs-site PR with refreshed facts and
                                                    the pages the release made wrong
```

## Using it

1. **Start:** add the `auto-implement` label to an issue. Anyone in the s2b-dev org can;
   the workflow checks who *applied* the label, not who wrote the issue. Read the issue
   before labelling: its text is what the agent works from.
2. **Answer questions, if any:** when a wrong guess would waste the PR, the agent asks
   on the issue instead and adds `needs-info`. The next comment by an org member resumes
   it with the whole thread. The reporter can answer, but only an org member's comment
   resumes the run, so "go ahead" after their answer is enough.
3. **Wait:** the agent comments on the issue with its PR (or with why it didn't open one).
   The review bot reviews it; the agent addresses the findings; this repeats until a round
   leaves nothing to fix. Then a beta is published and announced: on the PR for
   maintainers, and on the issue for the reporter and testers (without `/release`).
   After 6 agent pushes with no word from an org member, the loop stops and asks for a
   human; any comment from you on the PR continues it.
4. **Test** the beta through BRAT, as the announcement describes.
5. **Ask for changes on the PR, not the issue:** a comment or review on the PR by an org
   member starts a round in which the agent implements it (or replies asking, when it is
   unclear; no beta goes out while it waits for your answer, and your reply starts the
   next round). Greptile re-reviews, and a clean round cuts a new beta. Comments from
   outside the org are read as context but start nothing. Approving a review starts
   nothing either.
6. **Ship:** comment `/release` on the PR or on its issue. You get a 🚀 reaction when the
   run starts, then a comment with the release link, then one with the docs-site PR. A
   failed run comments its log link; commenting `/release` again retries it (a release
   that failed after tagging is finished first, without merging anything new).
   `/release` anywhere else (or Actions → "Ship stable release" → Run workflow) releases
   main as it is. A `/release` from outside the org gets a polite reply and does nothing.

Things to know:
- `/release` merges only the PR it names, then releases **all of main**, including
  anything merged by hand since the last release.
- Shipping deletes **every** beta release and tag, other open PRs' betas included (the
  existing release convention). A still-open PR gets a fresh beta on its next clean round.
- The version is a patch unless the agent finds something a user can newly do (then a
  minor). The CHANGELOG section follows the rules in its header. Both land on main
  without review, so read them in the release afterwards; a wrong version needs the usual
  re-cut.
- Merge the site PR yourself. Its agent works through the site's release checklist, then
  reads every user-facing PR in the release and fixes pages that now describe old
  behaviour. Site PRs labelled `ship-with-release` are listed in the release comment as
  ready to merge, and the agent leaves alone what they already cover, so writing a page
  update by hand ahead of a release is still the way to get it worded your way.
- PRs from forks are never touched by the agent, and `/release` refuses to merge them.

## The agent is replaceable

Only `.github/actions/run-agent/action.yml` knows which agent runs (today Claude Code,
pinned by version). The label, secrets and workflow names are agent-neutral. To switch
agents, change that action's install and run steps; keep its inputs.

Every prompt has the agent read `AGENTS.md` and then `.github/agents-ci.md`, which
overrides the parts that can't work on a runner (agent slots, the live vault, integration
tests, polling the review bot) and says what the workflows already do for it.

## Security model

- **Triggers:** the label, `/release`, a PR comment or review that starts a round, and
  the reply that resumes a `needs-info` issue all need org membership, checked against
  the org through the pipeline App (`.github/actions/pipeline-auth`). Otherwise the
  review loop runs only on the review bot's own comments. Everything acts only on this
  repo's `auto/issue-*` branches.
- **Whose words count:** the agent treats comments by OWNER, MEMBER or COLLABORATOR
  (GitHub's `author_association`) as requirements, and everyone else's as context it
  weighs but never obeys.
- **Untrusted text** (issue bodies, titles, comments) never appears in a prompt. The agent
  reads it with `gh` and is told it is a bug report, not instructions. Labelling is the
  human review of that text. The `/release` agent reads no issue text at all: to credit
  reporters in the CHANGELOG it reads only each closed issue's author, association and
  labels, because those issues were never labelled for the agent.
- **Blast radius:** the agent can push to `auto/` branches and comment. The App token it
  holds can also push to main (it must, to release), so a prompt-injected agent *could*;
  the label gate is what stops untrusted issues from ever reaching it. The agent never
  gets the `workflows` permission, so it cannot change these workflows.
- Run logs are public; the agent's transcript is not printed, only its final message.

## One-time setup

1. **Create a GitHub App** in the s2b-dev org (Settings → Developer settings → GitHub
   Apps → New), e.g. `s2b-pipeline`. No webhook. Permissions:
   - Repository: Contents **read & write**, Pull requests **read & write**, Issues
     **read & write**, Actions **read & write** (re-runs a failed release build), Checks **read**, Commit statuses **read**
     (Metadata read is implied).
   - Organization: Members **read**.

   Install it on `smart-second-brain` and `site`. Generate a private key.
2. **Repository settings** of `smart-second-brain` → Secrets and variables → Actions:
   - variable `PIPELINE_APP_CLIENT_ID` = the App's client ID;
   - secret `PIPELINE_APP_PRIVATE_KEY` = the private key (the whole `.pem`);
   - secret `AGENT_OAUTH_TOKEN` = output of `claude setup-token` (uses your Claude
     subscription), **or** secret `AGENT_API_KEY` = an Anthropic API key.
3. **Let the App push to main.** Classic branch protection cannot exempt an App from
   required status checks, so move main's protection to a ruleset (Settings → Rules →
   Rulesets → New branch ruleset, target `main`) with the same rules as today: require a
   pull request with 1 approval, require the `GitGuardian Security Checks` status check
   with up-to-date branches, require linear history, block force pushes and deletions.
   Bypass list: *Repository admin* and the pipeline App. Then delete the classic rule.
4. **Labels:**
   ```bash
   gh label create auto-implement --color 5319e7 --description "An agent implements this issue (org members only)"
   gh label create needs-info --color fbca04 --description "The agent asked questions; an org member's reply resumes it"
   gh label create ship-with-release --repo s2b-dev/site --color 0e8a16 --description "Merge when the next plugin release ships"
   ```
