/**
The registry paths the proxy serves, and the tarball URLs it rewrites.

Only package metadata and package tarballs are served; npm's own service
endpoints are refused. The proxy's lifecycle lives in
`commands-registry-proxy.ts`; this module owns the path policy it applies.
*/
import { asRecord } from "@simulatorlife/autodev-core";

/**
The npm path shapes the proxy admits.
*/
const PACKAGE_SEGMENT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,213}$/u;
const ARTIFACT_SEGMENT_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,255}$/u;
const ENCODED_SCOPE_SEPARATOR_PATTERN = /^@([^%/]+)%2[fF]([^%/]+)$/u;

/**
A single npm name segment, with no path separators or URL escapes.
*/
function isPackageSegment(value: string): boolean {
    return PACKAGE_SEGMENT_PATTERN.test(value);
}

/**
npm version/tag and tarball segments may contain semver's + character.
*/
function isArtifactSegment(value: string): boolean {
    return ARTIFACT_SEGMENT_PATTERN.test(value);
}

export const REGISTRY_PROXY_UPSTREAM_DEADLINE_MS = 120_000;
export const REGISTRY_PROXY_RESPONSE_IDLE_TIMEOUT_MS = REGISTRY_PROXY_UPSTREAM_DEADLINE_MS + 5000;

/**
The failure a caller sees when the registry's response is larger than the
kind's byte limit allows.
*/

/**
The path the proxy serves.

Only package metadata and package tarballs are served. npm's own service
endpoints (`/-/ping`, the audit endpoint, the abbreviated metadata
negotiation endpoints) are refused: the audit endpoint would report the
dependency tree to a third party, and pnpm is told not to call it.
*/
export function classifyRegistryPath(pathname: string): "metadata" | "tarball" | null {
    if (!pathname.startsWith("/") || pathname.startsWith("//") || pathname.length > 1024) return null;
    const segments = pathname.slice(1).split("/");
    // npm uses both /@scope/name and /@scope%2fname. Only this encoded
    // separator is legal; never decode a complete request path.
    if (segments[0]?.startsWith("@")) {
        const first = segments.shift()!;
        const encoded = ENCODED_SCOPE_SEPARATOR_PATTERN.exec(first);
        const scope = encoded ? encoded[1]! : first.slice(1);
        const name = encoded ? encoded[2]! : segments.shift();
        if (!name || !isPackageSegment(scope) || !isPackageSegment(name)) return null;
    } else {
        const name = segments.shift();
        if (!name || !isPackageSegment(name)) return null;
    }
    if (segments.length === 0) return "metadata";
    if (segments.length === 1 && isArtifactSegment(segments[0]!)) return "metadata";
    if (segments.length === 2 && segments[0] === "-" && isArtifactSegment(segments[1]!) && segments[1]!.endsWith(".tgz")) return "tarball";
    return null;
}

/**
Rewrite the registry's own tarball URLs to the registry identity.

The metadata npm serves names the tarball with an absolute URL on the
registry. A confined child may not reach that host, so the URLs are
rewritten to the identity the child reaches through the proxy, the same on
every start, before the body leaves.
*/
export function rewriteRegistryUrls(body: string, registry: string, identityOrigin: string): string {
    const origin = new URL(registry).origin;
    const metadata: unknown = JSON.parse(body);
    const rewrite = (value: unknown): void => {
        const distribution = asRecord(asRecord(value)?.dist);
        if (!distribution || typeof distribution.tarball !== "string") return;
        let target: URL;
        try {
            target = new URL(distribution.tarball);
        } catch {
            return;
        }
        if (
            target.origin === origin &&
            !target.username &&
            !target.password &&
            !target.search &&
            !target.hash &&
            classifyRegistryPath(target.pathname) === "tarball"
        ) {
            distribution.tarball = identityOrigin + target.pathname;
        }
    };
    rewrite(metadata);
    const versions = asRecord(asRecord(metadata)?.versions);
    if (versions) {
        for (const version of Object.values(versions)) rewrite(version);
    }
    return JSON.stringify(metadata);
}
