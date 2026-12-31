import assert from "node:assert/strict";
import test, { type Mock } from "node:test";

import type { ControlApiProviderRecord, ReconciliationView } from "@simulatorlife/autodev-core";
import { NextRequest } from "next/server.js";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { POST as postAgentModel } from "../app/api/providers/[provider]/agents/[role]/route.ts";
import { POST } from "../app/api/providers/[provider]/roles/[role]/route.ts";
import { POST as postProviderEnabled } from "../app/api/providers/[provider]/route.ts";
import { NOT_OBSERVED_LABEL } from "../src/components/status/StatusBadge.ts";
import type { ProviderModelDiscoveryState } from "../src/features/providers/provider-model-discovery.ts";
import { ProviderRoleControls } from "../src/features/providers/ProviderRoleControls.ts";
import { type ControlRefusalReason, readControlRefusal } from "../src/lib/control-failure.ts";

const mockDiscovery: ProviderModelDiscoveryState = {
    status: "available",
    data: {
        schema: "autodev-control-provider-model-discovery-v2",
        source: "runtime-provider-discovery",
        providers: [
            {
                provider: "claude",
                discovery: {
                    status: "observed",
                    source: "fixture",
                    observedAt: "2026-10-16T12:00:00.000Z",
                    lastAttemptAt: "2026-10-16T12:00:00.000Z",
                    models: [
                        {
                            id: "sonnet",
                            displayName: "Claude Sonnet",
                            routeability: { status: "supported" }
                        }
                    ]
                }
            },
            {
                provider: "antigravity-gemini",
                discovery: {
                    status: "observed",
                    source: "fixture",
                    observedAt: "2026-10-16T12:00:00.000Z",
                    lastAttemptAt: "2026-10-16T12:00:00.000Z",
                    models: [
                        {
                            id: "gemini-3.8-flash-high",
                            displayName: "Gemini Flash High",
                            routeability: { status: "supported" }
                        }
                    ]
                }
            }
        ]
    }
};

/**
The provider-level reconciliation the Runtime reports on the providers read.

These fixtures exercise the role controls, so the provider's own view is a
fixed converged state: the role panels carry their own per-role convergence.
*/
const providerReconciliation: ReconciliationView = {
    status: {
        convergence: "converged",
        desiredGeneration: "provider:claude",
        observedGeneration: "provider:claude",
        lastApplyAt: "2026-10-16T12:00:00.000Z",
        lastObservationAt: "2026-10-16T12:00:00.000Z",
        lastError: null,
        explanation: "Converged."
    },
    history: []
};

const mockClaudeProvider: ControlApiProviderRecord = {
    id: "claude",
    links: { usage: null, documentation: null },
    route: null,
    credential: { envKey: "ANTHROPIC_API_KEY", configured: true },
    disabled: false,
    agentLimits: null,
    unsettledAgentTurns: 0,
    agentModels: [],
    models: [{ tier: "smart", model: "sonnet" }],
    priorities: [],
    orchestratorReasoningEffort: null,
    health: null,
    reconciliation: providerReconciliation,
    roles: {
        orchestrator: {
            priority: "disabled",
            model: "sonnet",
            reasoningEffort: "low",
            effectiveReasoningEffort: "low",
            reasoningEffortInForce: true,
            supportedReasoningLevels: ["low", "medium", "high"],
            mutable: true,
            convergence: {
                convergence: "converged",
                desiredGeneration: "orchestrator:enabled=false",
                observedGeneration: "orchestrator:enabled=false",
                lastApplyAt: null,
                lastObservationAt: null,
                lastError: null,
                explanation: ""
            }
        },
        subagent: {
            priority: 2,
            model: "sonnet",
            reasoningEffort: "high",
            effectiveReasoningEffort: "high",
            reasoningEffortInForce: true,
            supportedReasoningLevels: ["low", "medium", "high"],
            mutable: true,
            convergence: {
                convergence: "converged",
                desiredGeneration: "subagent:enabled=true",
                observedGeneration: "subagent:enabled=true",
                lastApplyAt: null,
                lastObservationAt: null,
                lastError: null,
                explanation: ""
            }
        }
    }
};

const mockAgyProvider: ControlApiProviderRecord = {
    id: "antigravity-gemini",
    links: { usage: null, documentation: null },
    route: null,
    credential: { envKey: null, configured: true },
    disabled: false,
    agentLimits: null,
    unsettledAgentTurns: 0,
    agentModels: [],
    models: [{ tier: "default", model: "gemini-3.8-flash-high" }],
    priorities: [],
    orchestratorReasoningEffort: null,
    health: null,
    reconciliation: providerReconciliation,
    roles: {
        orchestrator: {
            priority: 1,
            model: null,
            mutable: true,
            convergence: {
                convergence: "converged",
                desiredGeneration: "orchestrator:enabled=true",
                observedGeneration: "orchestrator:enabled=true",
                lastApplyAt: null,
                lastObservationAt: null,
                lastError: null,
                explanation: ""
            }
        },
        subagent: {
            priority: 1,
            model: "gemini-3.8-flash-high",
            effectiveReasoningEffort: "high",
            mutable: true,
            convergence: {
                convergence: "converged",
                desiredGeneration: "subagent:enabled=true",
                observedGeneration: "subagent:enabled=true",
                lastApplyAt: null,
                lastObservationAt: null,
                lastError: null,
                explanation: ""
            }
        }
    }
};

