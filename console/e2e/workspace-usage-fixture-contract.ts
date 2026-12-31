/**
Shared project identity for the Control API and Usage acceptance fixtures.
*/
export const WORKSPACE_USAGE_FIXTURE = {
    workspaceId: "fixture/game",
    projectId: "project-0123456789abcdef",
    checkoutRoot: "/fixture/workspace"
} as const;

/**
A workspace the Runtime found and nobody configured, worked on in two
checkouts.
*/
export const FOUND_WORKSPACE_FIXTURE = {
    projectId: "project-fedcba9876543210",
    repositoryId: "fixture/found",
    checkouts: [
        { checkoutId: "checkout_aaaaaaaaaaaaaaaa", checkoutRoot: "/fixture/found", branch: "main", identityKind: "git" },
        { checkoutId: "checkout_bbbbbbbbbbbbbbbb", checkoutRoot: "/fixture/found-feature", branch: "feature", identityKind: "git" }
    ]
} as const;
