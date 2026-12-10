import type { ControlApiProviderModelApi } from "@simulatorlife/autodev-core";
import React from "react";

import { AutoSubmitSelectField } from "../../components/forms/AutoSubmitSelectField.ts";
import { MUTED_META_CLASS } from "../../components/ui/text-classes.ts";

/**
The Agent CLI choice for a model-API provider.

A model-API provider (Lattice, for example) is only an endpoint: it has no
agent harness of its own, so its turns run inside a registered host agent CLI
that speaks the provider's wire protocol. Runtime owns which hosts are
registered for the protocol and whether each one is installed; this control
only submits the operator's choice, and the page re-read shows what Runtime
holds.

`default` clears the operator's choice so the provider follows its protocol's
default host, which is a different decision from naming that host explicitly:
an explicit choice keeps the provider on that host even if the default
changes.
*/

const DEFAULT_HOST = "default";

function hostOptionLabel(host: ControlApiProviderModelApi["hosts"][number]): string {
    return host.installed ? host.label : `${host.label} (not installed)`;
}

function hostStatus(effective: ControlApiProviderModelApi["hosts"][number] | undefined, api: string): string {
    if (effective === undefined) return `No agent CLI is registered for ${api}; this provider cannot run agents.`;
    if (!effective.installed) return `${effective.label} is not installed; this provider cannot run agents until it is.`;
    return `Turns run in ${effective.label} over ${api}.`;
}

export function ProviderModelApiHostControls({
    provider,
    modelApi,
    returnTo
}: {
    readonly provider: string;
    readonly modelApi: ControlApiProviderModelApi;
    readonly returnTo: string;
}): React.JSX.Element {
    const defaultHost = modelApi.hosts[0];
    const defaultLabel = defaultHost === undefined ? "Default (no registered host)" : `Default (${defaultHost.label})`;
    const effective = modelApi.hosts.find((host) => host.id === modelApi.host);
    return React.createElement(
        "form",
        {
            role: "group",
            action: `/api/providers/${encodeURIComponent(provider)}/host`,
            method: "POST",
            className: "flex min-w-0 flex-col items-start gap-2",
            "data-provider-host-form": provider
        },
        React.createElement("input", { type: "hidden", name: "provider", value: provider }),
        React.createElement("input", { type: "hidden", name: "returnTo", value: returnTo }),
        React.createElement(AutoSubmitSelectField, {
            id: `select-host-${provider}`,
            name: "host",
            label: "Agent CLI",
            className: "min-w-0 w-56",
            testId: `provider-host-${provider}`,
            defaultValue: modelApi.chosenHost ?? DEFAULT_HOST,
            options: [
                { value: DEFAULT_HOST, label: defaultLabel },
                ...modelApi.hosts.map((host) => ({ value: host.id, label: hostOptionLabel(host) }))
            ]
        }),
        React.createElement(
            "span",
            { className: MUTED_META_CLASS, "data-provider-host-effective": provider },
            hostStatus(effective, modelApi.api)
        )
    );
}
