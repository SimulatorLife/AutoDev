/**
What a conversation's file change was about to touch, kept until its outcome
is known.

A hosted client can lose the reply to a change that did happen, and a gateway
that is replaced forgets the calls it was waiting for. The receipt is written
before the change is forwarded and removed when its outcome comes back, so what
is left is exactly the set of changes nobody confirmed. It says whether each
path has changed since. That is not proof of who changed it, and it never
permits a retry.

Each receipt is a file of its own, so two gateways that overlap during a
replacement cannot overwrite each other's.
*/
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import path from "node:path";

import { compareStrings } from "@simulatorlife/autodev-core";
import { isPathWithin } from "@simulatorlife/autodev-data/files";
import { z } from "zod";

import { autodevRunDirectory } from "../shared/autodev-home.ts";
import { assertPrivateDirectory, ensurePrivateDirectory, privateRead, privateWrite } from "../shared/private-service-files.ts";
import { sha256Hex } from "../shared/secure-digest.ts";
import { observeWorkspacePath, resolveWorkspaceRoot, type WorkspaceRoot } from "../shared/workspace-observation.ts";
import type { FilesystemMutationSnapshot } from "../telemetry/change-attribution-ledger.ts";
import type { ChatgptGoalScope } from "./chatgpt-goals.ts";

const RECEIPT_RETENTION_MS = 24 * 60 * 60_000;
/**
The most receipts one conversation keeps in a workspace; the oldest go first.
*/
const MAX_RECEIPTS = 64;
const MAX_RECEIPT_BYTES = 64 * 1024;
const RECEIPT_SUFFIX = ".json";
/**
When a receipt was last dropped to make room. It lasts as long as that receipt
would have, so a short list is never taken for a complete one.
*/
const DROPPED_MARKER = "dropped";

const recordedPathSchema = z.strictObject({ path: z.string().min(1), state: z.string().nullable() });
const receiptSchema = z.strictObject({
    tool: z.string().min(1),
    startedAt: z.iso.datetime(),
    /**
    The physical directory the workspace was. A path is compared only while the
    workspace is still that directory.
    */
    root: z.strictObject({ path: z.string().min(1), identity: z.string().min(1) }),
    paths: z.array(recordedPathSchema).min(1)
});

const comparedPathSchema = z.strictObject({ path: z.string(), since: z.enum(["changed", "unchanged", "unobserved"]) });

const unconfirmedFileChangeSchema = z.strictObject({
    tool: z.string(),
    startedAt: z.iso.datetime(),
    paths: z.array(comparedPathSchema)
});

type UnconfirmedFileChange = z.infer<typeof unconfirmedFileChangeSchema>;

export type FileChangeScope = Pick<ChatgptGoalScope, "conversationKey" | "role" | "workspace">;

/**
What `get_workspace` says about a conversation's unconfirmed changes.
*/
export const fileChangeReportSchema = z.strictObject({
    unconfirmedFileChanges: z.array(unconfirmedFileChangeSchema).optional(),
    hasDroppedFileChanges: z.literal(true).optional()
});

export type FileChangeReport = z.infer<typeof fileChangeReportSchema>;

/**
A change that has been forwarded, or is about to be.
*/
export interface PendingFileChange {
    /**
    This change's own outcome is known. It says nothing about any other change,
    so an earlier one on the same path stays on record.
    */
    settle(): void;
}

type StoredReceipt = z.infer<typeof receiptSchema> & { readonly file: string };

/**
One comparable value for what a path held, or null when that is not known.
*/
function comparableState(kind: FilesystemMutationSnapshot["before"][number]["kind"], digest: string | null): string | null {
    if (kind === "file") return digest && `file:${digest}`;
    return kind === "missing" || kind === "directory" ? kind : null;
}

function currentState(root: WorkspaceRoot, target: string): string | null {
    const observation = observeWorkspacePath(root, target);
    if (!observation) return null;
    return comparableState(observation.kind, observation.kind === "file" && observation.content ? sha256Hex(observation.content) : null);
}

function since(before: string | null, now: string | null): UnconfirmedFileChange["paths"][number]["since"] {
    if (before === null || now === null) return "unobserved";
    return before === now ? "unchanged" : "changed";
}

export class FileChangeReceipts {
    readonly #root: string;
    readonly #now: () => number;

    constructor(environment: NodeJS.ProcessEnv, now: () => number = Date.now) {
        this.#root = path.join(autodevRunDirectory(environment), "file-change-receipts");
        this.#now = now;
    }

    #directory({ conversationKey, role, workspace }: FileChangeScope): string {
        const digest = createHash("sha256").update(JSON.stringify([conversationKey, role, workspace]));
        return path.join(this.#root, digest.digest("hex").slice(0, 32));
    }

