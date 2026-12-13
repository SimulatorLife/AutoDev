# Releases

AutoDev uses semantic-release to create a GitHub release from Conventional Commit messages on `main`. The first release starts at `v1.0.0`; later versions follow the commits since the preceding `vX.Y.Z` tag.

## Release gate

The release workflow runs after either **Gates** or **Console acceptance** completes on `main`. It proceeds only for a successful push run and only when both workflows have successful push runs for the same commit SHA. Before releasing, it confirms that SHA is still the current `main` commit. If a newer commit has arrived, that commit can release after its own checks pass.

Pull request and manual workflow runs do not create releases. Release jobs are serialized so two completed workflows for the same commit cannot create competing releases. The release commit uses GitHub's workflow token, so it does not start another workflow run.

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

semantic-release writes the next version into the root `package.json`, commits that file as `chore(release): vX.Y.Z` with the generated notes in the commit body, creates the matching `vX.Y.Z` tag, and publishes a GitHub release. The npm plugin only updates the package version; it does not publish the private package to npm. The release commit includes only root `package.json`.

Release notes are generated from commit messages. They include linked commits and referenced issues or pull requests, not full pull request descriptions.
