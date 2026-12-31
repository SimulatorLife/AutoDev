/**
The Runtime's access to Core-owned contracts and shared primitives.

Core owns these symbols because they are workspace-wide vocabulary rather than
Runtime policy. `isRecord` is the one answer to "is this unknown value a keyed
object", and every layer reads JSON out of requests, tool results and stored
records. Core also owns the Control API routes and response schemas shared by
the Console and Runtime. The ChatGPT tunnel contracts define its secret-free
status and operator request.

The platform layer is deliberately kept off Core by the architecture policy.
It reaches Core-owned contracts through this narrow shared adapter, while
Console startup and service readiness policy stays in the platform layer.

The name says what the module is: the Runtime's access point to named Core
contracts and primitives, not a general re-export of Core's root surface.
Core's root export is wide, and naming the contracts this Runtime shares keeps
a new Core export from silently widening the Runtime's reach of Core.
*/
export {
    type ChatgptTunnelMutation,
    chatgptTunnelMutationSchema,
    type ChatgptTunnelStatus,
    CONTROL_API_CONTRACT,
    CONTROL_API_CONTRACT_OPERATION_NAME,
    CONTROL_API_EVALUATIONS_OPERATION_NAME,
    CONTROL_API_OPERATIONS_PATH,
    CONTROL_API_PROVIDER_MODELS_OPERATION_NAME,
    CONTROL_API_PROVIDERS_OPERATION_NAME,
    controlApiContractResponseSchema,
    controlApiEvaluationsResponseSchema,
    controlApiPlaytestingCapabilitiesPreflightSchema,
    controlApiPlaytestingReadinessResponseSchema,
    controlApiProviderModelsResponseSchema,
    type ControlApiProvidersResponse,
    controlApiProvidersResponseSchema,
    delegatedRoleEligibilitySchema,
    isRecord,
    LOCAL_CONTROL_API_ACTOR
} from "@simulatorlife/autodev-core";