    #isRetained(time: number): boolean {
        return time + RECEIPT_RETENTION_MS > this.#now();
    }

    /**
    Both directories are ours and neither is a link, so a file named in them is
    a receipt. Nothing is read, listed or removed otherwise.
    */
    #assertOwned(directory: string): void {
        assertPrivateDirectory(this.#root);
        assertPrivateDirectory(directory);
    }

    #discardExpiredFile(file: string): void {
        try {
            if (!this.#isRetained(lstatSync(file).mtimeMs)) rmSync(file, { force: true });
        } catch {
            // It is already gone, or not ours to remove.
        }
    }

    #hasDropped(directory: string): boolean {
        const marker = path.join(directory, DROPPED_MARKER);
        try {
            this.#assertOwned(directory);
            if (!existsSync(marker)) return false;
            if (this.#isRetained(Date.parse(privateRead(marker)))) return true;
            rmSync(marker, { force: true });
            return false;
        } catch {
            return false;
        }
    }

    #read(directory: string): StoredReceipt[] {
        let names: string[];
        try {
            this.#assertOwned(directory);
            names = readdirSync(directory).filter((name) => name.endsWith(RECEIPT_SUFFIX));
        } catch {
            return [];
        }
        const receipts: StoredReceipt[] = [];
        for (const name of names) {
            const file = path.join(directory, name);
            try {
                const receipt = receiptSchema.parse(JSON.parse(privateRead(file, MAX_RECEIPT_BYTES)));
                if (this.#isRetained(Date.parse(receipt.startedAt))) receipts.push({ ...receipt, file });
                else rmSync(file, { force: true });
            } catch {
                // A receipt that cannot be read says nothing about its change.
                this.#discardExpiredFile(file);
            }
        }
        return receipts.sort((left, right) => compareStrings(left.startedAt, right.startedAt));
    }

    /**
    Conversations that never come back leave receipts nobody will read again.
    Reading a directory drops the expired ones.
    */
    #sweep(): void {
        for (const name of readdirSync(this.#root)) {
            const directory = path.join(this.#root, name);
            this.#read(directory);
            this.#hasDropped(directory);
            this.#discardWhenEmpty(directory);
        }
    }

    #discardWhenEmpty(directory: string): void {
        try {
            this.#assertOwned(directory);
            rmdirSync(directory);
        } catch {
            // It still holds receipts, or is already gone.
        }
    }

    /**
    Record a change before it is forwarded. A receipt is evidence, never a
    permission: one that cannot be written does not stop the change.
    */
    open(scope: FileChangeScope, snapshot: FilesystemMutationSnapshot): PendingFileChange | null {
        const paths = snapshot.before
            .filter(({ absolutePath }) => isPathWithin(scope.workspace, absolutePath))
            .map(({ absolutePath, kind, sha256 }) => ({ path: absolutePath, state: comparableState(kind, sha256) }));
        if (paths.length === 0 || !snapshot.root) return null;
        const directory = this.#directory(scope);
        const file = path.join(directory, randomUUID() + RECEIPT_SUFFIX);
        const receipt = { tool: snapshot.tool, startedAt: new Date(this.#now()).toISOString(), root: snapshot.root, paths };
        try {
            ensurePrivateDirectory(this.#root);
            if (!existsSync(directory)) this.#sweep();
            ensurePrivateDirectory(directory);
            const surplus = this.#read(directory).slice(0, 1 - MAX_RECEIPTS);
            const newest = surplus.at(-1);
            if (newest) privateWrite(path.join(directory, DROPPED_MARKER), newest.startedAt);
            for (const oldest of surplus) rmSync(oldest.file, { force: true });
            privateWrite(file, JSON.stringify(receipt));
        } catch {
            return null;
        }
        return {
            settle: () => {
                try {
                    this.#assertOwned(directory);
                    rmSync(file, { force: true });
                    this.#discardWhenEmpty(directory);
                } catch {
                    // The change succeeded or failed on its own; only its record is left over.
                }
            }
        };
    }

    /**
    The changes with no known outcome, oldest first, and whether each path has
    changed since. Reading them changes no project file.
    */
    unconfirmed(scope: FileChangeScope): FileChangeReport {
        const directory = this.#directory(scope);
        const authorized = resolveWorkspaceRoot(scope.workspace);
        const changes = this.#read(directory).map(({ tool, startedAt, root, paths }) => ({
            tool,
            startedAt,
            paths: paths.map((entry) => ({
                path: entry.path,
                since: since(entry.state, authorized?.path === root.path ? currentState(root, entry.path) : null)
            }))
        }));
        return {
            ...(changes.length > 0 && { unconfirmedFileChanges: changes }),
            ...(this.#hasDropped(directory) && { hasDroppedFileChanges: true })
        };
    }
}