test("ProviderRoleControls renders reasoning effort dropdown when supported", () => {
    const markup = renderToStaticMarkup(
        React.createElement(ProviderRoleControls, {
            subagentLayout: "hierarchical",
            provider: mockClaudeProvider,
            modelDiscovery: mockDiscovery,
            returnTo: "/providers"
        })
    );

    // subagent role has sonnet with ["low", "medium", "high"], reasoningEffort="high"
    assert.match(markup, /data-role-effort="subagent"/);
    assert.match(markup, /id="select-effort-claude-subagent"/);
    assert.match(markup, /<option value="high" selected=""/);
    assert.match(markup, /<option value="">Default<\/option>/);
    assert.match(markup, /<option value="low">Low<\/option>/);
    assert.match(markup, /<option value="medium">Medium<\/option>/);
    assert.match(markup, /<option value="high">High<\/option>/);
});

test("ProviderRoleControls renders placeholder when model does not support reasoning levels", () => {
    const markup = renderToStaticMarkup(
        React.createElement(ProviderRoleControls, {
            subagentLayout: "hierarchical",
            provider: mockAgyProvider,
            modelDiscovery: mockDiscovery,
            returnTo: "/providers"
        })
    );

    // antigravity orchestrator role has model=null (Auto) and no supported levels
    assert.match(markup, /data-role-effort-placeholder="antigravity-gemini-orchestrator"/);
    assert.ok(markup.includes(">Auto</span>"));

    // An explicit model whose reasoning levels are unobserved still renders Unknown.
    const unobservedModelMarkup = renderToStaticMarkup(
        React.createElement(ProviderRoleControls, {
            subagentLayout: "hierarchical",
            provider: {
                ...mockAgyProvider,
                roles: {
                    ...mockAgyProvider.roles,
                    orchestrator: {
                        ...mockAgyProvider.roles.orchestrator,
                        model: "gemini-unobserved"
                    }
                }
            },
            modelDiscovery: mockDiscovery,
            returnTo: "/providers"
        })
    );
    assert.ok(unobservedModelMarkup.includes(`>${NOT_OBSERVED_LABEL}</span>`));
});

test("ProviderRoleControls renders fixed indicator for Antigravity model slug suffix", () => {
    const markup = renderToStaticMarkup(
        React.createElement(ProviderRoleControls, {
            subagentLayout: "hierarchical",
            provider: mockAgyProvider,
            modelDiscovery: mockDiscovery,
            returnTo: "/providers"
        })
    );

    // antigravity subagent role has gemini-3.8-flash-high
    assert.match(markup, /data-role-effort-fixed="antigravity-gemini-subagent"/);
    assert.match(markup, />high<\/span>/);
});

test("ProviderRoleControls carries preserved reasoningEffort hidden input when role is disabled", () => {
    const markup = renderToStaticMarkup(
        React.createElement(ProviderRoleControls, {
            subagentLayout: "hierarchical",
            provider: mockClaudeProvider,
            modelDiscovery: mockDiscovery,
            returnTo: "/providers"
        })
    );

    // orchestrator role is disabled
    assert.match(markup, /name="reasoningEffort" value="low"/);
    assert.match(markup, /title="This role is set to Disabled\. Choose a priority to change its reasoning effort\."/);
    assert.match(
        markup,
        /id="select-model-claude-orchestrator-reason"[^>]*data-select-disabled-reason="role-model-claude-orchestrator"[^>]*>This role is set to Disabled\. Choose a priority to change its model or reasoning effort\.</u
    );
});

test("unavailable model discovery explains disabled model controls in either layout", () => {
    const modelDiscovery = {
        status: "unavailable",
        message: "The Runtime provider listing is unavailable."
    } as const;
    const reason = "Which models this provider offers is unknown. Existing assignments are preserved. The Runtime provider listing is unavailable.";

    for (const subagentLayout of ["rows", "hierarchical"] as const) {
        const markup = renderToStaticMarkup(
            React.createElement(ProviderRoleControls, {
                subagentLayout,
                provider: mockClaudeProvider,
                modelDiscovery,
                returnTo: "/providers"
            })
        );
        const form = roleForm(markup, "subagent");

        assert.match(form, /<select[^>]*id="select-priority-claude-subagent"[^>]*>/u);
        assert.doesNotMatch(form, /<select[^>]*id="select-priority-claude-subagent"[^>]*disabled=""/u);
        if (subagentLayout === "rows") {
            assert.match(form, /data-role-model="subagent"/u);
            assert.match(form, /<select[^>]*id="select-model-claude-subagent"[^>]*disabled=""/u);
            assert.match(form, /id="select-model-claude-subagent-reason"[^>]*data-select-disabled-reason="role-model-claude-subagent"[^>]*>/u);
        } else {
            assert.match(form, /id="select-model-claude-subagent"[^>]*aria-disabled="true"/u);
            assert.match(form, /data-hierarchical-disabled-reason="select-model-claude-subagent"/u);
        }
        assert.ok(form.includes(reason), "The " + subagentLayout + " layout visibly explains the unavailable model");
    }
});
type RoleAssignment = ControlApiProviderRecord["roles"]["orchestrator"];

