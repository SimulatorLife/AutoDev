import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { WorkspaceEntry } from "@simulatorlife/autodev-core";

import { ConfigRepository } from "../config/config-repository.ts";
import { loadEffectiveConsumerConfig } from "../config/consumer-config.ts";
import { atomicWriteSync } from "../files/atomic-write.ts";
import { runCheckedCommand } from "../subprocess.ts";

/**
The most output the in-container sync may write on one stream: its answer is
one small JSON line, so a larger reply is a runaway, not an answer.
*/
const SYNC_MAX_OUTPUT = 1024 * 1024;
const INSTALL_CACHE_SCHEMA = "autodev-install-cache-v1";

interface CachedWorkspaceSyncRecord {
    readonly stamp: string;
    readonly result: SyncWorkspacesResult;
}

const memoryWorkspaceSyncCache = new Map<string, CachedWorkspaceSyncRecord>();

function resolveInstallCacheFile(repositoryRoot: string): string | null {
    const gitDirectory = path.join(path.resolve(repositoryRoot), ".git");
    try {
        if (!lstatSync(gitDirectory).isDirectory()) return null;
    } catch {
        return null;
    }
    return path.join(gitDirectory, "autodev-install-cache.json");
}

function readCachedWorkspaceSync(repositoryRoot: string): CachedWorkspaceSyncRecord | null {
    const resolved = path.resolve(repositoryRoot);
    const cachePath = resolveInstallCacheFile(resolved);
    if (cachePath && existsSync(cachePath)) {
        try {
            const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as {
                schema?: unknown;
                openlitWorkspacesSync?: CachedWorkspaceSyncRecord;
            };
            if (
                parsed.schema === INSTALL_CACHE_SCHEMA &&
                parsed.openlitWorkspacesSync &&
                typeof parsed.openlitWorkspacesSync.stamp === "string" &&
                parsed.openlitWorkspacesSync.result
            ) {
                memoryWorkspaceSyncCache.set(resolved, parsed.openlitWorkspacesSync);
                return parsed.openlitWorkspacesSync;
            }
        } catch {
            /*
      Ignore unreadable cache files.
      */
        }
    }
    return memoryWorkspaceSyncCache.get(resolved) ?? null;
}

function writeCachedWorkspaceSync(repositoryRoot: string, record: CachedWorkspaceSyncRecord): void {
    const resolved = path.resolve(repositoryRoot);
    memoryWorkspaceSyncCache.set(resolved, record);
    const cachePath = resolveInstallCacheFile(resolved);
    if (!cachePath) return;
    try {
        let existing: Record<string, unknown> = { schema: INSTALL_CACHE_SCHEMA };
        if (existsSync(cachePath)) {
            const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as Record<string, unknown>;
            if (parsed && parsed.schema === INSTALL_CACHE_SCHEMA) {
                existing = parsed;
            }
        }
        atomicWriteSync(cachePath, `${JSON.stringify({ ...existing, openlitWorkspacesSync: record }, null, 2)}\n`);
    } catch {
        /*
    Non-fatal if cache cannot be persisted.
    */
    }
}

export interface SyncWorkspacesOptions {
    readonly repositoryRoot?: string;
    readonly containerName?: string;
}

export interface SyncWorkspacesResult {
    readonly organisation: string;
    readonly project: string;
    readonly environment: string;
    readonly totalWorkspaces: number;
    readonly workspaces: readonly string[];
    readonly collapsedProjects: readonly string[];
}

/**
Read the validated Data-owned workspace catalog for OpenLIT projection.
*/
export function loadWorkspaceCatalogue(repositoryRoot: string): readonly WorkspaceEntry[] {
    const catalog = new ConfigRepository(repositoryRoot).readWorkspaceCatalog();
    if (catalog.status !== "valid") {
        throw new Error(`Workspace catalog is ${catalog.status}.`);
    }
    return catalog.workspaces;
}

export interface OpenlitOrganisationIdentity {
    readonly name: string;
    readonly slug: string;
}

export function resolveOpenlitOrganisationIdentity(environment: NodeJS.ProcessEnv = process.env): OpenlitOrganisationIdentity {
    const consumer = loadEffectiveConsumerConfig({ environment });
    const name = environment.AUTODEV_OPENLIT_ORG_NAME?.trim() || consumer.openlit.organisationName;
    const slug = environment.AUTODEV_OPENLIT_ORG_SLUG?.trim() || consumer.openlit.organisationSlug;
    return { name, slug };
}

const DEFAULT_ORGANISATION: OpenlitOrganisationIdentity = { name: "AutoDev", slug: "autodev" };

