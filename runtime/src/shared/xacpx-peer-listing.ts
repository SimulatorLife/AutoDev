import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { isRecord } from "@simulatorlife/autodev-core";

/**
Qualify the actual vendor tool, not just its advertised name. Both callers
use fresh scoped identities, so a nonempty list is an isolation failure.
Return only fixed diagnostic categories; upstream errors can contain secrets.
*/
export type XacpxPeerListingStatus = "ok" | "unsupported-rpc" | "tool-error" | "call-failed" | "invalid-result" | "unexpected-requests";

/**
The upstream answer that says the peer does not implement the peer list.
*/
const UNSUPPORTED_PEER_LIST_PATTERN = /Unsupported XACPX orchestration RPC method: peer\.list\b/u;

/**
Ask an XACPX peer for its peer list and report whether the peer is quiet.

The probe is the gateway's qualification of a backend that advertises peer
tools: a peer that answers with peers is not isolated, so the answer decides
whether the gateway may serve that backend at all. It reads the peer list
over the MCP client it is given and needs nothing from the XACPX layer
itself, so the platform layer can qualify a peer without depending on the
layer that owns the peer protocol.
*/
export async function probeEmptyXacpxPeerList(
    client: Pick<Client, "callTool">,
    timeout: number,
    meta?: () => Record<string, unknown>
): Promise<XacpxPeerListingStatus> {
    try {
        const result = await client.callTool({ name: "peer_list", arguments: {}, ...(meta && { _meta: meta() }) }, undefined, { timeout });
        if (result.isError === true) {
            const unsupported =
                Array.isArray(result.content) &&
                result.content.some(
                    (entry: unknown) =>
                        isRecord(entry) && entry.type === "text" && typeof entry.text === "string" && UNSUPPORTED_PEER_LIST_PATTERN.test(entry.text)
                );
            return unsupported ? "unsupported-rpc" : "tool-error";
        }
        const content = result.structuredContent;
        if (!isRecord(content) || !Array.isArray(content.requests)) return "invalid-result";
        return content.requests.length === 0 ? "ok" : "unexpected-requests";
    } catch {
        return "call-failed";
    }
}
