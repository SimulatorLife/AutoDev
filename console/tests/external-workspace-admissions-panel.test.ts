import assert from "node:assert/strict";
import test from "node:test";

import type { ExternalWorkspaceAdmissionsStatus } from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ExternalWorkspaceAdmissionsPanel } from "../src/features/mcps/ExternalWorkspaceAdmissionsPanel.ts";
import { fetchExternalWorkspaceAdmissions } from "../src/lib/server/control-api.ts";

const STATUS: ExternalWorkspaceAdmissionsStatus = {
    schema: "autodev-external-workspace-admissions-v1",
    revision: "a".repeat(64),
    bindings: [
        {
            bindingId: "00000000-0000-4000-8000-000000000001",
            conversationKey: "0123456789abcdef01234567",
            role: "orchestrator",
            workspace: "/Users/operator/Projects/other-repo",
            workspaceLabel: "other-repo",
            session: "sess_1234567890",
            admittedAt: "2026-12-01T09:00:00.000Z",
            expiresAt: "2026-12-01T21:00:00.000Z",
            admittedBy: "operator"
        }
    ],
    pending: [
        {
            conversationKey: "fedcba9876543210fedcba98",
            role: "orchestrator",
            firstSeenAt: "2026-12-01T09:30:00.000Z",
            lastSeenAt: "2026-12-01T09:31:00.000Z",
            expiresAt: "2026-12-01T10:01:00.000Z"
        }
    ]
};

test("external workspace admissions panel renders active bindings, pending requests, and operator controls", () => {
    const html = renderToStaticMarkup(
        React.createElement(ExternalWorkspaceAdmissionsPanel, {
            admissions: STATUS,
            roles: ["orchestrator", "reviewer"]
        })
    );
    assert.match(html, /data-external-workspace-admissions-status="1 Active binding"/u);
    assert.match(html, /0123456789abcdef01234567/u);
    assert.match(html, /\/Users\/operator\/Projects\/other-repo/u);
    assert.match(html, /fedcba9876543210fedcba98/u);
    assert.match(html, /action="\/api\/mcp-gateway\/external-workspaces"/u);
    assert.match(html, /name="rebind"/u);
    assert.match(html, /name="conversationKey" value="fedcba9876543210fedcba98"/u);
    assert.match(html, /Authorize workspace/u);
});

test("large admission collections render one bounded page while reporting full observed counts", () => {
    const binding = STATUS.bindings[0]!;
    const pending = STATUS.pending[0]!;
    const admissions: ExternalWorkspaceAdmissionsStatus = {
        ...STATUS,
        bindings: Array.from({ length: 31 }, (_, index) => ({
            ...binding,
            bindingId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
            conversationKey: index.toString(16).padStart(24, "0")
        })),
        pending: Array.from({ length: 25 }, (_, index) => ({
            ...pending,
            conversationKey: (index + 100).toString(16).padStart(24, "0")
        }))
    };
    const html = renderToStaticMarkup(
        React.createElement(ExternalWorkspaceAdmissionsPanel, {
            admissions,
            roles: ["orchestrator", "reviewer"]
        })
    );
    assert.match(html, /data-external-workspace-admissions-status="31 Active bindings"/u);
    assert.equal(html.match(/data-external-binding=/gu)?.length, 10);
    assert.equal(html.match(/data-external-pending=/gu)?.length, 10);
    assert.match(html, /1–10 of 31/u);
    assert.match(html, /1–10 of 25/u);
    assert.match(html, /href="\/mcps\?bindingOffset=10"/u);
    assert.match(html, /href="\/mcps\?pendingOffset=10"/u);

    const secondPageHtml = renderToStaticMarkup(
        React.createElement(ExternalWorkspaceAdmissionsPanel, {
            admissions,
            roles: ["orchestrator", "reviewer"],
            pageOffsets: { goalOffset: 20, bindingOffset: 10, pendingOffset: 10 }
        })
    );
    assert.match(secondPageHtml, /data-external-binding="orchestrator:00000000000000000000000a"/u);
    assert.match(secondPageHtml, /data-external-pending="orchestrator:00000000000000000000006e"/u);
    assert.match(secondPageHtml, /href="\/mcps\?goalOffset=20&amp;bindingOffset=20&amp;pendingOffset=10"/u);
    assert.match(secondPageHtml, /href="\/mcps\?goalOffset=20&amp;bindingOffset=10&amp;pendingOffset=20"/u);
});

test("external workspace admissions panel reports unavailable state honestly", () => {
    const html = renderToStaticMarkup(
        React.createElement(ExternalWorkspaceAdmissionsPanel, {
            admissions: null,
            roles: []
        })
    );
    assert.match(html, /data-external-workspace-admissions-status="Not observed"/u);
    assert.match(html, /External workspace admission state is unavailable\./u);
});

test("fetchExternalWorkspaceAdmissions validates schema and fails closed on invalid payloads", async () => {
    const config = { baseUrl: "http://127.0.0.1:4101", serviceToken: "t" };
    const ok = await fetchExternalWorkspaceAdmissions(config, {
        fetchImpl: async () => Response.json({ ok: true, data: STATUS })
    });
    assert.equal(ok.kind, "ok");

    const bad = await fetchExternalWorkspaceAdmissions(config, {
        fetchImpl: async () => Response.json({ ok: true, data: { ...STATUS, schema: "wrong-schema" } })
    });
    assert.equal(bad.kind, "invalid-response");
});
