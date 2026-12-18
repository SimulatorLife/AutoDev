import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { opencliBridgePatchFileName, pinnedOpencliVersion } from "../src/cli/opencli-version.ts";

// Test the actual extension module from the pinned, self-contained upstream
// patch, not a reimplementation of its proof receipt rules.
const version = pinnedOpencliVersion(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
assert.ok(version);
const patch = readFileSync(new URL(`../../${opencliBridgePatchFileName(version)}`, import.meta.url), "utf8");
const marker = "diff --git a/extension/src/enrollment-proof.ts b/extension/src/enrollment-proof.ts\n";
const modulePatch = patch.split(marker)[1];
assert.ok(modulePatch);
const nextPatch = modulePatch.indexOf("\ndiff --git ");
const sourceHunk = /\n@@ -0,0 \+1,(\d+) @@\n([\s\S]+)$/u.exec(nextPatch === -1 ? modulePatch : modulePatch.slice(0, nextPatch));
assert.ok(sourceHunk);
const sourceLines = sourceHunk[2]!.trimEnd().split("\n");
assert.ok(sourceLines.every((line) => line.startsWith("+")));
assert.equal(sourceLines.length, Number(sourceHunk[1]));
const source = sourceLines.map((line) => line.slice(1)).join("\n");

const A = "6b119978-6f5c-83e8-950b-a11aa23bc2a2";
const B = "6b117da3-0000-83e8-950b-a11aa23bc2a2";
const WIDGET = "https://mcp-endpoint-1234567890abcdef1234567890abcdef.web-sandbox.oaiusercontent.com";
const T0 = Date.parse("2026-12-09T12:00:00.000Z");
const KEY = "autodev_enrollment_proofs_v1";

interface Receipt {
    digest: string;
    expiresAt: number;
    tabId: number;
    documentId: string;
    conversationId: string;
    conflict: boolean;
}
interface Tab {
    id: number;
    url: string;
    incognito: boolean;
}
interface Frame {
    url: string;
    documentId: string;
    documentLifecycle: "active" | "cached";
    parentFrameId: number;
    parentDocumentId?: string;
}
interface Sender {
    tab: Tab;
    url: string;
    origin: string;
    frameId: number;
    documentId: string;
    documentLifecycle: string;
    id?: string;
}
interface Receiver {
    receive(message: unknown, sender: Sender): Promise<boolean>;
    lookup(digest: string): Promise<Receipt | null>;
}

function fixture() {
    const tabs = new Map<number, Tab>();
    const frames = new Map<string, Frame>();
    const storage: Record<string, unknown> = {};
    const clock = { now: T0 };
    const unavailable = new Set<number>();
    const chrome = {
        tabs: {
            async get(id: number) {
                if (unavailable.has(id) || !tabs.has(id)) throw new Error("tab unavailable");
                return structuredClone(tabs.get(id));
            },
            async query() {
                return Array.from(tabs.values(), (tab) => structuredClone(tab));
            }
        },
        webNavigation: {
            async getFrame(input: { tabId: number; frameId: number; documentId?: string }) {
                const frame = frames.get(`${input.tabId}:${input.frameId}`);
                if (input.documentId && frame?.documentId !== input.documentId) return null;
                return structuredClone(frame ?? null);
            }
        },
        storage: {
            session: {
                async get(key: string) {
                    return { [key]: structuredClone(storage[key]) };
                },
                async set(value: Record<string, unknown>) {
                    Object.assign(storage, structuredClone(value));
                }
            }
        }
    };
    const newReceiver = (): Receiver =>
        runInNewContext(
            stripTypeScriptTypes(source, { mode: "strip" }).replaceAll("export function ", "function ") +
                "\ncreateEnrollmentProofReceiver(() => Promise.resolve())",
            { chrome, URL, TextEncoder, crypto: webcrypto, Date: { now: () => clock.now, parse: Date.parse } }
        ) as Receiver;
    const addTab = (id: number, conversationId: string, rootDocument = `root-${id}`): Sender => {
        const url = `https://chatgpt.com/c/${conversationId}`;
        const tab = { id, url, incognito: false };
        tabs.set(id, tab);
        frames.set(`${id}:0`, { url, documentId: rootDocument, documentLifecycle: "active", parentFrameId: -1 });
        const widgetDocument = `widget-${rootDocument}`;
        frames.set(`${id}:7`, {
            url: WIDGET + "/render",
            documentId: widgetDocument,
            documentLifecycle: "active",
            parentFrameId: 0,
            parentDocumentId: rootDocument
        });
        return { tab: { ...tab }, url: WIDGET + "/render", origin: WIDGET, frameId: 7, documentId: widgetDocument, documentLifecycle: "active" };
    };
    const proof = (token: string) => ({ token, expiresAt: new Date(clock.now + 600_000).toISOString() });
    return { tabs, frames, storage, clock, unavailable, newReceiver, addTab, proof };
}
const digest = (token: string) => createHash("sha256").update(token).digest("hex");

test("extension proof receiver resolves only the browser-attested frame ancestry and keeps only a digest", async () => {
    const h = fixture();
    const a = h.addTab(1, A);
    const b = h.addTab(2, B);
    const receiver = h.newReceiver();
    const token = "a".repeat(64);
    const other = "b".repeat(64);
    const proof = h.proof(token);
    assert.equal(await receiver.receive(proof, { ...a, origin: "null" }), false);
    assert.equal(await receiver.receive(proof, { ...a, url: "https://example.com", origin: "https://example.com" }), false);
    assert.equal(await receiver.receive(proof, { ...a, frameId: 0 }), false);
    assert.equal(await receiver.receive(proof, { ...a, documentId: "stale" }), false);
    assert.equal(await receiver.receive(proof, { ...a, tab: { ...a.tab, url: b.tab.url } }), false);
    assert.equal(await receiver.lookup(digest(token)), null);
    const [acceptedA, acceptedB] = await Promise.all([receiver.receive(proof, a), receiver.receive(h.proof(other), b)]);
    assert.equal(acceptedA, true);
    assert.equal(acceptedB, true);
    assert.equal((await receiver.lookup(digest(token)))?.conversationId, A);
    assert.equal((await receiver.lookup(digest(other)))?.conversationId, B);
    assert.equal(JSON.stringify(h.storage).includes(token), false);
    assert.equal(JSON.stringify(h.storage).includes(other), false);
    // MV3 service worker restarts rehydrate the same session receipt.
    assert.equal((await h.newReceiver().lookup(digest(token)))?.tabId, 1);
});

test("extension proof receiver rejects duplicate live pages, foreign UUIDs, and stale receipts", async () => {
    const h = fixture();
    const a = h.addTab(1, A);
    const duplicate = h.addTab(2, A);
    const foreign = h.addTab(3, B);
    const receiver = h.newReceiver();
    const token = "c".repeat(64);
    const proof = h.proof(token);
    assert.equal(await receiver.receive(proof, a), true);
    assert.equal(await receiver.receive(proof, duplicate), false);
    assert.equal(await h.newReceiver().lookup(digest(token)), null);
    assert.equal(await receiver.receive(proof, a), false, "conflict tombstone survives retries");
    const other = "d".repeat(64);
    assert.equal(await receiver.receive(h.proof(other), a), true);
    assert.equal(await receiver.receive(h.proof(other), foreign), false);
    assert.equal(await receiver.lookup(digest(other)), null);
    const stale = "e".repeat(64);
    const staleProof = h.proof(stale);
    assert.equal(await receiver.receive(staleProof, a), true);
    const reloaded = h.addTab(1, A, "reloaded");
    assert.equal(await receiver.lookup(digest(stale)), null);
    assert.equal(await receiver.receive(staleProof, a), false);
    assert.equal(await receiver.receive(staleProof, reloaded), true);
    assert.equal((await receiver.lookup(digest(stale)))?.documentId, "reloaded");
    h.clock.now += 600_001;
    assert.equal(await receiver.lookup(digest(stale)), null);
    assert.equal(await receiver.receive(staleProof, reloaded), false);
});

test("transient Chrome API failure is never evidence of tab closure or replacement", async () => {
    const h = fixture();
    const a = h.addTab(1, A);
    const b = h.addTab(2, A);
    const receiver = h.newReceiver();
    const token = "f".repeat(64);
    const proof = h.proof(token);
    assert.equal(await receiver.receive(proof, a), true);
    h.unavailable.add(1);
    assert.equal(await receiver.lookup(digest(token)), null);
    assert.equal(await receiver.receive(proof, b), false);
    h.unavailable.clear();
    assert.equal(await receiver.lookup(digest(token)), null);
    const next = "1".repeat(64);
    assert.equal(await receiver.receive(h.proof(next), a), true);
    h.tabs.delete(1);
    assert.equal(await receiver.receive(h.proof(next), b), true);
    assert.equal((await receiver.lookup(digest(next)))?.tabId, 2);
    h.storage[KEY] = [{ corrupt: true }];
    await assert.rejects(receiver.lookup(digest(next)), /registry is invalid/u);
});
