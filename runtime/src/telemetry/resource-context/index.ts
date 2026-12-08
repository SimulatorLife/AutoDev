// Canonical owner/repository keys share the metric label's 100-character
// bound. A path-derived basename stays at 64 so an arbitrary directory name
// is not promoted into a broader telemetry attribute.
const MAX_PATH_WORKSPACE_LABEL_LENGTH = 64;
const MAX_CANONICAL_WORKSPACE_KEY_LENGTH = 100;
const CANONICAL_WORKSPACE_KEY_PATTERN = /^[^/\s]+\/[^/\s]+$/u;
const WINDOWS_ABSOLUTE_PATH_PATTERN = /^[A-Za-z]:[\\/]/u;
const URI_VALUE_PATTERN = /^(?:file|https?):\/\//iu;

export const AUTODEV_WORKSPACE_KEY_HEADER = "x-autodev-workspace-key";
export const OTEL_RESOURCE_ATTRIBUTES_ENV = "OTEL_RESOURCE_ATTRIBUTES";

/**
Validate an opaque workspace key without accepting a filesystem path or URL.
*/
export function safeAutoDevelopmentWorkspaceKey(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const key = value.trim();
    const isCanonicalWorkspaceKey = CANONICAL_WORKSPACE_KEY_PATTERN.test(key);
    const maxLength = isCanonicalWorkspaceKey ? MAX_CANONICAL_WORKSPACE_KEY_LENGTH : MAX_PATH_WORKSPACE_LABEL_LENGTH;
    if (
        !key ||
        key.length > maxLength ||
        key.toLowerCase() === "unknown" ||
        key.toLowerCase() === "unattributed" ||
        key.startsWith("/") ||
        key.startsWith("~") ||
        key.includes("\\") ||
        WINDOWS_ABSOLUTE_PATH_PATTERN.test(key) ||
        URI_VALUE_PATTERN.test(key)
    ) {
        return null;
    }
    return key;
}

// The published name predates the spelled-out `Development` in the function's
// own name and is imported across the Runtime's telemetry, MCP and Router
// layers, so the export keeps the name those callers already depend on.
export { safeAutoDevelopmentWorkspaceKey as safeAutoDevWorkspaceKey };
