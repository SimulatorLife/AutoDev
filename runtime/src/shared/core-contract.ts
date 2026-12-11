/**
The Runtime's access to Core's shared contracts.

Core owns these symbols because they are shared vocabulary rather than
Runtime mechanics. `isRecord` is the one answer to "is this unknown value a
keyed object", and every layer reads JSON out of requests, tool results and
stored records, so the answer belongs to the workspace-wide owner. The
`ChatgptTunnelStatus` contract is the secret-free shape the ChatGPT tunnel
reports, while `ChatgptTunnelMutation` defines the operator request it handles.

The platform layer reads both. The CodeGraph worker narrows the state file
it parses, the MiniMax Code profile narrows the canonical hooks and
permissions it projects, the gateway task-listing check narrows the
structured result it receives, and the tunnel reports its own status in
Core's contract.

The architecture policy deliberately keeps the platform layer off Core:
platform lifecycle reads `data`, `runtime-config` and this shared layer, and
the MCP layer reads this shared layer. So the Runtime's shared layer, the
bottom of the Runtime stack, is where the platform layer reaches Core's
contracts, the same way it reaches Core's comparator in `sorting.ts`. Every
Runtime module reads Core's shared contracts from here, so the platform
layer cannot end up with a second spelling of the same guard.

The name says what the module is: the Runtime's access point to Core's
contracts, not a general re-export of Core's root surface. Core's root
export is wide, and naming the handful of contracts the Runtime shares
keeps a new Core export from silently widening the Runtime's reach of Core.
*/
export { type ChatgptTunnelMutation, chatgptTunnelMutationSchema, type ChatgptTunnelStatus, isRecord } from "@simulatorlife/autodev-core";
