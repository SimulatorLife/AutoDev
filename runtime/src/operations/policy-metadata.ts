import { z } from "incur";

export interface AutoDevelopmentOperationAuditPolicyMetadata {
    readonly action?: string | ((input: unknown) => string | undefined);
    readonly changes?: Record<string, unknown> | null | ((input: unknown) => Record<string, unknown> | null);
    readonly resource?: (input: unknown) => string | null;
    readonly workspaceId?: (input: unknown) => string | undefined;
    readonly recordsOutcome?: (status: number, errorCode: string | undefined) => boolean;
    readonly failureReason?: (status: number, errorCode: string | undefined) => string | null;
    readonly transportFailureReason?: string;
}

export interface AutoDevelopmentOperationPolicyMetadata {
    readonly requiredRole?: "operator";
    readonly maxRequestBodyBytes?: number;
    readonly httpErrorStatuses?: Readonly<Record<string, number>>;
    readonly readOnly?: true;
    readonly audit?: AutoDevelopmentOperationAuditPolicyMetadata;
}

/** Gateway policy metadata stays attached to canonical Incur input schemas. */
export const AUTO_DEVELOPMENT_OPERATION_POLICY_METADATA = z.registry<AutoDevelopmentOperationPolicyMetadata>();

export function registerAutoDevelopmentOperationPolicy<Schema extends z.ZodType>(
    schema: Schema,
    metadata: AutoDevelopmentOperationPolicyMetadata
): Schema {
    AUTO_DEVELOPMENT_OPERATION_POLICY_METADATA.add(schema, metadata);
    return schema;
}