/**
An assignment as the Runtime reports it when no catalog describes its model.
*/
function withUnobservedLevels(assignment: RoleAssignment): RoleAssignment {
    const unobserved: { -readonly [Key in keyof RoleAssignment]: RoleAssignment[Key] } = { ...assignment };
    delete unobserved.supportedReasoningLevels;
    return unobserved;
}

/**
The Claude provider's orchestrator role as the Runtime reports it when the
role holds no model of its own.

The effort is the provider's configured orchestrator effort, and no catalog
states which efforts the model the role will run supports: the levels are
absent, which is a different fact from the empty list of a model that supports
no effort.
*/
const mockClaudeUnobservedProvider: ControlApiProviderRecord = {
    ...mockClaudeProvider,
    roles: {
        ...mockClaudeProvider.roles,
        orchestrator: {
            ...withUnobservedLevels(mockClaudeProvider.roles.orchestrator),
            priority: 1,
            model: null,
            reasoningEffort: "medium",
            effectiveReasoningEffort: "medium",
            reasoningEffortInForce: true
        }
    }
};

/**
The markup of one role's form, so an assertion can name the role it means.
*/
function roleForm(markup: string, role: string): string {
    const marker = `data-role-form="claude-${role}"`;
    const start = markup.indexOf(marker);
    assert.notEqual(start, -1, `the claude ${role} row must be rendered`);
    const next = markup.indexOf('data-role-form="', start + marker.length);
    return markup.slice(start, next === -1 ? markup.length : next);
}

test("ProviderRoleControls shows the effort in force when the supported levels are unobserved", () => {
    const markup = renderToStaticMarkup(
        React.createElement(ProviderRoleControls, {
            subagentLayout: "hierarchical",
            provider: mockClaudeUnobservedProvider,
            modelDiscovery: mockDiscovery,
            returnTo: "/providers"
        })
    );

    // The effort the role runs with is known even when the levels are not, so the
    // cell says so instead of claiming that nothing is observed.
    const form = roleForm(markup, "orchestrator");
    assert.match(form, /data-role-effort-unobserved="claude-orchestrator"/);
    assert.match(form, />medium</);
    assert.doesNotMatch(form, new RegExp(NOT_OBSERVED_LABEL, "u"));
});

