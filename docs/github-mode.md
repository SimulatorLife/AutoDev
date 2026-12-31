# GitHub PR delivery mode for local AutoDev

## Portability boundary

This focused delivery plan is subordinate to the [canonical GitHub target](autodev-console-target-state.md#github). Delivery policy, target branch, PR conventions, validation/merge gates and credentials must resolve from the consumer/workspace configuration, not from SimulatorLife ownership or the distribution repository. Reuse the same typed workflow and permission contracts across personal and organization-owned repositories. The original single-token design below is a current design choice, not a requirement to share one credential across independently authorized targets. Local delivery remains available without GitHub automation.

## Context

`docs/TODO.md:88` asks for a GitHub-based flow. Today every agent edits one shared checkout, children never commit, and the root commits straight to `main` (lifecycle §8). The new flow:

1. The orchestrator and explorer read locally.
2. A worker pushes to a PR.
3. Validators review it with comments and a verdict.
4. The worker addresses and replies to every comment, and the loop repeats until a validator approves.
5. The orchestrator merges.
6. The orchestrator pulls.

Local mode stays.

Decisions:

- **Mode switch:** a per-workspace `delivery: "local" | "github-pr"` field.
- **GitHub access:** the official GitHub MCP server.
- **Identity:** one token. Validators post **COMMENT** reviews carrying a machine-readable verdict, because GitHub forbids self-approval.
- **GitHub Issues:** deferred to a follow-up TODO.

**Validation is CI-first.** The repository's PR workflows run the tests and validations, so workers and validators don't run slow suites locally:

- The worker pushes, opens the PR and returns at once. It doesn't wait on CI, and its slot frees up immediately.
- The validator reviews the diff while CI runs.
- The orchestrator waits for CI with a single bounded call, and routes any failures back to a worker.
- Local checks are limited to fast, targeted ones, such as a repro for a bug fix.
- The merge gate requires CI success. A workspace with no PR checks is **blocked**: configure CI for it or use local delivery.

Constraint: the CI agent workflows (`agent-invoke.yml` `@agent` comments, `target-automerge.yml` with the `agent` label and provider branch prefixes, `target-pr-janitor.yml`) must not pick these PRs up. Local PRs therefore use `autodev/<slug>` branches, no `agent` label, and no `@agent` mentions.

## Steps

### 0. Pin the GitHub MCP server

- Install `github-mcp-server` (done: the installer installs GitHub's pinned, digest-verified 2.4.1 release archive into AutoDev's home, and the launcher runs it; see the `github-mcp-server` paragraph in `docs/local-setup.md`).
- Run `tools/list` with `--toolsets pull_requests`.
- Commit the tool, method and event enums as `tests/fixtures/github-mcp-server/v2.2.0-tools.json`.
- The README lists consolidated tools: `pull_request_read`, `pull_request_review_write` (create/submit_pending/delete_pending/resolve_thread), `add_comment_to_pending_review`, `add_reply_to_pull_request_comment`, `create_pull_request`, `update_pull_request`, `merge_pull_request` (`expectedHeadSha`). The exact method strings still need to be confirmed against `tools/list`.

### 1. Delivery field in the workspace catalog (done)

- `delivery` is `local` or `github-pr` on a workspace catalogue entry. An entry without it delivers locally, like `kind`, so installed catalogues need no change. Only a GitHub workspace may use `github-pr`.
- `core/src/workspaces/types.ts` owns the values; `data/src/config/workspace-catalog.ts` validates and writes them.
- `readWorkspaceDelivery(directory, environment)` in `data/src/workspaces/workspace-identity.ts` answers for a checkout, and a linked worktree answers for its workspace. An invalid catalogue is an error, not `local`.

### 2. Control API and Console selector (done)

- `update-workspace-catalog-entry` and `upsert-workspace-catalog-entry` accept `delivery`.
- Each GitHub workspace's configuration form in the Console has a **Finished work** field: "Commit to the base branch" or "Open a pull request".

### 3. Pure policy in core (done): `core/src/github/pull-request-delivery.ts`

- **Verdict marker:** `<!-- autodev-review v=1 verdict=approve|request-changes head=<sha> round=<n> -->`, with format and parse functions.
- **Addressed-reply marker:** `<!-- autodev-addressed v=1 commit=<sha> -->`, with format and parse functions.
- **Branches:** `isDeliveryBranch`: one lower-case segment under `autodev/`.
- **`evaluateMergeGate(state, policy)`** returns merge, wait or blocked, with reasons and `expectedHeadSha`. All of these must hold:
    - the PR is open, not a draft, and its head branch is not in a fork;
    - base is the workspace base branch and head is `autodev/*`;
    - the PR is mergeable;
    - `reviewDecision` is not `CHANGES_REQUESTED` (human veto);
    - the latest marker verdict for the **current head SHA** is approve, and AutoDev's own account wrote it (anyone can comment on a public repository);
    - every thread is resolved, or its last comment is AutoDev's own and carries the addressed marker;
    - the check rollup is `SUCCESS`. Pending or expected means wait. Failure or error means blocked, and the reasons list the failing check names. No checks at all means blocked with "no CI checks reported" once a grace period after the head push has passed; before that it means wait.
- **`nextReviewRoundDecision(round, max = 3)`** returns continue or escalate.
- Tests: `core/tests/pull-request-delivery.test.ts` (stale-head approve, a later request-changes overriding an approve, unreplied threads, check states, draft, wrong base, round escalation, marker round-trip).

### 4. The `delivery` MCP server (done)

AutoDev's own `delivery` server opens, reviews, answers and merges pull requests. The rules live in its code, so they hold for every provider the same way, including those whose tool calls no hook sees. GitHub's own MCP server stays with the `github-worker` role.

- `runtime/src/mcp/delivery-server.ts` serves one workspace, and only when the host's catalogue registers that exact checkout with `"delivery": "github-pr"`. The repository, base branch and token come from the host's configuration, never from the caller or a file in the checkout.
- `runtime/src/delivery/pull-request-changes.ts` checks each change against the pull request's current state first.

    | Tool                   | Granted to              | Refused when                                                                 |
    | ---------------------- | ----------------------- | ---------------------------------------------------------------------------- |
    | `get_delivery`         | orchestrator            | never; it reports what stops pull requests from being used                   |
    | `get_pull_request`     | orchestrator, validator | never by state; `wait_seconds` waits up to 45 seconds a call                 |
    | `open_pull_request`    | orchestrator            | the branch is not `autodev/<name>`; a branch that already has one returns it |
    | `review_pull_request`  | validator               | the commit reviewed is no longer the head                                    |
    | `answer_review_thread` | orchestrator            | the thread is not one of this pull request's                                 |
    | `merge_pull_request`   | orchestrator            | the merge gate does not say `merge` for exactly this commit                  |

- Tests: `runtime/tests/delivery-server.test.ts` takes a change through review to a merge against a fixture GitHub.

### 5. PR state reader (done)

- **State reader and wait (done):** `runtime/src/delivery/pull-request-state.ts` makes one bounded, read-only GraphQL call. `runtime/src/delivery/pull-request-gate.ts` turns it into the merge decision, and can wait for the checks of the current head with internal backoff (15 s, doubling to 60 s).
- **Operation (done):** `get-pull-request-gate` with `workspaceId`, `number` and `waitSeconds` (up to 1,800), over the CLI, MCP and HTTP. It reads only enabled GitHub workspaces from the catalogue, with the configured GitHub token. The orchestrator waits in this one call instead of polling across turns:

    ```bash
    pnpm autodev operations get-pull-request-gate --workspace-id owner/repo --number 7 --wait-seconds 1800 --json
    ```

- `runtime/src/platform/install-materializer.ts`: add every new `runtime/src` file to `RUNTIME_MODULES` **and `git add` it**. The installer refuses a manifest that misses an imported module, and it refuses before it provisions a secret or installs a dependency, so a missing entry costs a refusal rather than a half-changed machine.
- Tests: `runtime/tests/pull-request-gate.test.ts` (stubbed fetch).

### 6. Hook enforcement

- **Push (done).** The `git_push` command tool is the one way to push, so its broker holds the rule: in a `github-pr` workspace it accepts only an `autodev/<name>` branch. Changing the workspace's delivery ends grants made under the earlier setting.
- **Shell (done).** `runtime/src/agents/git-publication-policy.ts` refuses `git push` and `gh pr merge` from any role's shell in a `github-pr` workspace, chained and nested commands included, through `runtime/src/hooks/role-sandbox.ts`. A publishing command whose workspace setting cannot be read is refused. Local commits on the base branch are not refused, because they cannot be published.

### 7. The root learns which mode applies (done)

The orchestration skill's development lifecycle asks `get_delivery` before a change starts. Nothing is injected into prompts.

### 8. Workflow guidance (done)

`.rulesync/skills/orchestration/references/pull-request-delivery.md` holds the workflow, and the `validator` role says how to review a pull request. The root owns the branch, commits, pull request and merge, as it owns commits in local delivery; workers only change files.

The work happens in the registered checkout itself, on its `autodev/` branch, one pull request at a time. That keeps the command tools, LSP and code search working on the files being changed, which a separate worktree would not. The cost is that a workspace cannot have two pull requests in progress.

The root moves the checkout with four command tools, so a root without a shell can do all of it: `git_fetch` reads one branch from GitHub into `origin/<branch>`, `git_start_branch` creates a branch and switches to it, `git_switch` returns to an existing one, and `git_fast_forward` brings the base branch up to date. Only the orchestrator holds them, because every agent shares the checkout. Git refuses a switch that would overwrite uncommitted changes.

### 9. Setup documentation (done)

"Pull request delivery" in `docs/local-setup.md`. There is no install check: `get_delivery` reports a missing token to the root before any work starts, which is where the user sees it.

## Limits

- GitHub takes only the head commit as a condition of a merge. The base branch, the review and the checks are read immediately before it, so a pull request retargeted or vetoed in that moment is still merged. Branch protection on GitHub closes that gap.
- A merged branch is deleted only while it still points at the merged commit (`updateRefs` with `beforeOid`); otherwise it stays, and the tool says so.
- The command sandbox cannot write credential-like files or agent state (`.env*`, `.npmrc`, `.codex/`, `.autodev/`). A switch between commits that differ in such a tracked file fails and can leave other files changed; the workflow checks `git_status` and stops there.
- One GitHub account does all the work, so a repository whose branch protection requires an approving review cannot be merged this way. `get_pull_request` says so.
- A repository without checks on pull requests is blocked: configure CI for it, or use local delivery.

## Verification

1. The full test gate.
2. After an install: `get_delivery` through the gateway for a root and for a hosted provider, then one real change in a test repository, from branch to merge.
