import { formatReleaseBody, MAX_GITHUB_RELEASE_BODY_LENGTH } from "./release-notes.js";

const patchReleaseTypes = ["fix", "perf", "refactor", "style", "test", "build", "ci", "chore", "revert"];

const conventionalCommitsPreset = {
    types: [
        { type: "feat", section: "Features" },
        { type: "fix", section: "Fixes" },
        { type: "perf", section: "Performance" },
        { type: "refactor", section: "Other" },
        { type: "style", section: "Other" },
        { type: "test", section: "Other" },
        { type: "build", section: "Other" },
        { type: "ci", section: "Other" },
        { type: "chore", section: "Other" },
        { type: "revert", section: "Other" },
        { type: "docs", section: "Documentation", effect: "hidden" }
    ],
    formatNoteTitle: (_context, title) => (title.toUpperCase().startsWith("BREAKING") ? "Breaking" : title)
};

// The GitHub plugin accepts a Lodash template; embed the shared formatter so release recovery and publishing use the same bound.
const githubReleaseBodyTemplate = [
    "<% const body = (",
    formatReleaseBody.toString(),
    ')(nextRelease.notes || "", {',
    "firstRelease: !lastRelease.gitTag && !lastRelease.gitHead,",
    "repositoryUrl: options.repositoryUrl,",
    "tag: nextRelease.gitTag,",
    "version: nextRelease.version",
    "},",
    String(MAX_GITHUB_RELEASE_BODY_LENGTH),
    "); %><%= body %>"
].join("");

export default {
    branches: ["main"],
    tagFormat: "v${version}",
    plugins: [
        [
            "@semantic-release/commit-analyzer",
            {
                preset: "conventionalcommits",
                presetConfig: conventionalCommitsPreset,
                releaseRules: [
                    { breaking: true, release: "major" },
                    { type: "feat", release: "minor" },
                    ...patchReleaseTypes.map((type) => ({ type, release: "patch" })),
                    { type: "docs", release: false }
                ]
            }
        ],
        [
            "@semantic-release/release-notes-generator",
            {
                preset: "conventionalcommits",
                presetConfig: conventionalCommitsPreset
            }
        ],
        [
            "@semantic-release/exec",
            {
                prepareCmd: "pnpm pkg set version=${nextRelease.version}"
            }
        ],
        [
            "@semantic-release/git",
            {
                assets: ["package.json"],
                message: "chore(release): v${nextRelease.version}\n\n${nextRelease.notes}"
            }
        ],
        [
            "@semantic-release/github",
            {
                successComment: false,
                failComment: false,
                releasedLabels: false,
                releaseBodyTemplate: githubReleaseBodyTemplate
            }
        ]
    ]
};
