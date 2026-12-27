/**
Whether this host can confine a game, as the capability projection reads it.

It lives apart from the sandbox so that a reader of capabilities, such as the
Console, does not type-check the sandbox's process code.
*/
export type GameSandboxAvailability =
    { readonly status: "available" } | { readonly status: "unavailable"; readonly code: "sandbox-unavailable"; readonly reason: string };
