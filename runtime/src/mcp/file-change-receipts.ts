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
import { existsSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import path from "node:path";

import { compareStrings } from "@simulatorlife/autodev-core";
import { z } from "zod";

import { autodevRunDirectory } from "../shared/autodev-home.ts";
import { ensurePrivateDirectory, privateRead, privateWrite } from "../shared/private-service-files.ts";
import { currentFileState, type FilesystemMutationSnapshot, priorFileStates } from "../telemetry/change-attribution-ledger.ts";
import type { ChatgptGoalScope } from "./chatgpt-goals.ts";

const RECEIPT_RETENTION_MS = 24 * 60 * 60_000;
/**
The most receipts one conversation keeps in a workspace; the oldest go first.
*/
const MAX_RECEIPTS = 64;
const MAX_RECEIPT_BYTES = 64 * 1024;
const RECEIPT_SUFFIX = ".json";

const recordedPathSchema = z.strictObject({ path: z.string().min(1), state: z.string().nullable() });
const receiptSchema = z.strictObject({ tool: z.string().min(1), startedAt: z.iso.datetime(), paths: z.array(recordedPathSchema).min(1) });

const comparedPathSchema = z.strictObject({ path: z.string(), since: z.enum(["changed", "unchanged", "unobserved"]) });

export const unconfirmedFileChangeSchema = z.strictObject({
    tool: z.string(),
    startedAt: z.iso.datetime(),
    paths: z.array(comparedPathSchema)
});

export type UnconfirmedFileChange = z.infer<typeof unconfirmedFileChangeSchema>;

export type FileChangeScope = Pick<ChatgptGoalScope, "conversationKey" | "role" | "workspace">;

/**
A change that has been forwarded, or is about to be.
*/
export interface PendingFileChange {
    /**
    The outcome is known. A change that succeeded also answers for the earlier
    unconfirmed ones on the same paths.
    */
    settle(didSucceed: boolean): void;
}

type StoredReceipt = z.infer<typeof receiptSchema> & { readonly file: string };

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

    #read(directory: string): StoredReceipt[] {
        let names: string[];
        try {
            names = readdirSync(directory).filter((name) => name.endsWith(RECEIPT_SUFFIX));
        } catch {
            return [];
        }
        const receipts: StoredReceipt[] = [];
        for (const name of names) {
            const file = path.join(directory, name);
            try {
                const receipt = receiptSchema.parse(JSON.parse(privateRead(file, MAX_RECEIPT_BYTES)));
                if (Date.parse(receipt.startedAt) + RECEIPT_RETENTION_MS > this.#now()) receipts.push({ ...receipt, file });
                else rmSync(file, { force: true });
            } catch {
                // A receipt that cannot be read says nothing about its change.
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
            this.#discardWhenEmpty(directory);
        }
    }

    #discardWhenEmpty(directory: string): void {
        try {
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
        const paths = priorFileStates(snapshot);
        if (paths.length === 0) return null;
        const directory = this.#directory(scope);
        const file = path.join(directory, randomUUID() + RECEIPT_SUFFIX);
        const receipt = { tool: snapshot.tool, startedAt: new Date(this.#now()).toISOString(), paths };
        try {
            ensurePrivateDirectory(this.#root);
            if (!existsSync(directory)) this.#sweep();
            ensurePrivateDirectory(directory);
            const surplus = this.#read(directory).slice(0, 1 - MAX_RECEIPTS);
            for (const oldest of surplus) rmSync(oldest.file, { force: true });
            privateWrite(file, JSON.stringify(receipt));
        } catch {
            return null;
        }
        return {
            settle: (didSucceed) => {
                const touched = new Set(paths.map((entry) => entry.path));
                const isAnswered = (earlier: StoredReceipt) =>
                    earlier.startedAt <= receipt.startedAt && earlier.paths.every((entry) => touched.has(entry.path));
                const answered = didSucceed ? this.#read(directory).filter(isAnswered) : [];
                const settled = [file, ...answered.map((entry) => entry.file)];
                for (const closed of settled) rmSync(closed, { force: true });
                this.#discardWhenEmpty(directory);
            }
        };
    }

    /**
    The changes with no known outcome, oldest first, and whether each path has
    changed since. Reading them changes no project file.
    */
    unconfirmed(scope: FileChangeScope): UnconfirmedFileChange[] {
        return this.#read(this.#directory(scope)).map(({ tool, startedAt, paths }) => ({
            tool,
            startedAt,
            paths: paths.map((entry) => ({ path: entry.path, since: since(entry.state, currentFileState(entry.path)) }))
        }));
    }
}
