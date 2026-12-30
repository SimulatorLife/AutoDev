import type { AgentDefinition, ControlApiProvidersResponse, ProviderRole } from "@simulatorlife/autodev-core";
import React from "react";

import { EntityLink } from "../../components/navigation/EntityLink.ts";
import { NOT_OBSERVED_LABEL, type StatusBadgeVariant } from "../../components/status/StatusBadge.ts";
import { StatusChip } from "../../components/tables/Chips.ts";
import { MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import { modelPath, providerPath } from "../../lib/routes.ts";

/**
Read-only summary of the providers an agent role may route to, with each
provider's enablement for the role kind the agent runs as. Provider controls
live on Providers; this summary only links there.

Each provider is one chip carrying a status mark rather than a spelled-out
badge. A role that can reach five providers would otherwise stack five
"claude Enabled" lines and triple the height of every row in the table. The
mark carries the state in its shape as well as its colour, so a reader who
cannot tell the colours apart still reads "disabled" as something other than
"in use".
*/
export function AgentProviderSummary({
    agent,
    providers
}: {
    readonly agent: AgentDefinition;
    readonly providers?: ControlApiProvidersResponse | undefined;
}): React.JSX.Element {
    if (agent.providers.length === 0) {
        return React.createElement("span", { className: MUTED_META_CLASS }, "None configured");
    }
    const role: ProviderRole = agent.kind === "orchestrator" ? "orchestrator" : "subagent";
    return React.createElement(
        "ul",
        {
            className: "flex flex-wrap list-none items-center gap-1 p-0 m-0",
            "data-agent-providers": role
        },
        ...agent.providers.map((provider) => {
            const record = providers?.providers.find((entry) => entry.id === provider);
            // A role's participation is its priority; `disabled` is the only state
            // that means "will not serve this role". An absent record is a different
            // answer from a disabled role, so the two stay distinct.
            const assignment = record?.roles[role];
            const status: StatusBadgeVariant = assignment === undefined ? "not-observed" : assignment.priority === "disabled" ? "disabled" : "valid";
            const state = assignment === undefined ? NOT_OBSERVED_LABEL : assignment.priority === "disabled" ? "Disabled" : `P${assignment.priority}`;
            // The model this agent role was given on the provider, when it has one
            // of its own rather than its tier's.
            const agentModel = record?.agentModels.find((entry) => entry.role === agent.id)?.model ?? null;
            return React.createElement(
                "li",
                { key: provider, className: "flex min-w-0 flex-wrap items-center gap-1" },
                React.createElement(StatusChip, {
                    status,
                    stateLabel: state,
                    label: provider,
                    href: providerPath(provider),
                    // The name has to say which agent the chip belongs to. Ten agents
                    // each link to the same five providers, so "codex: p1" named ten
                    // different links and a links list showed the same entry ten times.
                    title: `${provider}: ${state.toLowerCase()} for the ${agent.id} role`
                }),
                agentModel && React.createElement(EntityLink, { href: modelPath(provider, agentModel), className: "font-mono" }, agentModel)
            );
        })
    );
}
