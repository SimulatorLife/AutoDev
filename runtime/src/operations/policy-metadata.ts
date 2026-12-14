import { Cli, z } from "incur";

export interface AutoDevelopmentOperationAuditPolicyMetadata {
    readonly action?: string | ((input: unknown) => string | undefined);
    /**
  Computes audit changes from canonical input and successful Incur `data` output.
  Either value may be absent on denial or failure, so the callback must guard both.
  */
    readonly changes?: Record<string, unknown> | null | ((input: unknown, output?: unknown) => Record<string, unknown> | null);
    readonly resource?: (input: unknown) => string | null;
    readonly workspaceId?: (input: unknown) => string | undefined;
    readonly recordsOutcome?: (status: number, errorCode: string | undefined) => boolean;
    readonly failureReason?: (status: number, errorCode: string | undefined) => string | null;
    readonly transportFailureReason?: string;
}

export interface AutoDevelopmentOperationPolicyMetadata {
    readonly requiredRole?: "operator" | "host-admin";
    readonly maxRequestBodyBytes?: number;
    readonly httpErrorStatuses?: Readonly<Record<string, number>>;
    readonly readOnly?: true;
    readonly audit?: AutoDevelopmentOperationAuditPolicyMetadata;
}

/**
Gateway policy metadata stays attached to canonical Incur input schemas.
*/
export const AUTO_DEVELOPMENT_OPERATION_POLICY_METADATA = z.registry<AutoDevelopmentOperationPolicyMetadata>();

export function registerAutoDevelopmentOperationPolicy<Schema extends z.ZodType>(
    schema: Schema,
    metadata: AutoDevelopmentOperationPolicyMetadata
): Schema {
    AUTO_DEVELOPMENT_OPERATION_POLICY_METADATA.add(schema, metadata);
    return schema;
}

/**
Mark each leaf in a host-admin Incur group with the shared host authority policy.
The input schemas remain the canonical source for route validation and contracts.
*/
export function registerHostAdminCliPolicy(cli: Cli.Cli): void {
    type IncurCommandEntry = Record<string, unknown>;
    const commands = Cli.toCommands.get(cli);
    if (!commands) throw new TypeError("Host-admin Incur commands are unavailable.");

    const policy: AutoDevelopmentOperationPolicyMetadata = {
        requiredRole: "host-admin",
        maxRequestBodyBytes: 32_768,
        audit: {
            action: "host_admin_operation",
            resource: () => null,
            changes: null,
            failureReason: (status) => (status === 403 ? "host_admin_required" : null)
        }
    };
    const registerEntry = (entry: IncurCommandEntry, path: string): void => {
        const schema = entry.options ?? entry.args;
        if (!schema || typeof schema !== "object" || !("safeParse" in schema)) {
            throw new TypeError(`Host-admin operation ${path} must declare a Zod input schema.`);
        }
        AUTO_DEVELOPMENT_OPERATION_POLICY_METADATA.add(schema as z.ZodType, policy);
    };
    const visit = (entries: ReadonlyMap<string, unknown>, prefix: string[] = []): void => {
        for (const [name, value] of entries) {
            if (!value || typeof value !== "object") continue;
            const entry = value as IncurCommandEntry;
            if ("_alias" in entry || "_fetch" in entry) continue;
            const namePath = [...prefix, name];
            if (entry._group === true) {
                if (entry.root && typeof entry.root === "object") registerEntry(entry.root as IncurCommandEntry, namePath.join(" "));
                if (entry.commands instanceof Map) visit(entry.commands as ReadonlyMap<string, unknown>, namePath);
            } else {
                registerEntry(entry, namePath.join(" "));
            }
        }
    };
    visit(commands);
}
