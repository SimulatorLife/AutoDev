import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { opencliBridgePatchFileName, pinnedOpencliVersion } from "../src/cli/opencli-version.ts";

const version = pinnedOpencliVersion(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
assert.ok(version);
const patch = readFileSync(new URL("../../" + opencliBridgePatchFileName(version), import.meta.url), "utf8");

const bindingStart = patch.indexOf("+async function handleBindConversation(");
const bindingEnd = patch.indexOf("\n async function handleBind(", bindingStart);
assert.notEqual(bindingStart, -1);
assert.notEqual(bindingEnd, -1);
const bindingLines = patch.slice(bindingStart, bindingEnd).split("\n");
assert.ok(bindingLines.every((line) => line.startsWith("+")));
const bindingSource = bindingLines.map((line) => line.slice(1)).join("\n");

const proofMarker = "diff --git a/extension/src/enrollment-proof.ts b/extension/src/enrollment-proof.ts\n";
const proofPatch = patch.split(proofMarker)[1];
assert.ok(proofPatch);
const nextPatch = proofPatch.indexOf("\ndiff --git ");
const proofSourceText = nextPatch === -1 ? proofPatch : proofPatch.slice(0, nextPatch);
const proofHunk = /\n@@ -0,0 \+1,\d+ @@\n([\s\S]+)$/u.exec(proofSourceText);
assert.ok(proofHunk);
const proofSource = proofHunk[1]!
    .trimEnd()
    .split("\n")
    .map((line) => line.slice(1))
    .join("\n");
const conversationUuidStart = proofSource.indexOf("export function conversationUuid(");
const conversationUuidEnd = proofSource.indexOf("\nfunction widgetOrigin(", conversationUuidStart);
assert.notEqual(conversationUuidStart, -1);
assert.notEqual(conversationUuidEnd, -1);
const conversationUuidSource = proofSource.slice(conversationUuidStart, conversationUuidEnd).replace("export function ", "function ");

const executableSource = stripTypeScriptTypes([conversationUuidSource, bindingSource, "handleBindConversation"].join("\n"), { mode: "strip" });

const CONVERSATION_A = "6b119978-6f5c-83e8-950b-a11aa23bc2a2";
const CONVERSATION_B = "6b117da3-0000-83e8-950b-a11aa23bc2a2";
const LEASE_KEY = "autodev-goal-000000000001";
const PROOF_DIGEST = "a".repeat(64);

interface BrowserTab {
    readonly id: number;
    url: string;
    readonly windowId: number;
    readonly incognito?: boolean;
    readonly groupId?: number;
    readonly active?: boolean;
    readonly pendingUrl?: string;
}

interface EnrollmentReceipt {
    readonly digest: string;
    readonly expiresAt: number;
    readonly tabId: number;
    readonly documentId: string;
    readonly conversationId: string;
    readonly conflict: boolean;
}

interface BoundResult {
    readonly ok: boolean;
    readonly page?: string;
    readonly data?: {
        readonly url: string;
        readonly session: string;
        readonly conversationId: string;
        readonly extensionId: string;
    };
}

interface HarnessOptions {
    readonly receipt?: EnrollmentReceipt;
    readonly proofReceipts?: readonly (EnrollmentReceipt | null)[];
    readonly sessions?: readonly [string, { readonly owned?: boolean; readonly preferredTabId?: number }][];
    readonly afterResolve?: (tabId: number, tabs: Map<number, BrowserTab>) => void;
}

function conversationUrl(id: string): string {
    return "https://chatgpt.com/c/" + id;
}

function harness(initialTabs: readonly BrowserTab[], options: HarnessOptions = {}) {
    const tabs = new Map(initialTabs.map((tab) => [tab.id, { ...tab }]));
    const queryUrls: string[] = [];
    const queryKeys: string[][] = [];
    const resolvedTabIds: number[] = [];
    const sessionWrites: Array<{ readonly key: string; readonly value: Record<string, unknown> }> = [];
    const automationSessions = new Map<string, { readonly owned?: boolean; readonly preferredTabId?: number }>();
    const sessionEntries = options.sessions ?? [];
    for (const [key, lease] of sessionEntries) automationSessions.set(key, { ...lease });
    const proofReceipts = options.proofReceipts;
    let proofLookups = 0;
    let timerResets = 0;

    const chrome = {
        runtime: { id: "b".repeat(32) },
        tabs: {
            async query(query: Record<string, unknown>) {
                queryUrls.push(String(query.url ?? ""));
                queryKeys.push(Object.keys(query));
                return Array.from(tabs.values(), (tab) => ({ ...tab }));
            },
            async get(id: number) {
                const tab = tabs.get(id);
                if (!tab) throw new Error("tab not found");
                return { ...tab };
            }
        }
    };

    class CommandFailure extends Error {
        readonly code: string;

        constructor(code: string, message: string) {
            super(message);
            this.code = code;
        }
    }

    const handler = runInNewContext(executableSource, {
        chrome,
        URL,
        CommandFailure,
        getSurfaceFromKey: () => "browser",
        withLeaseMutation: async (operation: () => Promise<unknown>) => operation(),
        enrollmentProofs: {
            async lookup(digest: string) {
                proofLookups += 1;
                if (digest !== PROOF_DIGEST) return null;
                if (proofReceipts) return proofReceipts[Math.min(proofLookups - 1, proofReceipts.length - 1)] ?? null;
                return options.receipt ?? null;
            }
        },
        automationSessions,
        ownedContainers: {
            automation: { windowId: 900, groupId: null },
            managed: { windowId: 901, groupId: 42 }
        },
        interactiveGroupLedger: new Set([77]),
        identity: {
            async resolveTabId(page: string) {
                const match = /^target-(\d+)$/u.exec(page);
                return match ? Number(match[1]) : undefined;
            },
            async resolveTargetId(tabId: number) {
                resolvedTabIds.push(tabId);
                options.afterResolve?.(tabId, tabs);
                return "target-" + tabId;
            }
        },
        setLeaseSession(key: string, value: Record<string, unknown>) {
            sessionWrites.push({ key, value: structuredClone(value) });
        },
        getSessionFromKey(key: string) {
            return key;
        },
        resetWindowIdleTimer() {
            timerResets += 1;
        }
    }) as (command: Record<string, unknown>, leaseKey: string) => Promise<BoundResult>;

    return {
        invoke(command: Record<string, unknown>) {
            return handler(command, LEASE_KEY);
        },
        queryUrls,
        queryKeys,
        resolvedTabIds,
        sessionWrites,
        automationSessions,
        get proofLookups() {
            return proofLookups;
        },
        get timerResets() {
            return timerResets;
        }
    };
}

function bindByUrl(url: string): Record<string, unknown> {
    return { op: "bind", id: "request-1", url, surface: "browser", session: LEASE_KEY };
}

function rejectionCode(code: string): (error: unknown) => boolean {
    return (error: unknown) => error instanceof Error && "code" in error && error.code === code;
}

test("explicit identity selects a background page across windows and excludes protected pages", async () => {
    const h = harness(
        [
            { id: 1, url: conversationUrl(CONVERSATION_A), windowId: 20, groupId: 1, active: false },
            { id: 2, url: conversationUrl(CONVERSATION_B), windowId: 10, groupId: 2, active: true },
            { id: 3, url: conversationUrl(CONVERSATION_A), windowId: 900, groupId: 3 },
            { id: 4, url: conversationUrl(CONVERSATION_A), windowId: 40, groupId: 42 },
            { id: 5, url: conversationUrl(CONVERSATION_A), windowId: 50, groupId: 77 },
            { id: 6, url: conversationUrl(CONVERSATION_A), windowId: 60, groupId: 6 },
            { id: 7, url: conversationUrl(CONVERSATION_A), windowId: 70, incognito: true, groupId: 7 }
        ],
        { sessions: [["other-lease", { preferredTabId: 6 }]] }
    );

    const result = await h.invoke(bindByUrl(conversationUrl(CONVERSATION_A)));

    assert.equal(result.ok, true);
    assert.equal(result.page, "target-1");
    assert.equal(result.data?.conversationId, CONVERSATION_A);
    assert.equal(result.data?.url, conversationUrl(CONVERSATION_A));
    assert.deepEqual(h.queryUrls, ["https://chatgpt.com/*"]);
    assert.deepEqual(h.queryKeys, [["url"]]);
    assert.deepEqual(h.resolvedTabIds, [1]);
    assert.equal(h.sessionWrites.length, 1);
    assert.equal(h.sessionWrites[0]?.key, LEASE_KEY);
    assert.equal(h.sessionWrites[0]?.value.preferredTabId, 1);
    assert.equal(h.sessionWrites[0]?.value.windowId, 20);
    assert.equal(h.timerResets, 1, "the bridge resets its lease timer without activating the tab or window");
});

test("duplicate eligible pages are refused without creating a lease", async () => {
    const h = harness([
        { id: 1, url: conversationUrl(CONVERSATION_A), windowId: 1, active: false },
        { id: 2, url: conversationUrl(CONVERSATION_A), windowId: 2, active: false }
    ]);

    const command = bindByUrl(conversationUrl(CONVERSATION_A));
    const result = h.invoke(command);
    await assert.rejects(result, rejectionCode("bound_tab_not_found"));
    assert.deepEqual(h.resolvedTabIds, []);
    assert.equal(h.sessionWrites.length, 0);
});

test("private proof binds its exact page and refuses a changed page before creating a lease", async () => {
    const receipt: EnrollmentReceipt = {
        digest: PROOF_DIGEST,
        expiresAt: Date.now() + 60_000,
        tabId: 11,
        documentId: "document-11",
        conversationId: CONVERSATION_A,
        conflict: false
    };
    const tabs = [
        { id: 11, url: conversationUrl(CONVERSATION_A), windowId: 11, active: false },
        { id: 12, url: conversationUrl(CONVERSATION_A), windowId: 12, active: true }
    ];
    const pinned = harness(tabs, { receipt });
    const result = await pinned.invoke({ op: "bind", id: "proof", surface: "browser", session: LEASE_KEY, proofDigest: PROOF_DIGEST });

    assert.equal(result.ok, true);
    assert.equal(result.page, "target-11");
    assert.equal(result.data?.conversationId, CONVERSATION_A);
    assert.equal(pinned.proofLookups, 2, "the receipt is rechecked after resolving the page identity");
    assert.equal(pinned.sessionWrites[0]?.value.preferredTabId, 11);

    const changedReceipt = { ...receipt, documentId: "replacement-document" };
    const changedProof = harness(tabs, { receipt, proofReceipts: [receipt, changedReceipt] });
    const changedProofResult = changedProof.invoke({
        op: "bind",
        id: "proof",
        surface: "browser",
        session: LEASE_KEY,
        proofDigest: PROOF_DIGEST
    });
    await assert.rejects(changedProofResult, rejectionCode("bound_tab_mismatch"));
    assert.equal(changedProof.sessionWrites.length, 0);

    const vanishedProof = harness(tabs, { receipt, proofReceipts: [receipt, null] });
    const vanishedProofResult = vanishedProof.invoke({
        op: "bind",
        id: "proof",
        surface: "browser",
        session: LEASE_KEY,
        proofDigest: PROOF_DIGEST
    });
    await assert.rejects(vanishedProofResult, rejectionCode("bound_tab_mismatch"));
    assert.equal(vanishedProof.proofLookups, 2);
    assert.equal(vanishedProof.sessionWrites.length, 0);

    const navigated = harness([tabs[0]!], {
        afterResolve: (tabId, currentTabs) => {
            const current = currentTabs.get(tabId);
            if (current) currentTabs.set(tabId, { ...current, url: conversationUrl(CONVERSATION_B) });
        }
    });
    const navigatedCommand = bindByUrl(conversationUrl(CONVERSATION_A));
    const navigatedResult = navigated.invoke(navigatedCommand);
    await assert.rejects(navigatedResult, rejectionCode("bound_tab_mismatch"));
    assert.equal(navigated.sessionWrites.length, 0);
});
