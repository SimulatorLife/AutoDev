/**
The version a command-line tool prints for `--version`.

The CLIs the Runtime runs do not agree on a shape: `claude --version` prints
`2.1.280 (Claude Code)`, `codex --version` prints `codex-cli 0.154.0`,
`copilot --version` prints `GitHub Copilot CLI 1.0.117.` and a reminder,
`tunnel-client --version` prints `0.0.21+<sha> (git sha: <sha>)`, and `agy`,
`mcode` and `opencli` print the bare number. semver's `coerce` reads the
first version in any of them, so no caller demands one shape or keeps its
own pattern for it.
*/

import coerce from "semver/functions/coerce.js";

/**
The first version in a CLI's output, as a normalized semver string, or null
when the output carries none.

A pre-release is kept, because that is the version. Build metadata is
dropped: it does not take part in version precedence, and a tool such as
`tunnel-client` appends a whole commit SHA there. A missing minor or patch
reads as zero (`2.1` is `2.1.0`), the same normalization a version range
applies, so the result can be handed to `satisfies` as it is.
*/
export function parseCliVersion(output: string): string | null {
    return coerce(output, { includePrerelease: true })?.version ?? null;
}
