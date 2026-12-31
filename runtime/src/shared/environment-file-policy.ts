/**
Which environment files a workspace's tools may read: none but the example.

The patterns are written for macOS sandbox profiles and hold as they are in
JavaScript, so a sandbox and code that reads a file itself apply the same rule.
*/
import { isPathWithin } from "@simulatorlife/autodev-data/files";

export const ENVIRONMENT_FILE_PATTERN = String.raw`/\.env(\.[^/]*)?(/|$)`;
export const ENVIRONMENT_EXAMPLE_PATTERN = String.raw`/\.env\.example$`;

// A case-insensitive volume opens `.env` by any spelling.
const environmentFile = new RegExp(ENVIRONMENT_FILE_PATTERN, "iu");
const environmentExample = new RegExp(ENVIRONMENT_EXAMPLE_PATTERN, "u");

export function isEnvironmentFileDenied(workspace: string, physicalPath: string): boolean {
    if (environmentExample.test(physicalPath) && isPathWithin(workspace, physicalPath)) return false;
    return environmentFile.test(physicalPath);
}
