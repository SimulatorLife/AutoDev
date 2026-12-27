/**
Isolated real-process fixture for the canonical catalog's cross-process writer
lease. Its only inputs are the parent test's own disposable paths.
*/
import { closeSync } from "node:fs";
import path from "node:path";

import {
    ensureWorkspaceCatalogFile,
    removeWorkspaceCatalogEntry,
    updateWorkspaceCatalogEntry,
    upsertWorkspaceCatalogEntry,
    WorkspaceCatalogConflictError
} from "../../src/config/workspace-catalog.ts";
import { tryAcquireDirectoryLease } from "../../src/files/directory-lease.ts";

const [action, catalog, id, revision] = process.argv.slice(2);
if (!catalog || !action || !process.send) throw new Error("Missing fixture input.");
if (action === "hold") {
    const lease = tryAcquireDirectoryLease(path.dirname(catalog), "exclusive");
    if (lease === null) throw new Error("Fixture could not hold its own directory.");
    process.once("message", () => {
        closeSync(lease);
        process.disconnect?.();
    });
} else {
    process.once("message", () => {
        try {
            const result =
                action === "ensure"
                    ? ensureWorkspaceCatalogFile(catalog)
                    : action === "upsert"
                      ? upsertWorkspaceCatalogEntry(
                            catalog,
                            {
                                id: id!,
                                baseBranch: "main",
                                enabled: false,
                                agentRoles: null
                            },
                            revision === "missing" ? null : revision!
                        )
                      : action === "update"
                        ? updateWorkspaceCatalogEntry(catalog, id!, revision!, { enabled: false })
                        : action === "remove"
                          ? removeWorkspaceCatalogEntry(catalog, id!, revision!)
                          : (() => {
                                throw new Error("Unknown fixture action.");
                            })();
            process.send?.({ ok: true, result }, () => process.disconnect?.());
        } catch (error) {
            process.send?.({ ok: false, conflict: error instanceof WorkspaceCatalogConflictError }, () => process.disconnect?.());
        }
    });
}
process.send({ ready: true });
