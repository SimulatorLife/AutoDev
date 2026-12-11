/**
Bounded, public classifications for child startup failures. Never return
arbitrary stderr, module paths, stack traces or process environment values.
*/
export const MCP_STARTUP_STDERR_LIMIT = 8192;

const STARTUP_PATTERNS = [
    ["sandbox-denied", /sandbox_apply: Operation not permitted/u],
    ["module-not-found", /\b(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND)\b|Cannot find (?:module|package) ['"]/u],
    ["package-export-not-found", /\bERR_PACKAGE_PATH_NOT_EXPORTED\b/u],
    ["unsupported-typescript", /\bERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING\b/u],
    ["unsupported-module-format", /\b(?:ERR_UNKNOWN_FILE_EXTENSION|ERR_UNSUPPORTED_ESM_URL_SCHEME|ERR_INVALID_MODULE_SPECIFIER)\b/u],
    ["initialization-reference-error", /\bReferenceError:/u],
    ["initialization-type-error", /\bTypeError:/u],
    ["initialization-syntax-error", /\bSyntaxError:/u],
    ["initialization-validation-error", /\bZodError:/u],
    ["permission-denied", /\b(?:EACCES|EPERM|Operation not permitted|Permission denied)\b/u],
    ["connection-failed", /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT)\b/u],
    ["executable-not-found", /\bENOENT\b/u]
] as const;

export type McpBackendStartupFailure = (typeof STARTUP_PATTERNS)[number][0] | "unclassified";

export function classifyMcpBackendStartupFailure(stderr: string): McpBackendStartupFailure {
    return STARTUP_PATTERNS.find(([, pattern]) => pattern.test(stderr))?.[0] ?? "unclassified";
}

const PERMISSION_OPERATION =
    /\b(?:EACCES|EPERM):[^\r\n]*?,\s*(chmod|mkdir|open|read|write|rename|unlink|rmdir|stat|lstat|realpath|access|spawn|connect|bind|listen)\b/u;

/**
Include only the denied operation, never its filesystem path, arguments,
or raw error message. Node formats filesystem errors as "CODE: message, syscall 'path'".
*/
export function describeMcpBackendStartupFailure(stderr: string): string {
    const kind = classifyMcpBackendStartupFailure(stderr);
    const operation = kind === "permission-denied" ? PERMISSION_OPERATION.exec(stderr)?.[1] : undefined;
    return `backend-startup=${kind}${operation ? `; permission-operation=${operation}` : ""}`;
}

const STARTUP_MARKER = /(?:^|; )backend-startup=([a-z-]+)(?:$|; )/u;

/**
Accept only our fixed diagnostic marker, never the upstream message itself.
*/
export function readMcpBackendStartupFailure(message: string): McpBackendStartupFailure | undefined {
    const marker = STARTUP_MARKER.exec(message)?.[1];
    if (marker === "unclassified") return marker;
    return STARTUP_PATTERNS.find(([kind]) => kind === marker)?.[0];
}
