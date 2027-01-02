/**
Normalize operator-typed ChatGPT conversation references.

A browser conversation UUID is *lookup text*. It is not an AutoDev session
identity: the gateway's `native:chatgpt:<digest>` observation is keyed by an
anonymized platform digest that cannot be derived from the UUID, so nothing
here maps a reference to a session. This module only decides what the operator
typed -- a bare UUID, a canonical `https://chatgpt.com/c/<uuid>` URL, a
rejected URL, or neither -- and never performs a network request.
*/
const NATIVE_CHATGPT_SESSION_ID_PATTERN = /^native:chatgpt:[0-9a-f]{24}$/u;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const CONVERSATION_PATH_PATTERN = /^\/c\/([0-9a-f-]{36})\/?$/iu;
const URL_LIKE_PATTERN = /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:www\.)?chatgpt\.com\b)/iu;
const EXPLICIT_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//iu;
const CANONICAL_HOST = "chatgpt.com";

export type ChatgptConversationLookup =
    | { readonly status: "resolved"; readonly sessionId: string }
    | { readonly status: "pending"; readonly expiresAt: string }
    | { readonly status: "unresolved" | "conflict" };

export function isChatgptConversationLookup(value: unknown): value is ChatgptConversationLookup {
    if (typeof value !== "object" || value === null || !("status" in value)) return false;
    if (value.status === "resolved") {
        return (
            "sessionId" in value &&
            typeof value.sessionId === "string" &&
            (NATIVE_CHATGPT_SESSION_ID_PATTERN.test(value.sessionId) || UUID_PATTERN.test(value.sessionId))
        );
    }
    if (value.status === "pending") {
        if (!("expiresAt" in value) || typeof value.expiresAt !== "string") return false;
        const timestamp = Date.parse(value.expiresAt);
        return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value.expiresAt && !("sessionId" in value);
    }
    return value.status === "unresolved" || value.status === "conflict";
}

export type ChatgptConversationReference =
    | {
          readonly kind: "conversation";
          /**
      Lowercase canonical UUID.
      */
          readonly uuid: string;
          /**
      A bare UUID is also a valid internal session id (Codex thread ids are
      UUIDs), so callers must keep exact-session lookup for `uuid` sources.
      */
          readonly source: "uuid" | "url";
      }
    | {
          readonly kind: "rejected";
          readonly reason: "foreign-url" | "malformed-url";
      };

/**
Return `null` when the text is not a ChatGPT conversation reference at all.
*/
export function parseChatgptConversationReference(text: string): ChatgptConversationReference | null {
    const value = text.trim();
    if (UUID_PATTERN.test(value)) {
        return { kind: "conversation", uuid: value.toLowerCase(), source: "uuid" };
    }
    if (!URL_LIKE_PATTERN.test(value)) return null;
    let url: URL;
    try {
        url = new URL(EXPLICIT_SCHEME_PATTERN.test(value) ? value : `https://${value}`);
    } catch {
        return { kind: "rejected", reason: "malformed-url" };
    }
    if (url.protocol !== "https:" || url.hostname !== CANONICAL_HOST || url.username !== "" || url.password !== "" || url.port !== "") {
        return { kind: "rejected", reason: "foreign-url" };
    }
    const match = CONVERSATION_PATH_PATTERN.exec(url.pathname);
    const uuid = match?.[1];
    if (uuid === undefined || !UUID_PATTERN.test(uuid)) {
        return { kind: "rejected", reason: "malformed-url" };
    }
    return { kind: "conversation", uuid: uuid.toLowerCase(), source: "url" };
}
