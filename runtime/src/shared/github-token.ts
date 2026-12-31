import { readRuntimeSecret } from "./runtime-secrets.ts";

const DEFAULT_GITHUB_TOKEN_SECRET = "AUTODEV_GITHUB_TOKEN";

/**
The GitHub token the consumer configuration names, or AutoDev's own when that
one is not set. Null when neither is.
*/
export function readGithubToken(secretName: string, environment: NodeJS.ProcessEnv): string | null {
    const names = new Set([secretName, DEFAULT_GITHUB_TOKEN_SECRET]);
    for (const name of names) {
        const token = readRuntimeSecret(name, environment)?.trim();
        if (token) return token;
    }
    return null;
}
