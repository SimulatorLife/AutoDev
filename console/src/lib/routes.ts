import { CANONICAL_NAVIGATION, type CanonicalNavSection, type UsageCustomRange } from "@simulatorlife/autodev-core";

const LEADING_SLASHES = /^\/+/u;
const SECTION_BY_SLUG: ReadonlyMap<string, CanonicalNavSection> = new Map(CANONICAL_NAVIGATION.map((section) => [section.toLowerCase(), section]));

export function canonicalNavPath(section: CanonicalNavSection): string {
    return `/${section.toLowerCase()}`;
}

export function canonicalSectionFromPath(pathname: string): CanonicalNavSection | null {
    const route = pathname.replace(LEADING_SLASHES, "");
    const separator = route.indexOf("/");
    const slug = separator === -1 ? route : route.slice(0, separator);
    return SECTION_BY_SLUG.get(slug) ?? null;
}

/** Link a live session to its default historical diagnostics window. */
export function usageSessionEntryHref(sessionId: string): string {
    return `/usage?range=24H&sessionId=${encodeURIComponent(sessionId)}`;
}

/**
Keep the session and its historical window together in every diagnostics URL.
*/
export function usageSessionHref(
    scope: {
        readonly sessionId: string;
        readonly range: string;
        readonly customRange?: UsageCustomRange;
        readonly tab: string;
    },
    changes: Readonly<Record<string, string | number | undefined>>
): string {
    const parameters = new URLSearchParams({
        range: scope.range,
        sessionId: scope.sessionId,
        tab: scope.tab
    });
    if (scope.range === "CUSTOM" && scope.customRange) {
        parameters.set("startDate", scope.customRange.startDate);
        parameters.set("endDate", scope.customRange.endDate);
    }
    for (const [key, value] of Object.entries(changes)) {
        if (value === undefined || value === "") continue;
        parameters.set(key, String(value));
    }
    return `/usage?${parameters.toString()}`;
}
