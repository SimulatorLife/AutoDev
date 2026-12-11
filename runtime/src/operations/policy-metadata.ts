import { z } from "incur";

export interface AutoDevelopmentOperationPolicyMetadata {
    readonly requiredRole?: "operator";
    readonly maxRequestBodyBytes?: number;
    readonly readOnly?: true;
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