test("ProviderRoleControls says a model has no effort control, and submits none for it", () => {
    const markup = renderToStaticMarkup(
        React.createElement(ProviderRoleControls, {
            subagentLayout: "hierarchical",
            provider: {
                ...mockClaudeProvider,
                roles: {
                    ...mockClaudeProvider.roles,
                    orchestrator: {
                        ...mockClaudeProvider.roles.orchestrator,
                        priority: 1,
                        model: "sonnet",
                        // Saved before the catalog stated that the model has no control.
                        reasoningEffort: "none",
                        effectiveReasoningEffort: "none",
                        supportedReasoningLevels: []
                    }
                }
            },
            modelDiscovery: mockDiscovery,
            returnTo: "/providers"
        })
    );
    const form = roleForm(markup, "orchestrator");
    assert.match(
        form,
        /title="sonnet has no reasoning-effort control\."[^>]*data-role-effort-unsupported="claude-orchestrator"[^>]*>No effort control</u
    );
    assert.doesNotMatch(form, /data-role-effort-unobserved|data-role-effort-placeholder|<select id="select-effort-/u);
    assert.doesNotMatch(form, new RegExp(NOT_OBSERVED_LABEL, "u"));
    // The Runtime refuses an effort the model does not support, which would block every other change to the row.
    assert.match(form, /name="reasoningEffort" value=""/u);
});

test("ProviderRoleControls submits no effort for a role that holds no model", () => {
    const markup = renderToStaticMarkup(
        React.createElement(ProviderRoleControls, {
            subagentLayout: "hierarchical",
            provider: mockClaudeUnobservedProvider,
            modelDiscovery: mockDiscovery,
            returnTo: "/providers"
        })
    );

    // An effort names the model it applies to, and the Runtime refuses one that
    // has no model to check it against. Submitting the inherited effort with no
    // model was what left this row unable to change anything at all.
    const form = roleForm(markup, "orchestrator");
    assert.match(form, /name="reasoningEffort" value=""/);
    assert.doesNotMatch(form, /name="reasoningEffort" value="medium"/);
});

test("every role select is submitted by the page-level listener and shows the Runtime's value", () => {
    const markup = renderToStaticMarkup(
        React.createElement(ProviderRoleControls, {
            subagentLayout: "hierarchical",
            provider: mockClaudeProvider,
            modelDiscovery: mockDiscovery,
            returnTo: "/providers"
        })
    );
    const subagent = roleForm(markup, "subagent");
    for (const control of ["priority", "effort"]) {
        const select = new RegExp(`<select id="select-${control}-claude-subagent"[^>]*data-submit-on-change="true"`, "u");
        assert.match(subagent, select, `the ${control} select submits on change`);
    }
    // The rendered selection is the Runtime's assignment for the role.
    assert.match(subagent, /<option value="high" selected="">High<\/option>/u);
    assert.doesNotMatch(subagent, /data-select-disabled-reason|data-hierarchical-disabled-reason/u);
});

test("POST /api/providers/[provider]/roles/[role] rejects non-same-origin requests", async () => {
    const request = new NextRequest("http://127.0.0.1:3000/api/providers/claude/roles/subagent", {
        method: "POST",
        headers: {
            host: "127.0.0.1:3000",
            origin: "https://evil.com"
        }
    });
    const response = await POST(request, {
        params: Promise.resolve({ provider: "claude", role: "subagent" })
    });
    assert.equal(response.status, 303);
    const location = response.headers.get("location");
    assert.ok(location?.includes("control=failed"));
});

test("POST /api/providers/[provider]/roles/[role] rejects invalid field count", async () => {
    const body = new URLSearchParams({
        provider: "claude",
        role: "subagent",
        priority: "1",
        model: "sonnet",
        reasoningEffort: "high",
        returnTo: "/providers",
        extraField: "bad"
    }).toString();

    const request = new NextRequest("http://127.0.0.1:3000/api/providers/claude/roles/subagent", {
        method: "POST",
        headers: {
            host: "127.0.0.1:3000",
            origin: "http://127.0.0.1:3000",
            "content-type": "application/x-www-form-urlencoded"
        },
        body
    });
    const response = await POST(request, {
        params: Promise.resolve({ provider: "claude", role: "subagent" })
    });
    assert.equal(response.status, 303);
    const location = response.headers.get("location");
    assert.ok(location?.includes("control=failed"));
});

/**
The refusal the operator is shown for each code the Runtime answers a
provider-role mutation with.

The Runtime states its reasons with machine-readable codes, and each asks for
a different next move, so a code the route drops on the floor leaves the
operator with a notice that says only "could not be confirmed". A code this
build does not know keeps the generic notice: the generic notice makes no
claim about the Runtime's reason, which is the only honest thing to say
about a reason this build has not read.
*/
async function refusalForCode(fetchMock: Mock<typeof fetch>, status: number, code: string): Promise<string | undefined> {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    process.env.AUTODEV_CONTROL_API_TOKEN = "p".repeat(64);
    fetchMock.mock.mockImplementation(async () => Response.json({ error: { message: "Runtime said so.", code, type: "t" } }, { status }));
    try {
        const body = new URLSearchParams({
            provider: "claude",
            role: "orchestrator",
            priority: "1",
            model: "sonnet",
            reasoningEffort: "medium",
            returnTo: "/providers"
        }).toString();
        const request = new NextRequest("http://127.0.0.1:3000/api/providers/claude/roles/orchestrator", {
            method: "POST",
            headers: {
                host: "127.0.0.1:3000",
                origin: "http://127.0.0.1:3000",
                "sec-fetch-site": "same-origin",
                "content-type": "application/x-www-form-urlencoded"
            },
            body
        });
        const response = await POST(request, {
            params: Promise.resolve({ provider: "claude", role: "orchestrator" })
        });
        const location = response.headers.get("location") ?? "";
        return readControlRefusal(new URL(location, "http://127.0.0.1:3000").searchParams.get("refusal") ?? undefined);
    } finally {
        if (previousToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
    }
}

test("each Runtime code reaches the refusal that describes it", async (t) => {
    const fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({}));
    const codes: readonly [number, string, ControlRefusalReason][] = [
        [400, "autodev_control_api_bad_body", "request_invalid"],
        [400, "autodev_control_api_invalid_body", "request_invalid"],
        [404, "autodev_control_api_unknown_provider", "not_found"],
        [403, "autodev_control_api_viewer_forbidden", "forbidden"],
        [500, "autodev_control_api_persistence_failed", "operation_failed"]
    ];

    for (const [status, code, expected] of codes) {
        assert.equal(await refusalForCode(fetchMock, status, code), expected, `${code} (${status}) was reported as the wrong reason`);
    }
});

test("an unrecognised Runtime code keeps the generic notice rather than guessing", async (t) => {
    const fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({}));
    assert.equal(await refusalForCode(fetchMock, 400, "autodev_control_api_some_future_thing"), undefined);
});

/**
The rejection lines a mutation route wrote to stderr while `run` ran.

A change the Console turned away never reached the Runtime's audit, so an
operator's Disabled orchestrator role left no trace anywhere when it did
not land; these lines are that trace.
*/
async function rejectionLines(run: () => Promise<unknown>): Promise<Array<Record<string, unknown>>> {
    const written: string[] = [];
    const previousWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
        written.push(String(chunk));
        return true;
    }) as typeof process.stderr.write;
    try {
        await run();
    } finally {
        process.stderr.write = previousWrite;
    }
    return written.flatMap((chunk) =>
        chunk.split("\n").flatMap((line) => {
            if (line.length === 0) return [];
            try {
                const record = JSON.parse(line) as Record<string, unknown>;
                return record.route === "/api/providers/[provider]/roles/[role]" ? [record] : [];
            } catch {
                return [];
            }
        })
    );
}

function orchestratorRoleRequest(fields: Record<string, string>, headers: Record<string, string> = {}): NextRequest {
    return new NextRequest("http://127.0.0.1:3000/api/providers/claude/roles/orchestrator", {
        method: "POST",
        headers: {
            host: "127.0.0.1:3000",
            origin: "http://127.0.0.1:3000",
            "sec-fetch-site": "same-origin",
            "content-type": "application/x-www-form-urlencoded",
            ...headers
        },
        body: new URLSearchParams(fields).toString()
    });
}

