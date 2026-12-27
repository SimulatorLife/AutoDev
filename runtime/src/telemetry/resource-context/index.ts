// Canonical owner/repository keys are bounded to 100 characters. Physical
// project IDs are fixed-width and path-derived labels stay at 64.
const MAX_PATH_WORKSPACE_LABEL_LENGTH = 64;
const MAX_CANONICAL_WORKSPACE_KEY_LENGTH = 100;
const MAX_PHYSICAL_PROJECT_ID_LENGTH = 72;
const CANONICAL_WORKSPACE_KEY_PATTERN = /^[^/\s]+\/[^/\s]+$/u;
const PHYSICAL_PROJECT_ID_PATTERN = /^project-[0-9a-f]{64}$/u;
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
    const isPhysicalProjectId = PHYSICAL_PROJECT_ID_PATTERN.test(key);
    const maxLength = isCanonicalWorkspaceKey
        ? MAX_CANONICAL_WORKSPACE_KEY_LENGTH
        : isPhysicalProjectId
          ? MAX_PHYSICAL_PROJECT_ID_LENGTH
          : MAX_PATH_WORKSPACE_LABEL_LENGTH;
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
