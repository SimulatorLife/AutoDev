# Private target validation

The current SimulatorLife deployment centralizes private target validation using `target-validation.yml` on the automation repository's runners and checks out the exact target commit with `GH_USER_TOKEN`. This is one consumer policy, not a platform requirement.

Under the [canonical GitHub target](autodev-console-target-state.md#github), consumers may select approved target CI, central automation CI, self-hosted runners or local validation. The choice is explicit, repository-scoped and independent of GitHub ownership; protect private source, artifacts, logs and credentials and preserve exact-commit evidence and merge gates. Public runners are never required. The generalized hosting and credential resolution remain pending.

Validation behavior is defined in the centrally owned
`.github/ci/validation-profiles.json` file. Profiles select the target's
package manager, dependency installation command, required validation commands,
and optional slower commands such as browser suites. The workflow itself is
repository-agnostic and supports every repository in `weights.json`; a target
without a required validation profile fails safely instead of being merged.

The workflow publishes the single authoritative `autodev/validation` status
back to the target commit and updates the target PR with the AutoDev run URL.
The target auto-merge workflow trusts that status for every configured private
repository and does not use historical local Actions checks as a substitute.

The target checkout never writes credentials into the target repository. The
PAT is supplied only to checkout and GitHub API steps and is masked by GitHub
Actions.