const DISABLE_ORCHESTRATOR = {
    provider: "claude",
    role: "orchestrator",
    priority: "disabled",
    model: "claude-opus-5-5",
    reasoningEffort: "medium",
    returnTo: "/providers"
};

test("a role change the Console turns away is logged with its cause", async (t) => {
    // A rejected change must not reach any Control API, least of all the
    // Runtime this machine runs: the Console falls back to the real service
    // credential in CODEX_HOME when the variable is unset.
    const fetchMock = t.mock.method(globalThis, "fetch", async () => {
        throw new Error("a rejected change must not reach the Control API");
    });
    const parameters = {
        params: Promise.resolve({ provider: "claude", role: "orchestrator" })
    };
    const crossOrigin = await rejectionLines(() =>
        POST(
            orchestratorRoleRequest(DISABLE_ORCHESTRATOR, {
                origin: "http://evil.example"
            }),
            parameters
        )
    );
    assert.equal(crossOrigin.length, 1);
    assert.equal(crossOrigin[0]!.route, "/api/providers/[provider]/roles/[role]");
    assert.equal(crossOrigin[0]!.cause, "cross_origin");

    const { model: _dropped, ...withoutModel } = DISABLE_ORCHESTRATOR;
    const missingField = await rejectionLines(() => POST(orchestratorRoleRequest(withoutModel), parameters));
    assert.deepEqual(
        missingField.map(({ cause, resource }) => ({ cause, resource })),
        [
            {
                cause: "invalid_fields",
                resource: "providers/claude/roles/orchestrator"
            }
        ]
    );
    // Codes and the resource only: no submitted value is echoed into the log.
    assert.doesNotMatch(JSON.stringify(missingField), /claude-opus-5-5|disabled/u);

    // No credential anywhere: neither the variable nor the secret file the
    // Console falls back to. A fetch that is reached anyway fails the test
    // rather than writing to whatever Runtime this machine runs.
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const previousSecretFile = process.env.AUTODEV_OPENLIT_SECRET_FILE;
    delete process.env.AUTODEV_CONTROL_API_TOKEN;
    process.env.AUTODEV_OPENLIT_SECRET_FILE = "/nonexistent/autodev-test-secrets.env";
    fetchMock.mock.mockImplementation(async () => {
        throw new Error("an unconfigured Console must not call the Control API");
    });
    try {
        const unconfigured = await rejectionLines(() => POST(orchestratorRoleRequest(DISABLE_ORCHESTRATOR), parameters));
        assert.equal(unconfigured[0]?.cause, "control_api_unconfigured");
    } finally {
        if (previousToken !== undefined) process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
        if (previousSecretFile === undefined) delete process.env.AUTODEV_OPENLIT_SECRET_FILE;
        else process.env.AUTODEV_OPENLIT_SECRET_FILE = previousSecretFile;
    }
});

