import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { atomicWriteSync } from "@simulatorlife/autodev-data/files";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { findCodexBinary, resolveAgyBinary } from "@simulatorlife/autodev-runtime/shared/executables";
import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";

import { ROUTER_LAUNCHD_EXIT_TIMEOUT_SECONDS } from "../../shared/router-shutdown-budget.ts";
import { resolveConsolePort } from "../console-ensure.ts";
import { resolveServiceNode } from "../host-arch.ts";

/**
The install-wide paths every service LaunchAgent template is rendered against.
*/
export interface LaunchAgentPaths {
    readonly repositoryRoot: string;
    readonly home: string;
    readonly codexHome: string;
}

export interface LaunchAgentValues {
    readonly codexHome: string;
    readonly home: string;
    readonly repositoryRoot: string;
    /**
  The Node binary services run on; see resolveServiceNode.
  */
    readonly nodeBin: string;
    /**
  Explicit operator override only; the Runtime resolves its own managed CLI.
  */
    readonly codexBin: string;
    readonly agyBin?: string;
    /**
  The loopback port the Console binds; see resolveConsolePort.
  */
    readonly consolePort: string;
    /**
  The command line and environment of a Runtime-owned service job.
  */
    readonly service?: {
        node: string;
        runner: string;
        repositoryRoot: string;
        codexHome: string;
        workingDirectory: string;
        servicePath: string;
        logDirectory: string;
    };
}

const PLACEHOLDER_PATTERN = /__[A-Z0-9_]+__/gu;
const SERVICE_PLACEHOLDERS: Readonly<Record<string, keyof NonNullable<LaunchAgentValues["service"]>>> = {
    NODE: "node",
    RUNNER: "runner",
    REPOSITORY_ROOT: "repositoryRoot",
    CODEX_HOME: "codexHome",
    WORKING_DIRECTORY: "workingDirectory",
    PATH: "servicePath",
    LOG_DIRECTORY: "logDirectory"
};

/**
Build the single value set every service LaunchAgent renders from. Both the
installer and `install check` derive their values here so a template cannot
render one way during install and be verified another way.
*/
export function resolveLaunchAgentValues(paths: LaunchAgentPaths, environment: NodeJS.ProcessEnv = process.env): LaunchAgentValues {
    return {
        codexHome: paths.codexHome,
        home: paths.home,
        repositoryRoot: paths.repositoryRoot,
        nodeBin: resolveServiceNode({
            repositoryRoot: paths.repositoryRoot,
            home: paths.home,
            environment
        }),
        codexBin: environment.CODEX_BIN?.trim() ? (findCodexBinary(environment) ?? "") : "",
        agyBin: environment.AGY_CLI_PATH?.trim() ? resolveAgyBinary(environment) : "",
        consolePort: String(resolveConsolePort(environment.AUTODEV_CONSOLE_PORT))
    };
}

/**
Escape the characters a launchd property list treats as markup.
*/
function escapeXml(value: string): string {
    return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

function renderedTemplate(templatePath: string, template: string, values: LaunchAgentValues): string {
    const rendered = template
        .replaceAll("__CODEX_HOME__", () => values.codexHome)
        .replaceAll("__HOME__", () => values.home)
        .replaceAll("__AUTODEV_REPO_ROOT__", () => values.repositoryRoot)
        .replaceAll("__AUTODEV_NODE_BIN__", () => values.nodeBin)
        .replaceAll("__CODEX_BIN__", () => values.codexBin)
        .replaceAll("__AGY_CLI_PATH__", () => escapeXml(values.agyBin ?? ""))
        .replaceAll("__AUTODEV_CONSOLE_PORT__", () => values.consolePort)
        .replaceAll("__AUTODEV_ROUTER_EXIT_TIMEOUT__", () => String(ROUTER_LAUNCHD_EXIT_TIMEOUT_SECONDS))
        .replaceAll("__SERVICE_HOME__", () => escapeXml(values.home))
        .replaceAll(/__SERVICE_([A-Z_]+)__/gu, (placeholder, name: string) => {
            const field = SERVICE_PLACEHOLDERS[name];
            if (!field || !values.service) return placeholder;
            return escapeXml(values.service[field]);
        });
    const unresolved = rendered.match(PLACEHOLDER_PATTERN);
    // An unrendered placeholder is not a cosmetic defect: it ships verbatim into
    // a launchd job, where the service dies on its first command line. Refuse to
    // render rather than hand launchd a template we only partly understand.
    if (unresolved)
        throw new Error(
            `${templatePath} leaves ${unresolved.join(", ")} unresolved; render it from LaunchAgentValues or remove it from the template.`
        );
    return rendered;
}

export function renderLaunchAgent(templatePath: string, targetPath: string, values: LaunchAgentValues): void {
    const content = renderedTemplate(templatePath, readFileSync(templatePath, "utf8"), values);
    mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
    atomicWriteSync(targetPath, content, { mode: 0o644, skipUnchanged: true });
}

export function doesLaunchAgentMatch(templatePath: string, targetPath: string, values: LaunchAgentValues): boolean {
    try {
        return (
            existsSync(targetPath) && readFileSync(targetPath, "utf8") === renderedTemplate(templatePath, readFileSync(templatePath, "utf8"), values)
        );
    } catch {
        // An unrenderable template reports as drift, so `install check` asks for a
        // re-render instead of certifying a file it could not fully resolve.
        return false;
    }
}

const USAGE = "usage: launchagent render|check <template> <target> <codex-home> <home> <repository-root> <node-bin> <codex-bin> <console-port>";

function parseLaunchAgentValues(argv: string[]): LaunchAgentValues {
    const [codexHome, home, repositoryRoot, nodeBin, codexBin, consolePort] = argv;
    if (!codexHome || !home || !repositoryRoot || !nodeBin || codexBin === undefined || !consolePort) throw new Error(USAGE);
    return {
        codexHome,
        home,
        repositoryRoot,
        nodeBin,
        codexBin,
        agyBin: process.env.AGY_CLI_PATH?.trim() ? resolveAgyBinary(process.env) : "",
        consolePort: String(resolveConsolePort(consolePort))
    };
}

function cli(argv: string[]): number {
    const [command, template, target, ...rest] = argv;
    if (!template || !target || (command !== "render" && command !== "check")) throw new Error(USAGE);
    const replacement = parseLaunchAgentValues(rest);
    if (command === "render") renderLaunchAgent(template, target, replacement);
    else if (!doesLaunchAgentMatch(template, target, replacement)) return 1;
    return 0;
}

function runEntryPoint(): void {
    try {
        process.exitCode = cli(process.argv.slice(2));
    } catch (error) {
        writeErrorLine(`launchagent: ${errorMessage(error)}`);
        process.exitCode = 1;
    }
}

if (isEntryPoint(import.meta.url)) {
    runEntryPoint();
}
