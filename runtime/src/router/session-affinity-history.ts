import { createHash } from "node:crypto";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import { ensurePrivateSqliteFile } from "../shared/private-service-files.ts";

function digest(key: string): Buffer {
    return createHash("sha256").update(key).digest();
}

/**
Records which session identities have been admitted. Generation ownership
itself is process-local because every worker session is lost on ingress exit.
*/
export class SessionAffinityHistory {
    private readonly database: DatabaseSync;
    private readonly lookup: StatementSync;
    private readonly insert: StatementSync;
    private readonly remove: StatementSync;
    private readonly idleLookup: StatementSync;
    private readonly idleClaimLookup: StatementSync;
    private readonly idleInsert: StatementSync;
    private readonly idleRemove: StatementSync;

    constructor(directory: string) {
        const file = ensurePrivateSqliteFile(directory, "sessions.sqlite", "Router session history");
        this.database = new DatabaseSync(file);
        try {
            this.database.exec(`
        PRAGMA journal_mode = DELETE;
        PRAGMA synchronous = EXTRA;
        PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS session_claim (
          digest BLOB PRIMARY KEY CHECK (length(digest) = 32)
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS xacpx_idle_coordinator (
          digest BLOB PRIMARY KEY REFERENCES session_claim(digest) ON DELETE CASCADE,
          workspace_digest BLOB NOT NULL CHECK (length(workspace_digest) = 32)
        ) STRICT, WITHOUT ROWID;
      `);
            this.lookup = this.database.prepare("SELECT 1 FROM session_claim WHERE digest = ?");
            this.insert = this.database.prepare("INSERT INTO session_claim(digest) VALUES (?) ON CONFLICT DO NOTHING");
            this.remove = this.database.prepare("DELETE FROM session_claim WHERE digest = ?");
            this.idleLookup = this.database.prepare("SELECT 1 FROM xacpx_idle_coordinator WHERE digest = ? AND workspace_digest = ?");
            this.idleClaimLookup = this.database.prepare("SELECT 1 FROM xacpx_idle_coordinator WHERE digest = ?");
            this.idleInsert = this.database.prepare(
                "INSERT INTO xacpx_idle_coordinator(digest, workspace_digest) VALUES (?, ?) ON CONFLICT(digest) DO UPDATE SET workspace_digest = excluded.workspace_digest"
            );
            this.idleRemove = this.database.prepare("DELETE FROM xacpx_idle_coordinator WHERE digest = ?");
        } catch (error) {
            this.database.close();
            throw error;
        }
    }

    has(key: string): boolean {
        return this.lookup.get(digest(key)) !== undefined;
    }

    claim(key: string): boolean {
        return this.insert.run(digest(key)).changes === 1;
    }

    forget(key: string): void {
        this.remove.run(digest(key));
    }

    /**
  A freshly claimed XACPX coordinator may be re-registered after loss only
  while no stateful operation has been admitted. Missing evidence (including
  claims from older releases) is never treated as an empty coordinator.
  */
    markIdleXacpx(key: string, workspace: string): void {
        this.idleInsert.run(digest(key), digest(workspace));
    }

    isIdleXacpx(key: string, workspace: string): boolean {
        return this.idleLookup.get(digest(key), digest(workspace)) !== undefined;
    }

    /**
    Whether the claim carries idle evidence for whichever workspace it registered.
    */
    hasIdleXacpx(key: string): boolean {
        return this.idleClaimLookup.get(digest(key)) !== undefined;
    }

    invalidateIdleXacpx(key: string): void {
        this.idleRemove.run(digest(key));
    }

    close(): void {
        this.database.close();
    }
}