test("a role change the Runtime refuses is logged with its status and code", async (t) => {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    process.env.AUTODEV_CONTROL_API_TOKEN = "p".repeat(64);
    t.mock.method(globalThis, "fetch", async () =>
        Response.json(
            {
                error: {
                    message: "no",
                    code: "autodev_control_api_invalid_body",
                    type: "t"
                }
            },
            { status: 400 }
        )
    );
    try {
        const lines = await rejectionLines(() =>
            POST(orchestratorRoleRequest(DISABLE_ORCHESTRATOR), {
                params: Promise.resolve({ provider: "claude", role: "orchestrator" })
            })
        );
        assert.deepEqual(
            lines.map(({ cause, status, code }) => ({ cause, status, code })),
            [
                {
                    cause: "runtime_rejected",
                    status: 400,
                    code: "autodev_control_api_invalid_body"
                }
            ]
        );
    } finally {
        if (previousToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
    }
});

test("the closed Subagent model defers its levels but preserves their native forms", () => {
    const html = renderToStaticMarkup(
        React.createElement(ProviderRoleControls, {
            subagentLayout: "hierarchical",
            provider: {
                ...mockClaudeProvider,
                agentModels: [
                    {
                        role: "explorer",
                        tier: "default",
                        model: "sonnet",
                        tierModel: "opus"
                    },
                    { role: "smart", tier: "smart", model: null, tierModel: "opus" }
                ]
            },
            modelDiscovery: mockDiscovery,
            returnTo: "/providers/claude"
        })
    );
    // The closed control names the Subagent model and how many roles have
    // their own, in the shared select chrome.
    assert.match(html, /<span id="select-model-claude-subagent" title="sonnet \+1"[^>]*appearance-none/u);
    // The closed menu keeps its target data out of the initial DOM. The
    // browser acceptance opens the control and checks the levels and choices.
    assert.match(html, /aria-expanded="false"/u);
    assert.doesNotMatch(html, /data-hierarchical-level=/u);
    assert.doesNotMatch(html, /<button[^>]+form="select-model-claude-subagent-/u);
    // Each level's native form is still rendered outside the role's form, ready
    // for the lazily mounted option buttons to target when opened.
    const roleFormStart = html.indexOf('data-role-form="claude-subagent"');
    for (const [level, action] of [
        ["subagent", "/api/providers/claude/roles/subagent"],
        ["explorer", "/api/providers/claude/agents/explorer"],
        ["smart", "/api/providers/claude/agents/smart"]
    ] as const) {
        const formAt = html.indexOf(`id="select-model-claude-subagent-${level}-form"`);
        assert.ok(formAt !== -1 && formAt < roleFormStart, level);
        assert.match(html.slice(formAt), new RegExp(`^[^>]*action="${action.replaceAll("/", String.raw`\/`)}"`, "u"));
        assert.match(html.slice(formAt), /<input type="hidden" name="provider" value="claude"\/>/u);
    }
    // The role's own form still carries the current model for its other fields.
    assert.match(html.slice(roleFormStart), /<input type="hidden" name="model" value="sonnet"\/>/u);
});

test("the rows layout gives each agent role its own model row under Subagent", () => {
    const html = renderToStaticMarkup(
        React.createElement(ProviderRoleControls, {
            subagentLayout: "rows",
            provider: {
                ...mockClaudeProvider,
                agentModels: [
                    {
                        role: "explorer",
                        tier: "default",
                        model: "sonnet",
                        tierModel: "opus"
                    },
                    { role: "smart", tier: "smart", model: null, tierModel: "opus" }
                ]
            },
            modelDiscovery: mockDiscovery,
            returnTo: "/providers/claude"
        })
    );
    // No hierarchical select: Subagent's model is a plain select in its form.
    assert.doesNotMatch(html, /data-hierarchical-/u);
    const subagentForm = html.indexOf('data-role-form="claude-subagent"');
    const explorerForm = html.indexOf('data-agent-model-form="claude-explorer"');
    const smartForm = html.indexOf('data-agent-model-form="claude-smart"');
    assert.ok(subagentForm !== -1 && subagentForm < explorerForm);
    assert.ok(explorerForm < smartForm);
    assert.match(html.slice(subagentForm, explorerForm), /<select[^>]*id="select-model-claude-subagent"[^>]*name="model"/u);
    // Each agent role posts its model to its own agent route.
    for (const [role, action] of [
        ["explorer", "/api/providers/claude/agents/explorer"],
        ["smart", "/api/providers/claude/agents/smart"]
    ] as const) {
        const formAt = html.lastIndexOf("<form", html.indexOf(`data-agent-model-form="claude-${role}"`));
        assert.match(html.slice(formAt), new RegExp(`^<form[^>]*action="${action.replaceAll("/", String.raw`\/`)}"`, "u"));
        assert.match(html, new RegExp(`<input type="hidden" name="role" value="${role}"/>`, "u"));
    }
    // The explorer's own model is selected; smart's Auto names its tier model.
    assert.match(html, /id="select-agent-model-claude-explorer"[\s\S]*?<option value="sonnet" selected="">/u);
    assert.match(html, /id="select-agent-model-claude-smart"[\s\S]*?<option value="" selected="">Auto \(opus\)<\/option>/u);
});

test("the rows layout blocks agent model rows while the Subagent role is disabled", () => {
    const html = renderToStaticMarkup(
        React.createElement(ProviderRoleControls, {
            subagentLayout: "rows",
            provider: {
                ...mockClaudeProvider,
                roles: {
                    ...mockClaudeProvider.roles,
                    subagent: {
                        ...mockClaudeProvider.roles.subagent,
                        priority: "disabled"
                    }
                },
                agentModels: [
                    {
                        role: "explorer",
                        tier: "default",
                        model: "sonnet",
                        tierModel: null
                    }
                ]
            },
            modelDiscovery: mockDiscovery,
            returnTo: "/providers/claude"
        })
    );
    assert.match(html, /<select[^>]*id="select-agent-model-claude-explorer"[^>]*disabled=""/u);
    // The route requires `model`, so the blocked row still carries its choice.
    const formAt = html.indexOf('data-agent-model-form="claude-explorer"');
    assert.match(html.slice(formAt), /<input type="hidden" name="model" value="sonnet"\/>/u);
});

test("a disabled provider keeps its Subagent models but does not offer to change them", () => {
    const html = renderToStaticMarkup(
        React.createElement(ProviderRoleControls, {
            subagentLayout: "hierarchical",
            provider: {
                ...mockClaudeProvider,
                disabled: true,
                roles: {
                    ...mockClaudeProvider.roles,
                    subagent: { ...mockClaudeProvider.roles.subagent, mutable: false }
                },
                agentModels: [
                    {
                        role: "explorer",
                        tier: "default",
                        model: "sonnet",
                        tierModel: null
                    }
                ]
            },
            modelDiscovery: mockDiscovery,
            returnTo: "/providers/claude"
        })
    );
    assert.match(html, /id="select-model-claude-subagent" role="button" aria-disabled="true"/u);
    assert.doesNotMatch(html, /data-hierarchical-form=/u);
});

function agentModelRequest(fields: Record<string, string>): NextRequest {
    return new NextRequest("http://127.0.0.1:3000/api/providers/claude/agents/explorer", {
        method: "POST",
        headers: {
            host: "127.0.0.1:3000",
            origin: "http://127.0.0.1:3000",
            "sec-fetch-site": "same-origin",
            "content-type": "application/x-www-form-urlencoded"
        },
        body: new URLSearchParams(fields).toString()
    });
}

test("POST /api/providers/[provider]/agents/[role] refuses forms it did not render", async () => {
    const parameters = {
        params: Promise.resolve({ provider: "claude", role: "explorer" })
    };
    const valid = {
        provider: "claude",
        role: "explorer",
        model: "sonnet",
        returnTo: "/providers/claude"
    };
    for (const fields of [
        { ...valid, extra: "x" },
        { ...valid, role: "worker" },
        { provider: "claude", role: "explorer", returnTo: "/providers/claude" }
    ]) {
        const response = await postAgentModel(agentModelRequest(fields), parameters);
        assert.equal(response.status, 303);
        assert.match(response.headers.get("location") ?? "", /control=failed/u);
    }
    const crossOrigin = new NextRequest("http://127.0.0.1:3000/api/providers/claude/agents/explorer", {
        method: "POST",
        headers: { host: "127.0.0.1:3000", origin: "https://evil.com" }
    });
    const refused = await postAgentModel(crossOrigin, parameters);
    assert.match(refused.headers.get("location") ?? "", /control=failed/u);
});

test("ProviderRoleControls renders Auto for unset priority and Auto effort placeholder when model is Auto", () => {
    const html = renderToStaticMarkup(
        React.createElement(ProviderRoleControls, {
            subagentLayout: "hierarchical",
            provider: {
                ...mockClaudeProvider,
                roles: {
                    ...mockClaudeProvider.roles,
                    subagent: {
                        ...withUnobservedLevels(mockClaudeProvider.roles.subagent),
                        priority: "auto",
                        model: null,
                        reasoningEffort: null,
                        effectiveReasoningEffort: null
                    }
                }
            },
            modelDiscovery: mockDiscovery,
            returnTo: "/providers"
        })
    );
    const form = roleForm(html, "subagent");
    assert.match(form, /<option value="auto" selected="">Auto<\/option>/u);
    assert.match(form, /data-role-effort-placeholder="claude-subagent"[^>]*>Auto<\/span>/u);
});

test("POST /api/providers/[provider]/roles/[role] calls update-provider-routing with the canonical role body", async () => {
    const previousFetch = fetch;
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    process.env.AUTODEV_CONTROL_API_TOKEN = "p".repeat(64);
    const capturedRequests: { readonly url: string; readonly method: string; readonly body: Record<string, unknown> }[] = [];
    Reflect.set(globalThis, "fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        capturedRequests.push({
            url: request.url,
            method: request.method,
            body: (await request.clone().json()) as Record<string, unknown>
        });
        return Response.json({
            ok: true,
            data: {
                schema: "autodev-control-provider-role-v3",
                provider: "claude",
                role: "subagent",
                priority: "auto",
                model: null,
                reasoningEffort: null,
                effectiveReasoningEffort: null,
                reasoningEffortInForce: true,
                previous: null,
                actor: "operator",
                reconciliation: providerReconciliation
            }
        });
    }) as typeof fetch);
    try {
        const request = new NextRequest("http://127.0.0.1:3000/api/providers/claude/roles/subagent", {
            method: "POST",
            headers: {
                host: "127.0.0.1:3000",
                origin: "http://127.0.0.1:3000",
                "sec-fetch-site": "same-origin",
                "content-type": "application/x-www-form-urlencoded"
            },
            body: new URLSearchParams({
                provider: "claude",
                role: "subagent",
                priority: "auto",
                model: "",
                reasoningEffort: "high",
                returnTo: "/providers"
            }).toString()
        });
        const response = await POST(request, {
            params: Promise.resolve({ provider: "claude", role: "subagent" })
        });
        assert.equal(response.status, 303);
        assert.equal(response.headers.get("location"), "/providers");
        const [capturedRequest] = capturedRequests;
        assert.ok(capturedRequest);
        assert.equal(new URL(capturedRequest.url).pathname.endsWith("/control/operations/update-provider-routing"), true);
        assert.equal(capturedRequest.method, "PATCH");
        assert.deepEqual(capturedRequest.body, {
            provider: "claude",
            scope: "subagent",
            priority: "auto",
            model: null,
            reasoningEffort: null
        });
    } finally {
        Reflect.set(globalThis, "fetch", previousFetch);
        if (previousToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
    }
});

