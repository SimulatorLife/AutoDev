# Pull request delivery

Read when the user explicitly requests pull-request delivery or `get_delivery`
says `github-pr`. The base branch then moves only through a reviewed pull
request: pushing it, or merging from a shell, is refused. The root owns the
branch, the commits, the pull request and the merge. Workers change files; a
validator reviews.

The shared main checkout is the default. Do not start or switch branches unless
the user explicitly authorizes this exception. If `github-pr` is enforced but
that authorization is absent, report the policy conflict before editing; do not
bypass required review by committing directly to main.

If `get_delivery` reports `unavailable`, stop before changing anything and tell
the user the reason it gives.

## 1. Start the branch

The checkout holds one pull request at a time, because every agent here shares
it. Coordinate with all active owners before switching. Check `git_status`
first: if unrelated work is active, changes are not yours, or the checkout is
on another `autodev/` branch, tell the user instead of switching.

1. `git_fetch` the base branch.
2. `git_start_branch` with branch `autodev/<name>` and start point
   `origin/<base_branch>`.

`<name>` is one lower-case segment, such as `fix-login`. If a switch is refused or
fails, check `git_status` and tell the user; do not commit to the base branch
instead.

## 2. Change, commit, open

1. Implement as usual. Run only quick checks on what changed: the repository's
   checks run in CI on the pull request.
2. Commit, push with `git_push`, and open it with `open_pull_request`. The body
   says what changes, why, and what was checked.

## 3. Review and checks, together

- Delegate the review to a `validator` that did not write the change. Give it the
  pull request number, the head commit and the acceptance criteria.
- Meanwhile call `get_pull_request` with `wait_seconds`. While it reports
  `checks_still_running`, call it again; do not poll it without a wait.

## 4. Fix in one batch

When the decision is `blocked`, take every open thread and failing check together:

1. Have the changes made, commit and push. Never amend or force-push.
2. Answer every open thread with `answer_review_thread`: what changed and where,
   or why nothing did.
3. Ask for a new review of the new head. A verdict counts only for the commit it
   was given on.

After three rounds, stop and tell the user which threads and checks remain.

## 5. Merge

When the decision is `merge`, call `merge_pull_request` with that head. Then
bring the checkout back: `git_switch` to the base branch, `git_fetch` it, then
`git_fast_forward` to `origin/<base_branch>`.

**Gate:** the merge commit is on the base branch, and the checkout is on it
