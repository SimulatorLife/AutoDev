import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type { PermissionPolicy } from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { PermissionsView } from "../src/features/permissions/index.ts";

/**
Read-only permission-policy presentation and effective role evidence.
*/

const REVISION = "a".repeat(64);

const POLICY = {
    approvalPolicy: "never" as const,
    approvalsReviewer: "user",
    webSearch: true
};

function markup(
    overrides: {
        readonly policy?: typeof POLICY | null;
        readonly revision?: string | null;
        readonly policyStatus?: "valid" | "invalid" | "unavailable";
        readonly roleMatrices?: readonly {
            readonly role: string;
            readonly readOnly: boolean;
            readonly allowedMcpServers: readonly string[];
            readonly allowedSkills: readonly string[];
            readonly allowedMcpTools: Readonly<Record<string, readonly string[]>>;
        }[];
        readonly executionContractObserved?: boolean;
        readonly applied?: PermissionPolicy | null;
        readonly grantQuery?: string;
    } = {}
): string {
    return renderToStaticMarkup(
        React.createElement(PermissionsView, {
            policy: overrides.policy === undefined ? POLICY : overrides.policy,
            policyStatus: overrides.policyStatus ?? "valid",
            policyReason:
                overrides.policyStatus === undefined || overrides.policyStatus === "valid"
                    ? null
                    : "The canonical permission policy could not be read.",
            revision: overrides.revision === undefined ? REVISION : overrides.revision,
            applied: overrides.applied ?? null,
            grantQuery: overrides.grantQuery,
            appliedSource: "/tmp/codex/config.toml",
            executionContractObserved: overrides.executionContractObserved ?? true,
            roleMatrices: overrides.roleMatrices ?? [
                {
                    role: "orchestrator",
                    readOnly: false,
                    allowedMcpServers: ["lsp"],
                    allowedSkills: [],
                    allowedMcpTools: {}
                }
            ],
            sourceText: null
        })
    );
}

test("the policy renders repository values without a mutation control", () => {
    const rendered = markup();
    assert.match(rendered, />never</u);
    assert.match(rendered, />user</u);
    assert.match(rendered, />Enabled</u);
    assert.doesNotMatch(rendered, /method="POST"|<select|<textarea|name="expectedRevision"|action="\/api\/permissions"/iu);
});

test("an unreadable policy is not a fabricated default or disabled editor", () => {
    const rendered = markup({
        policy: null,
        revision: null,
        policyStatus: "unavailable"
    });
    assert.match(rendered, /The canonical permission policy could not be read\./u);
    assert.match(rendered, /Unknown/u);
    assert.doesNotMatch(rendered, /method="POST"|<select|<textarea|>never</iu);
});

test("a role's access level is rendered from its readOnly flag", () => {
    const readOnlyMarkup = markup({
        roleMatrices: [
            {
                role: "explorer",
                readOnly: true,
                allowedMcpServers: [],
                allowedSkills: [],
                allowedMcpTools: {}
            }
        ]
    });
    assert.match(readOnlyMarkup, /data-permission-access="read-only"/u);
    assert.match(readOnlyMarkup, /Read-only/u);

    const readWriteMarkup = markup();
    assert.match(readWriteMarkup, /data-permission-access="read-write"/u);
    assert.match(readWriteMarkup, /Read \/ Write/u);
});

test("an applied policy nobody read is not observed rather than pending or converged", () => {
    const rendered = markup();
    assert.match(rendered, /Applied State/u);
    assert.match(rendered, /\/tmp\/codex\/config\.toml was not read/u);
    assert.doesNotMatch(rendered, />Settings differ<|>Up to date<|data-policy-difference/u);
    assert.match(rendered, /Canonical Source/u);
});

test("a pending policy names each field that differs and its applied value", () => {
    const rendered = markup({ applied: { ...POLICY, approvalPolicy: "on-request", webSearch: false } });
    assert.match(rendered, />Pending</u);
    assert.match(rendered, /Not applied yet: approval policy, web search/u);
    assert.match(rendered, /data-policy-difference="approvalPolicy">Applied now: on-request</u);
    assert.match(rendered, /data-policy-difference="webSearch">Applied now: Disabled</u);
    assert.doesNotMatch(rendered, /data-policy-difference="approvalsReviewer"/u);

    const same = markup({ applied: POLICY });
    assert.match(same, />Converged</u);
    assert.doesNotMatch(same, /data-policy-difference/u);
});

const GRANTED_ROLES = [
    {
        role: "worker",
        readOnly: false,
        allowedMcpServers: ["lsp", "commands", "filesystem"],
        allowedSkills: ["code-review"],
        allowedMcpTools: { lsp: ["lsp_hover", "lsp_rename"], commands: ["*"] }
    },
    { role: "explorer", readOnly: true, allowedMcpServers: ["docs"], allowedSkills: [], allowedMcpTools: { docs: [] } },
    { role: "default", readOnly: true, allowedMcpServers: [], allowedSkills: [], allowedMcpTools: {} }
];

test("the matrix counts named tools and never counts a wildcard as one", () => {
    const rendered = markup({ roleMatrices: GRANTED_ROLES });
    assert.match(rendered, /3 servers · All tools on 1 server, 2 tools on others · 1 skill/u);
    assert.match(rendered, /1 server · 0 tools · 0 skills/u);
    assert.doesNotMatch(rendered, />\*</u);
    assert.match(rendered, />All tools</u);
    // Three states that must not look alike: every tool, none, and not recorded.
    assert.match(rendered, /No tools on this server/u);
    assert.match(rendered, /No tool grant recorded/u);
    // Roles open one at a time, and a role that holds nothing has nothing to open.
    assert.doesNotMatch(rendered, /<details[^>]* open/u);
    assert.doesNotMatch(rendered, /data-role-grants="default"/u);
});

test("a grant search opens the roles it matched and keeps servers that grant every tool", () => {
    const rendered = markup({ roleMatrices: GRANTED_ROLES, grantQuery: "HOVER" });
    assert.match(rendered, /<details[^>]*data-role-grants="worker"[^>]* open/u);
    assert.match(rendered, /lsp_hover/u);
    assert.doesNotMatch(rendered, /lsp_rename/u);
    // The role holds a skill the search did not match, so the page must not say it holds none.
    assert.doesNotMatch(rendered, /No skills/u);
    assert.match(rendered, /data-tool-server="commands"/u);
    assert.doesNotMatch(rendered, /data-role-grants="explorer"/u);

    const none = markup({ roleMatrices: GRANTED_ROLES.slice(1), grantQuery: "hover" });
    assert.match(none, /No recorded grant matches this search\./u);
});

test("the Permissions page reaches the feature through its entrypoint", () => {
    const callers = [new URL("../app/permissions/page.tsx", import.meta.url)];
    for (const caller of callers) {
        const source = readFileSync(caller, "utf8");
        assert.match(
            source,
            /from\s+["'][^"']*src\/features\/permissions\/index\.ts["']/u,
            caller.pathname + " must import Permissions through its entrypoint"
        );
        assert.doesNotMatch(
            source,
            /from\s+["'][^"']*src\/features\/permissions\/(?!index\.ts)["']/u,
            caller.pathname + " must not reach past the entrypoint into Permissions modules"
        );
    }
});
