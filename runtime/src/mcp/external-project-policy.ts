/**
Standing workspace selection policy for authenticated external sessions.
This is not a project registry: projects are discovered from bounded local
development locations, and the same canonical admission checks apply to
registered and previously unknown projects.
*/
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";

import {
  isPathWithin,
  resolvePathWithExistingAncestor
} from "@simulatorlife/autodev-data/files";
import { z } from "zod";

import { autodevHome } from "../shared/autodev-home.ts";
import { privateRead } from "../shared/private-service-files.ts";
import { admitWorkspace } from "./session-grant.ts";

export interface ExternalProjectPolicyContext {
  readonly home: string;
  readonly codexHome: string;
  readonly repositoryRoot: string;
}

export interface EligibleExternalProject {
  readonly name: string;
  readonly workspace: string;
}

const DEVELOPMENT_DIRECTORIES = [
  "Desktop", "Developer", "Documents", "Projects", "Code", "GitHub", "src"
] as const;
const MAX_SCAN_ENTRIES = 512;
const MAX_PROJECTS = 128;
const STANDING_ROOTS_FILE = "external-workspace-roots.json";
const rootsSchema = z.object({
  version: z.literal(1),
  roots: z.array(z.string().refine(path.isAbsolute)).max(32)
}).strict();

function physicalDirectory(directory: string): string | null {
  try {
    if (!lstatSync(directory).isDirectory()) return null;
    return realpathSync(directory);
  } catch {
    return null;
  }
}

function visibleDirectoryName(name: string): boolean {
  return !name.startsWith(".") && ![
    "Library", "Applications", "Downloads", "Movies", "Music", "Pictures",
    "Public", "node_modules", "vendor"
  ].includes(name);
}

function hasProjectMarker(directory: string): boolean {
  for (const marker of [".git", "package.json", "pyproject.toml", "Cargo.toml", "go.mod"]) {
    try {
      const stat = lstatSync(path.join(directory, marker));
      if (stat.isFile() || (marker === ".git" && stat.isDirectory())) return true;
    } catch {
      // A missing marker does not establish project eligibility.
    }
  }
  return false;
}

function directories(parent: string): string[] {
  try {
    return readdirSync(parent, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && visibleDirectoryName(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b))
      .slice(0, MAX_SCAN_ENTRIES)
      .map((name) => path.join(parent, name));
  } catch {
    return [];
  }
}

export function createExternalProjectPolicy(context: ExternalProjectPolicyContext) {
  const home = realpathSync(context.home);
  const protectedRoots = {
    home,
    configuration: [context.codexHome, autodevHome({ HOME: home })]
  };
  const trustedRepository = physicalDirectory(context.repositoryRoot);
  const policyFile = path.join(context.codexHome, "mcp-gateway", STANDING_ROOTS_FILE);

  function admittedDirectory(directory: string): string | null {
    const physical = physicalDirectory(directory);
    if (!physical) return null;
    const admitted = admitWorkspace(physical, protectedRoots);
    return "workspace" in admitted ? admitted.workspace : null;
  }

  function list(): EligibleExternalProject[] {
    // Missing file means the safe development defaults; an invalid or
    // insecure policy file must not silently widen them.
    const raw = privateRead(policyFile);
    const custom = raw ? rootsSchema.parse(JSON.parse(raw)).roots : [];
    const projects = new Set<string>();
    const add = (candidate: string, parent?: string, requireMarker = true) => {
      if (projects.size >= MAX_PROJECTS) return;
      const workspace = admittedDirectory(candidate);
      if (!workspace || (parent && !isPathWithin(parent, workspace))) return;
      if (requireMarker && !hasProjectMarker(workspace)) return;
      projects.add(workspace);
    };

    if (trustedRepository) add(trustedRepository, undefined, false);
    // Direct, visible project roots in HOME (not HOME itself). Other than
    // the installer repository, never authorize an entire container folder.
    for (const candidate of directories(home)) {
      if (!DEVELOPMENT_DIRECTORIES.includes(path.basename(candidate) as typeof DEVELOPMENT_DIRECTORIES[number])) {
        add(candidate, home);
      }
    }

    const parents = [
      ...DEVELOPMENT_DIRECTORIES.map((name) => path.join(home, name)),
      ...custom
    ];
    for (const configured of parents) {
      const parent = admittedDirectory(configured);
      if (!parent) continue;
      // Reject a default directory redirected elsewhere.
      if (configured.startsWith(home + path.sep) && !isPathWithin(home, parent)) continue;
      for (const candidate of directories(parent)) {
        add(candidate, parent);
        // Support ordinary organization/project layouts. Do not descend
        // into a discovered project, and do not recursively crawl the host.
        if (!projects.has(candidate)) {
          for (const child of directories(candidate)) add(child, parent);
        }
        if (projects.size >= MAX_PROJECTS) break;
      }
    }
    return [...projects].sort((a, b) => a.localeCompare(b)).map((workspace) => ({
      name: path.basename(workspace),
      workspace
    }));
  }

  function resolve(nomination: string, containing = false): string {
    const value = nomination.trim();
    if (!value || value.length > 4096) throw new Error("A project name or absolute workspace path is required.");
    const candidates = list();
    let matches: EligibleExternalProject[];
    if (path.isAbsolute(value)) {
      let physical: string;
      try {
        physical = resolvePathWithExistingAncestor(value);
      } catch {
        throw new Error("The nominated workspace path could not be resolved.");
      }
      const lexical = path.resolve(value);
      matches = candidates.filter(({ workspace }) =>
        containing
          ? isPathWithin(workspace, lexical) && isPathWithin(workspace, physical)
          : workspace === physical && workspace === lexical
      );
    } else if (!containing && !value.includes("/") && !value.includes("\\")) {
      matches = candidates.filter(({ name }) => name.toLowerCase() === value.toLowerCase());
    } else {
      matches = [];
    }
    if (matches.length !== 1) {
      throw new Error(matches.length > 1
        ? "Workspace selection is ambiguous; use an exact eligible project directory."
        : "Workspace is not eligible under the standing external project policy; call list_workspaces.");
    }
    return matches[0]!.workspace;
  }

  return { list, resolve, isEligible: (workspace: string) => {
    try { return resolve(workspace) === workspace; } catch { return false; }
  }};
}

export type ExternalProjectPolicy = ReturnType<typeof createExternalProjectPolicy>;
