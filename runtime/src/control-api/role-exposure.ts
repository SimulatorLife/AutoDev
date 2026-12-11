import { getDefaultExecutionContract } from "../shared/execution-contract.ts";
import { compareStrings } from "../shared/sorting.ts";

const ROLE_EXPOSURE_COLLATOR = new Intl.Collator();

export function configuredRoleExposure(field: "mcp" | "skills"): Array<{ name: string; roles: string[] }> {
    const exposure = new Map<string, Set<string>>();
    const roles = getDefaultExecutionContract().roles ?? {};
    for (const [role, raw] of Object.entries(roles)) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
        const values = (raw as Record<string, unknown>)[field];
        if (!Array.isArray(values)) continue;
        for (const value of values) {
            if (typeof value !== "string" || value.trim().length === 0) continue;
            const name = value.trim();
            const exposedRoles = exposure.get(name) ?? new Set<string>();
            exposedRoles.add(role);
            exposure.set(name, exposedRoles);
        }
    }
    return Array.from(exposure, ([name, exposedRoles]) => ({
        name,
        roles: Array.from(exposedRoles).sort(compareStrings)
    })).sort((left, right) => ROLE_EXPOSURE_COLLATOR.compare(left.name, right.name));
}