test("POST /api/providers/[provider]/agents/[role] calls update-provider-routing with a named-agent model body", async () => {
    const previousFetch = fetch;
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    process.env.AUTODEV_CONTROL_API_TOKEN = "p".repeat(64);
    const capturedRequests: { readonly url: string; readonly method: string; readonly body: Record<string, unknown> }[] = [];
    Reflect.set(globalThis, "fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        capturedRequests.push({
            url: request.url,
            method: request.method,
            body: (await request.clone().json()) as Record<string, unknown>
        });
        return Response.json({
            ok: true,
            data: {
                schema: "autodev-control-provider-agent-model-v1",
                provider: "claude",
                role: "explorer",
                model: "sonnet",
                previous: null,
                actor: "operator",
                reconciliation: providerReconciliation
            }
        });
    }) as typeof fetch);
    try {
        const response = await postAgentModel(
            agentModelRequest({ provider: "claude", role: "explorer", model: "sonnet", returnTo: "/providers/claude" }),
            { params: Promise.resolve({ provider: "claude", role: "explorer" }) }
        );
        assert.equal(response.status, 303);
        assert.equal(response.headers.get("location"), "/providers/claude");
        const [capturedRequest] = capturedRequests;
        assert.ok(capturedRequest);
        assert.equal(new URL(capturedRequest.url).pathname.endsWith("/control/operations/update-provider-routing"), true);
        assert.equal(capturedRequest.method, "PATCH");
        assert.deepEqual(capturedRequest.body, { provider: "claude", agentRole: "explorer", model: "sonnet" });
    } finally {
        Reflect.set(globalThis, "fetch", previousFetch);
        if (previousToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
    }
});

