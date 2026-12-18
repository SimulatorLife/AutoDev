# Releases

AutoDev uses semantic-release to create a GitHub release from Conventional Commit messages on `main`. The first release starts at `v1.0.0`; later versions follow the commits since the preceding `vX.Y.Z` tag.

## Release gate

The release workflow runs after **Gates** (which includes Console browser acceptance when Console or workspace sources change) completes successfully for a push to `main`. It also runs daily and can be dispatched manually on `main` to retry a missed release. All triggers use the same gate: **Gates** must have a successful push run for the source commit on `main` (or its validated parent in the interrupted-release case below). Immediately before publishing, the job fetches `main` again and skips publication if it advanced. The Actions job summary records gate decisions.

The macOS Gates lane installs host test prerequisites independently of earlier validation outcomes: `uv` 0.14.0, matching the Runtime pin, and Chromium. It passes the installed `uv` executable path to both root and host test lanes through `AUTODEV_UV_BIN`, so the Runtime can enforce the same pinned tool version in CI. A prerequisite failure fails the gate; host integration is not run against a partially provisioned runner.

Pull request and manual runs of the upstream validation workflow do not qualify a commit for release. Release jobs are serialized so overlapping triggers for the same commit cannot create competing releases. The release commit uses GitHub's workflow token, so it does not start another workflow run. Continuous pushes can still delay publication until the current head has passed **Gates**.

If publication is interrupted after a version commit is pushed, the release gate recognizes only a bot-authored single-parent commit that changes the root manifest version and nothing else. It requires a successful **Gates** push check for that commit's parent. If the latest stable tag exists without a published GitHub release, the gate validates the tagged manifest and the same source check before recovering the missing release. Recovery never creates or moves tags and never increments the version. It reuses the release commit's notes when present; an initial release without a version commit uses GitHub-generated notes. A failed recovery blocks subsequent publication until resolved.

## Version rules

| Conventional Commit                                                                   | Version change |
| ------------------------------------------------------------------------------------- | -------------- |
| `feat:`                                                                               | Minor          |
| `fix:`, `perf:`, `refactor:`, `style:`, `test:`, `build:`, `ci:`, `chore:`, `revert:` | Patch          |
| Any type marked with `!` or a `BREAKING CHANGE:` footer                               | Major          |
| `docs:`                                                                               | No release     |

A range containing only `docs:` commits creates no release. A docs commit is hidden from release notes; when the range also contains a releasable commit, the notes use **Breaking**, **Features**, **Fixes**, **Performance**, and **Other** sections. Commit messages that mention an issue or pull request as `#123` link to it in the notes.

To force a major release, mark the commit header as breaking, such as `feat!: replace the configuration format`, or add a `BREAKING CHANGE:` footer. Breaking changes under any commit type still produce a major release.

## Version source and release commit

The root `package.json` owns the version. The Console reads that file and links the displayed `vX.Y.Z` to the matching GitHub release. Private workspace packages have no version fields.

semantic-release writes the next version into the root `package.json`, commits that file as `chore(release): vX.Y.Z` with the generated notes in the commit body, creates the matching `vX.Y.Z` tag, and publishes a GitHub release. The official `@semantic-release/exec` plugin runs `pnpm pkg set version=${nextRelease.version}` during preparation, before `@semantic-release/git` commits the manifest. No npm executable or registry publication is required. The release commit includes only root `package.json`.

Release notes are generated from commit messages. They include linked commits and referenced issues or pull requests, not full pull request descriptions.