export function buildPrismaSyncScript(workspaceIds: readonly string[], organisation: OpenlitOrganisationIdentity = DEFAULT_ORGANISATION): string {
    const orgNameJson = JSON.stringify(organisation.name);
    const orgSlugJson = JSON.stringify(organisation.slug);
    return `
const { PrismaClient } = require("@prisma/client");
const prisma = new PrismaClient();
const ORGANISATION_NAME = ${orgNameJson};
const ORGANISATION_SLUG = ${orgSlugJson};

async function run() {
  let org = await prisma.organisation.findFirst();
  if (!org) {
    const user = await prisma.user.findFirst();
    org = await prisma.organisation.create({
      data: {
        name: ORGANISATION_NAME,
        slug: ORGANISATION_SLUG,
        createdByUserId: user ? user.id : "system"
      }
    });
  } else if (org.name !== ORGANISATION_NAME || org.slug !== ORGANISATION_SLUG) {
    org = await prisma.organisation.update({
      where: { id: org.id },
      data: { name: ORGANISATION_NAME, slug: ORGANISATION_SLUG }
    });
  }

  const user = await prisma.user.findFirst();
  const orgUser = user
    ? await prisma.organisationUser.findFirst({
        where: { userId: user.id, organisationId: org.id }
      })
    : null;

  // Locate the canonical AutoDev project
  let autoDevProject =
    (await prisma.project.findFirst({
      where: { organisationId: org.id, isDefault: true }
    })) ||
    (await prisma.project.findFirst({
      where: { organisationId: org.id, slug: "autodev" }
    })) ||
    (await prisma.project.findFirst({
      where: { organisationId: org.id }
    }));

  if (autoDevProject) {
    if (
      autoDevProject.name !== "AutoDev" ||
      autoDevProject.slug !== "autodev" ||
      !autoDevProject.isDefault
    ) {
      autoDevProject = await prisma.project.update({
        where: { id: autoDevProject.id },
        data: { name: "AutoDev", slug: "autodev", isDefault: true }
      });
    }
  } else {
    autoDevProject = await prisma.project.create({
      data: {
        organisationId: org.id,
        name: "AutoDev",
        slug: "autodev",
        isDefault: true
      }
    });
  }

  // Collapse / prune obsolete per-workspace projects to eliminate isolation silos
  const obsoleteProjects = await prisma.project.findMany({
    where: {
      organisationId: org.id,
      id: { not: autoDevProject.id }
    }
  });
  const collapsedProjects = obsoleteProjects.map((p) => p.name);
  if (obsoleteProjects.length > 0) {
    await prisma.project.deleteMany({
      where: {
        id: { in: obsoleteProjects.map((p) => p.id) }
      }
    });
  }

  // Ensure organisationUser points to canonical project
  if (orgUser) {
    await prisma.organisationUser.update({
      where: { id: orgUser.id },
      data: { currentProjectId: autoDevProject.id, isCurrent: true }
    });
  }

  // Ensure projectUser exists
  if (user && orgUser) {
    const pu = await prisma.projectUser.findFirst({
      where: { projectId: autoDevProject.id, userId: user.id }
    });
    if (!pu) {
      await prisma.projectUser.create({
        data: {
          projectId: autoDevProject.id,
          userId: user.id,
          organisationUserId: orgUser.id
        }
      });
    }
  }

  // Ensure projectEnvironment 'production'
  const pe = await prisma.projectEnvironment.findFirst({
    where: { projectId: autoDevProject.id, name: "production" }
  });
  if (!pe) {
    await prisma.projectEnvironment.create({
      data: {
        projectId: autoDevProject.id,
        name: "production"
      }
    });
  }

  // Ensure databaseConfig
  let db = await prisma.databaseConfig.findFirst({
    where: { projectId: autoDevProject.id }
  });
  if (!db) {
    const defaultDb = await prisma.databaseConfig.findFirst();
    db = await prisma.databaseConfig.create({
      data: {
        name: "Default DB",
        environment: "production",
        username: defaultDb ? defaultDb.username : "default",
        password: defaultDb
          ? defaultDb.password
          : "50713f4c7f6e8a62551d3ae64ac800e8d0a0b0cb1ec7a99cbd43e04979840a89",
        host: defaultDb ? defaultDb.host : "clickhouse",
        port: defaultDb ? defaultDb.port : "8123",
        database: defaultDb ? defaultDb.database : "openlit",
        createdByUserId: user ? user.id : "",
        projectId: autoDevProject.id
      }
    });
  }

  // Ensure databaseConfigUser
  if (user && db) {
    const dbu = await prisma.databaseConfigUser.findFirst({
      where: { userId: user.id, databaseConfigId: db.id }
    });
    if (!dbu) {
      await prisma.databaseConfigUser.create({
        data: {
          userId: user.id,
          databaseConfigId: db.id,
          isCurrent: true
        }
      });
    }
  }

  // Ensure telemetry bindings
  if (db) {
    for (const signal of ["traces", "logs", "metrics", "intelligence"]) {
      const binding = await prisma.telemetrySourceBinding.findUnique({
        where: {
          projectId_signal_environment: {
            projectId: autoDevProject.id,
            signal,
            environment: "production"
          }
        }
      });
      if (!binding) {
        await prisma.telemetrySourceBinding.create({
          data: {
            projectId: autoDevProject.id,
            signal,
            environment: "production",
            databaseConfigId: db.id
          }
        });
      }
    }

    // Ensure API Key for local health/telemetry probes
    if (user) {
      const key = await prisma.aPIKeys.findFirst({
        where: { databaseConfigId: db.id, isDeleted: false }
      });
      if (!key) {
        await prisma.aPIKeys.create({
          data: {
            name: "AutoDev",
            apiKey: "openlit-test-api-key-1234567890",
            databaseConfigId: db.id,
            createdByUserId: user.id
          }
        });
      }
    }
  }

  const workspaceIds = ${JSON.stringify(workspaceIds)};
  console.log(
    JSON.stringify({
      organisation: org.name,
      project: autoDevProject.name,
      environment: "production",
      collapsedProjects,
      workspaces: workspaceIds
    })
  );
}

run()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
`;
}

