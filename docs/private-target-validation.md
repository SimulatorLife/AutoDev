# Target repository validation

AutoDev centralizes optional target repository validation using `.github/workflows/target-validation.yml` on consumer-selected runners (`AUTODEV_RUNNER_LABEL`, default `ubuntu-latest`) and checks out exact target commits using `GH_USER_TOKEN` when validating private or cross-owner repositories.

Validation behavior is defined in `.github/ci/validation-profiles.json` (or `$AUTODEV_HOME/config/validation-profiles.json` locally) using reusable `profiles` (`pnpm-monorepo`, `pnpm-node`, `npm-node`, `python-uv`, `rust-cargo`, `go`, `none`) referenced by `validationProfile` on each workspace entry, plus optional per-repository `repositories` overrides. A target without an approved validation profile or non-`none` command list fails closed instead of being merged.

The workflow publishes a single authoritative `autodev/validation` commit status back to the target commit and updates the target PR with the validation run URL. Target auto-merge checks that exact-commit status without leaking credentials into `.git/config` or remote URLs.
