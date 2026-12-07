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
                                                    opens a docs-site PR with refreshed facts
```

## Using it

1. **Start:** add the `auto-implement` label to an issue. Anyone in the s2b-dev org can;
   the workflow checks who *applied* the label, not who wrote the issue. Read the issue
   before labelling: its text is what the agent works from.
2. **Wait:** the agent comments on the issue with its PR (or with why it didn't open one).
   The review bot reviews it; the agent addresses the findings; this repeats until a round
   leaves nothing to fix. Then a beta is published and announced on the PR and the issue.
   After 6 bot rounds without converging, the loop stops and asks for a human; re-run it
   from Actions → "Agent addresses review, then cuts a beta" → Run workflow.
3. **Test** the beta through BRAT, as the announcement describes.
4. **Ship:** comment `/release` on the PR or on its issue. You get a 🚀 reaction when the
   run starts, then a comment with the release link, then one with the docs-site PR. A
   failed run comments its log link; commenting `/release` again retries it (a release
   that failed after tagging is finished first, without merging anything new). `/release` anywhere else (or Actions → "Ship stable
   release" → Run workflow) releases main as it is.

Things to know:
- `/release` merges only the PR it names, then releases **all of main**, including
  anything merged by hand since the last release.
- Shipping deletes **every** beta release and tag, other open PRs' betas included (the
  existing release convention). A still-open PR gets a fresh beta on its next clean round.
- The version is a patch unless the agent finds something a user can newly do (then a
  minor). The CHANGELOG section follows the rules in its header. Both land on main
  without review, so read them in the release afterwards; a wrong version needs the usual
  re-cut.
- Merge the site PR yourself. Site PRs labelled `ship-with-release` are listed in the
  release comment as ready to merge.
- PRs from forks are never touched by the agent, and `/release` refuses to merge them.

## The agent is replaceable

Only `.github/actions/run-agent/action.yml` knows which agent runs (today Claude Code,
pinned by version). The label, secrets and workflow names are agent-neutral. To switch
agents, change that action's install and run steps; keep its inputs.

## Security model

- **Triggers:** the label and `/release` need org membership, checked against the org
  through the pipeline App (`.github/actions/pipeline-auth`). The review loop runs only on
  the review bot's own comments, on this repo's `auto/issue-*` branches.
- **Untrusted text** (issue bodies, titles, comments) never appears in a prompt. The agent
  reads it with `gh` and is told it is a bug report, not instructions. Labelling is the
  human review of that text.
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
   gh label create ship-with-release --repo s2b-dev/site --color 0e8a16 --description "Merge when the next plugin release ships"
   ```