/**
Synchronize the canonical OpenLIT project and workspace catalogue architecture.
*/
export async function syncWorkspaceCatalogue(options: SyncWorkspacesOptions = {}): Promise<SyncWorkspacesResult> {
    const repositoryRoot = options.repositoryRoot || path.resolve(import.meta.dirname, "../../..");
    const containerName = options.containerName || "openlit";
    const organisation = resolveOpenlitOrganisationIdentity();

    const workspaces = loadWorkspaceCatalogue(repositoryRoot);
    const workspaceIds = workspaces.map((workspace) => workspace.id);
    const script = buildPrismaSyncScript(workspaceIds, organisation);
    const stamp = createHash("sha256").update(containerName).update("\0").update(script).digest("hex");

    if (process.env.AUTODEV_FORCE_OPENLIT_SYNC !== "1") {
        const cached = readCachedWorkspaceSync(repositoryRoot);
        if (cached && cached.stamp === stamp) {
            return {
                ...cached.result,
                collapsedProjects: []
            };
        }
    }

    const stdout = await runCheckedCommand("docker", ["exec", containerName, "node", "-e", script], {
        encoding: "buffer",
        maxOutput: SYNC_MAX_OUTPUT
    });

    const parsed = JSON.parse(stdout.trim()) as {
        organisation?: string;
        project?: string;
        environment?: string;
        collapsedProjects?: string[];
        workspaces?: string[];
    };

    const result: SyncWorkspacesResult = {
        organisation: parsed.organisation ?? organisation.name,
        project: parsed.project ?? "AutoDev",
        environment: parsed.environment ?? "production",
        totalWorkspaces: workspaces.length,
        workspaces: parsed.workspaces ?? workspaceIds,
        collapsedProjects: parsed.collapsedProjects ?? []
    };
    writeCachedWorkspaceSync(repositoryRoot, {
        stamp,
        result: {
            ...result,
            collapsedProjects: []
        }
    });
    return result;
}

const invokedDirectly =
    process.argv[1] !== undefined &&
    (() => {
        try {
            return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
        } catch {
            return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
        }
    })();

async function runWorkspaceCatalogueCli(): Promise<void> {
    try {
        const result = await syncWorkspaceCatalogue();
        process.stdout.write("Synchronized AutoDev Console project architecture for AutoDev:");
        process.stdout.write(`  Organisation:      ${result.organisation}\n`);
        process.stdout.write(`  Project:           ${result.project}\n`);
        process.stdout.write(`  Environment:       ${result.environment}\n`);
        process.stdout.write(`  Total Workspaces:  ${result.totalWorkspaces}\n`);
        if (result.collapsedProjects.length > 0) {
            process.stdout.write(`  Collapsed Silos:   ${result.collapsedProjects.join(", ")}`);
        }
        process.exitCode = 0;
    } catch (error: unknown) {
        process.stderr.write(`Workspace catalogue synchronization failed: ${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
    }
}

if (invokedDirectly) {
    await runWorkspaceCatalogueCli();
}