test("POST /api/providers/[provider] calls update-provider-routing with provider enablement", async () => {
    const previousFetch = fetch;
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    process.env.AUTODEV_CONTROL_API_TOKEN = "p".repeat(64);
    const capturedRequests: { readonly url: string; readonly method: string; readonly body: Record<string, unknown> }[] = [];
    Reflect.set(globalThis, "fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        capturedRequests.push({
            url: request.url,
            method: request.method,
            body: (await request.clone().json()) as Record<string, unknown>
        });
        return Response.json({
            ok: true,
            data: {
                schema: "autodev-control-provider-enabled-v1",
                provider: "claude",
                disabled: true,
                previous: false,
                actor: "operator",
                reconciliation: providerReconciliation
            }
        });
    }) as typeof fetch);
    try {
        const request = new NextRequest("http://127.0.0.1:3000/api/providers/claude", {
            method: "POST",
            headers: {
                host: "127.0.0.1:3000",
                origin: "http://127.0.0.1:3000",
                "sec-fetch-site": "same-origin",
                "content-type": "application/x-www-form-urlencoded"
            },
            body: new URLSearchParams({ provider: "claude", disabled: "true", returnTo: "/providers" }).toString()
        });
        const response = await postProviderEnabled(request, { params: Promise.resolve({ provider: "claude" }) });
        assert.equal(response.status, 303);
        assert.equal(response.headers.get("location"), "/providers");
        const [capturedRequest] = capturedRequests;
        assert.ok(capturedRequest);
        assert.equal(new URL(capturedRequest.url).pathname.endsWith("/control/operations/update-provider-routing"), true);
        assert.equal(capturedRequest.method, "PATCH");
        assert.deepEqual(capturedRequest.body, { provider: "claude", enabled: false });
    } finally {
        Reflect.set(globalThis, "fetch", previousFetch);
        if (previousToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
    }
});

test("POST /api/providers/[provider]/roles/[role] validates the submitted priority through the Core schema", async () => {
    // The form carries priorities as strings, and Core's schema decides which
    // of them is a priority. The wire is unchanged: the numeric bands travel
    // as numbers and the named bands as their names, and a value the schema
    // does not accept never reaches the Runtime.
    const previousFetch = fetch;
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    process.env.AUTODEV_CONTROL_API_TOKEN = "p".repeat(64);
    const capturedRequests: { readonly body: Record<string, unknown> }[] = [];
    Reflect.set(globalThis, "fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        capturedRequests.push({ body: (await request.clone().json()) as Record<string, unknown> });
        return Response.json({
            ok: true,
            data: {
                schema: "autodev-control-provider-role-v3",
                provider: "claude",
                role: "orchestrator",
                priority: "auto",
                model: null,
                reasoningEffort: null,
                effectiveReasoningEffort: null,
                reasoningEffortInForce: true,
                previous: null,
                actor: "operator",
                reconciliation: providerReconciliation
            }
        });
    }) as typeof fetch);
    const parameters = { params: Promise.resolve({ provider: "claude", role: "orchestrator" }) };
    const makeRoleRequest = (priority: string): NextRequest =>
        orchestratorRoleRequest({ provider: "claude", role: "orchestrator", priority, model: "", returnTo: "/providers" });
    try {
        for (const [formValue, wireValue] of [
            ["auto", "auto"],
            ["1", 1],
            ["2", 2],
            ["3", 3],
            ["disabled", "disabled"]
        ] as const) {
            const response = await POST(makeRoleRequest(formValue), parameters);
            assert.equal(response.status, 303);
            assert.equal(response.headers.get("location"), "/providers");
            assert.equal(capturedRequests.length, 1, `${formValue} must make one Control API request`);
            const [capturedRequest] = capturedRequests.splice(0);
            assert.ok(capturedRequest, `${formValue} must reach the Control API`);
            assert.equal(capturedRequest.body.priority, wireValue, `${formValue} travels as ${String(wireValue)}`);
        }
        for (const formValue of ["", "0", "4", "01", "P1", "Auto", "AUTO", "disabled "]) {
            const response = await POST(makeRoleRequest(formValue), parameters);
            assert.equal(response.status, 303);
            assert.equal(capturedRequests.length, 0, `${formValue} must not reach the Control API`);
            assert.equal(response.headers.get("location"), "/providers?control=failed");
        }
    } finally {
        Reflect.set(globalThis, "fetch", previousFetch);
        if (previousToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
    }
});
