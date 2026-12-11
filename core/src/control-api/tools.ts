/**
The Tools catalogue contract, as one schema.

The Runtime produces this response and the Console reads it. The Console
used to hold the contract as two hand-written guards beside a hand-written
interface in Core that nothing validated against. One schema, owned here, is
now the only statement of the envelope -- the producer names its schema id,
the reader validates against it, and the response type is read out of it.
*/
import { z } from "zod";

import { toolCatalogCoverageSchema, toolCatalogItemSchema, toolCatalogValiditySchema } from "../tools/types.ts";

/**
The contract revision the Runtime and the Console must agree on.
*/
export const CONTROL_API_TOOLS_SCHEMA_ID = "autodev-control-tools-v2" as const;
export const CONTROL_API_TOOLS_OPERATION_NAME = "get-tools-catalog" as const;

/** The catalog read takes no caller-selected workspace or projection options. */
export const controlApiToolsRequestSchema = z.object({}).strict();
export type ControlApiToolsRequest = z.infer<typeof controlApiToolsRequestSchema>;

/**
The whole response.
*/
export const controlApiToolsResponseSchema = z
    .object({
        schema: z.literal(CONTROL_API_TOOLS_SCHEMA_ID),
        source: z.string(),
        readOnly: z.literal(true),
        coverage: toolCatalogCoverageSchema,
        validity: toolCatalogValiditySchema,
        /**
    Whether the execution contract was read.

    The catalogue's second half is the contract's role projection: which roles
    reach which tools. The accessor that reads the contract falls back to an
    empty contract when the read fails, so an empty contract and a contract
    nobody read look the same to a caller. They are not the same claim -- the
    first says the contract declares no roles, the second says nobody read it
    -- and every count over the catalogue, and every statement about a tool's
    role exposure, depends on which one it was.

    False when the contract could not be read. The entries that arrived are
    then the ones the RuleSync source alone declared, and the catalogue's size
    is not known. A payload that does not carry it cannot say whether the
    contract was read, so the reader refuses it.
    */
        executionContractObserved: z.boolean(),
        /**
    How many tools the composite catalogue holds.

    The catalogue is built from two independent reads -- the execution
    contract's roles and the RuleSync tool catalogue -- so the count is a
    number only when both were observed. One unread read makes the count
    incomplete rather than small, and an incomplete count is not a count.

    Null when either read was not observed. A catalogue that was read and
    holds no tools is a measured zero and stays a number: "nothing was there"
    and "nobody looked" are different claims.
    */
        totalTools: z.number().nullable(),
        tools: z.array(toolCatalogItemSchema).readonly(),
        usageLink: z.string()
    })
    .strict()
    .readonly();

/** The response type is inferred from the complete Zod contract. */
export type ControlApiToolsResponse = z.infer<typeof controlApiToolsResponseSchema>;
