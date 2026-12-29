import { type PrivateJsonReadResult, readPrivateJsonFile } from "../files/private-read.ts";

const MAX_PRIVATE_DIAGNOSTIC_JSON_BYTES = 1024 * 1024;

/**
Read bounded diagnostic JSON only from a private, owned directory and a
private, owned, single-link regular file, returning typed missing, unsafe,
too-large, malformed, or ok evidence. Callers own schema validation.
*/
export function readPrivateDiagnosticJsonResult(file: string, maxBytes = MAX_PRIVATE_DIAGNOSTIC_JSON_BYTES): PrivateJsonReadResult {
    return readPrivateJsonFile(file, {
        maxBytes,
        directoryPolicy: "private-owned",
        ownerPolicy: "current-user"
    });
}

/**
Read bounded diagnostic JSON only from a private, owned directory and a
private, owned, single-link regular file. Callers own schema validation;
unsafe, missing, too-large, or malformed files return null.
*/
export function readPrivateDiagnosticJson(file: string, maxBytes = MAX_PRIVATE_DIAGNOSTIC_JSON_BYTES): unknown | null {
    const result = readPrivateDiagnosticJsonResult(file, maxBytes);
    return result.ok ? result.value : null;
}
