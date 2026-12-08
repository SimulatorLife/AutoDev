import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { atomicWriteSync } from "@simulatorlife/autodev-data/files";
import { isEntryPoint } from "@simulatorlife/autodev-runtime/shared/entry-point";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { writeErrorLine, writeLine } from "@simulatorlife/autodev-runtime/shared/output";
import {
    didDeleteKeychainSecret,
    isKeychainAvailable,
    isKeychainSecretName,
    KEYCHAIN_SECRET_NAMES,
    type KeychainDependencies,
    type KeychainSecretName,
    readKeychainSecret,
    writeKeychainSecret
} from "@simulatorlife/autodev-runtime/shared/runtime-secrets";

import { ensurePrivateDirectory } from "../shared/private-service-files.ts";
import { ingressControlSocketPath, ingressSocketDirectory, rotateIngressControlSecret } from "../shared/router-ingress-client.ts";
import { controlTokenFileForSocket, readControlTokenFile, replaceControlTokenFile } from "../shared/router-ingress-secret.ts";
import { checkRouterSocketInactive, tryLockRouterSocket } from "../shared/unix-socket-ownership.ts";

/**
The private Router-to-bridge credentials, one per loopback bridge that
authenticates the router. Loaded by both the router's and that bridge's
launcher, and never forwarded into the provider process the bridge runs.
*/
export const BRIDGE_ROUTER_AUTH_VARIABLES = {
    opencli: "CODEX_ROUTER_OPENCLI_API_KEY"
} as const;

const LINE_SPLIT_PATTERN = /\r?\n/u;
/**
The trailing newlines one rewritten environment file drops.
*/
const TRAILING_NEWLINE_PATTERN = /\n*$/u;
export { ingressControlSocketPath, ingressSocketDirectory } from "../shared/router-ingress-client.ts";

export function ingressControlTokenFile(codexHome: string): string {
    return controlTokenFileForSocket(ingressControlSocketPath(codexHome));
}

export function ingressGenerationsStateFile(codexHome: string): string {
    return path.join(ingressSocketDirectory(codexHome), "generations-state.json");
}

export function readIngressControlSecret(codexHome: string): string | null {
    try {
        return readControlTokenFile(ingressControlTokenFile(codexHome));
    } catch {
        return null;
    }
}

/**
Provision the Router ingress control directory (`0700`) and per-install bearer
secret (`0600`), or rotate the secret cleanly when requested.
*/
export async function ensureIngressControlSecret(
    codexHome: string,
    options: { readonly rotate?: boolean } = {}
): Promise<{
    token: string;
    created: boolean;
    rotated: boolean;
    tokenFile: string;
}> {
    const socket = ingressControlSocketPath(codexHome);
    ensurePrivateDirectory(path.dirname(socket));
    const tokenFile = controlTokenFileForSocket(socket);
    const existing = readControlTokenFile(tokenFile);
    if (existing && !options.rotate) {
        return { token: existing, created: false, rotated: false, tokenFile };
    }

    const lock = tryLockRouterSocket(socket);
    if (lock === null) {
        if (!existing) {
            throw new Error("Cannot provision a Router control secret while its socket is owned");
        }
        await rotateIngressControlSecret(socket, existing);
        const token = readControlTokenFile(tokenFile);
        if (!token || token === existing) {
            throw new Error("Router ingress did not persist the rotated control secret");
        }
        return { token, created: false, rotated: true, tokenFile };
    }

    try {
        // Holding the socket lock excludes ingress startup. The probe detects
        // an existing listener outside the ownership contract.
        await checkRouterSocketInactive(socket);
        const installed = readControlTokenFile(tokenFile);
        if (installed && !options.rotate) {
            return { token: installed, created: false, rotated: false, tokenFile };
        }
        const hadFile = existsSync(tokenFile);
        const token = replaceControlTokenFile(tokenFile);
        return {
            token,
            created: !hadFile,
            rotated: hadFile && options.rotate === true,
            tokenFile
        };
    } finally {
        closeSync(lock);
    }
}

function existingToken(filePath: string, variable: string): string | null {
    if (!existsSync(filePath)) return null;
    const matches = readFileSync(filePath, "utf8").match(new RegExp(String.raw`^${variable}=([^\n]*)$`, "gmu"));
    const value = matches?.at(-1)?.slice(`${variable}=`.length).trim() ?? "";
    return value || null;
}

function appendToken(filePath: string, variable: string, token: string): void {
    mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    if (existsSync(filePath)) {
        const contents = readFileSync(filePath, "utf8");
        if (contents.length > 0 && !contents.endsWith("\n")) appendFileSync(filePath, "\n");
    }
    appendFileSync(filePath, `${variable}=${token}\n`, {
        mode: 0o600
    });
    chmodSync(filePath, 0o600);
}

function ensurePrivateToken(
    filePath: string,
    variable: string
): {
    token: string;
    created: boolean;
} {
    const token = existingToken(filePath, variable);
    if (token) {
        chmodSync(filePath, 0o600);
        return { token, created: false };
    }
    const generated = randomBytes(32).toString("hex");
    appendToken(filePath, variable, generated);
    return { token: generated, created: true };
}

/**
Ensure every bridge's Router credential exists; returns each token by bridge.
*/
export function ensureBridgeRouterAuth(filePath: string): Record<keyof typeof BRIDGE_ROUTER_AUTH_VARIABLES, string> {
    const tokens = {} as Record<keyof typeof BRIDGE_ROUTER_AUTH_VARIABLES, string>;
    for (const [bridge, variable] of Object.entries(BRIDGE_ROUTER_AUTH_VARIABLES) as [keyof typeof BRIDGE_ROUTER_AUTH_VARIABLES, string][]) {
        const result = ensurePrivateToken(filePath, variable);
        writeErrorLine(
            result.created ? `created ${bridge} bridge auth token in ${filePath}` : `ok ${bridge} bridge auth token already exists in ${filePath}`
        );
        tokens[bridge] = result.token;
    }
    return tokens;
}

function parseEnvironmentAssignment(rawLine: string): { key: string; value: string } | null {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) return null;
    const assignment = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const separator = assignment.indexOf("=");
    if (separator < 1) return null;
    const key = assignment.slice(0, separator).trim();
    let value = assignment.slice(separator + 1).trim();
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
        value = value.slice(1, -1);
    }
    return { key, value };
}

/**
Return the list of Keychain-managed secret names present in an env file.
*/
export function findPlaintextKeychainSecrets(filePath: string, targets: readonly KeychainSecretName[] = KEYCHAIN_SECRET_NAMES): KeychainSecretName[] {
    if (!existsSync(filePath)) return [];
    const targetSet = new Set<string>(targets);
    const found = new Set<KeychainSecretName>();
    for (const line of readFileSync(filePath, "utf8").split(LINE_SPLIT_PATTERN)) {
        const parsed = parseEnvironmentAssignment(line);
        if (parsed && targetSet.has(parsed.key) && parsed.value.trim()) {
            found.add(parsed.key as KeychainSecretName);
        }
    }
    return [...found];
}

/**
Migrate Keychain-managed secrets out of `$CODEX_HOME/.env` into macOS
Keychain, verifying each Keychain write before atomically rewriting the env
file without those plaintext secrets.
*/
export function migrateEnvironmentSecretsToKeychain(
    filePath: string,
    environment: NodeJS.ProcessEnv,
    options: {
        readonly secrets?: readonly KeychainSecretName[];
        readonly deps?: KeychainDependencies;
    } = {}
): KeychainSecretName[] {
    if (!existsSync(filePath)) return [];
    const dependencies = options.deps ?? {};
    if (!isKeychainAvailable(environment, dependencies)) return [];
    const targets = new Set<string>(options.secrets ?? KEYCHAIN_SECRET_NAMES);
    const rawContent = readFileSync(filePath, "utf8");
    const lines = rawContent.split(LINE_SPLIT_PATTERN);
    const extracted = new Map<KeychainSecretName, string>();
    for (const line of lines) {
        const parsed = parseEnvironmentAssignment(line);
        if (!parsed || !targets.has(parsed.key)) continue;
        const value = parsed.value.trim();
        if (value) extracted.set(parsed.key as KeychainSecretName, value);
    }
    if (extracted.size === 0) return [];
    const migrated: KeychainSecretName[] = [];
    for (const [name, value] of extracted) {
        writeKeychainSecret(name, value, environment, dependencies);
        if (readKeychainSecret(name, environment, { deps: dependencies }) !== value) {
            throw new Error(`Keychain verification failed while migrating ${name}`);
        }
        migrated.push(name);
        writeErrorLine(`migrated ${name} from ${filePath} to macOS Keychain`);
    }
    const migratedSet = new Set<string>(migrated);
    const remaining = lines.filter((line) => {
        const parsed = parseEnvironmentAssignment(line);
        return !parsed || !migratedSet.has(parsed.key);
    });
    const nextContent =
        remaining.length === 0 || (remaining.length === 1 && remaining[0] === "")
            ? ""
            : `${remaining.join("\n").replace(TRAILING_NEWLINE_PATTERN, "")}\n`;
    atomicWriteSync(filePath, nextContent, { mode: 0o600, skipUnchanged: true });
    chmodSync(filePath, 0o600);
    return migrated;
}

export const REQUIRED_INSTALL_KEYCHAIN_SECRETS: readonly KeychainSecretName[] = ["MINIMAX_API_KEY", "CONTEXT7_API_KEY"];

/**
Verify that required API keys exist in macOS Keychain without writing or
migrating Keychain entries or modifying `.env`. Returns any missing keys.
*/
export function checkRequiredKeychainSecrets(
    names: readonly KeychainSecretName[] | undefined,
    environment: NodeJS.ProcessEnv,
    dependencies: KeychainDependencies = {}
): KeychainSecretName[] {
    if (!isKeychainAvailable(environment, dependencies)) return [];
    const targets = names ?? REQUIRED_INSTALL_KEYCHAIN_SECRETS;
    return targets.filter((name) => readKeychainSecret(name, environment, { deps: dependencies }) === null);
}

/**
Reject a name that is not a managed Keychain secret.
*/
function assertKeychainSecretName(name: string): void {
    if (!isKeychainSecretName(name)) {
        throw new Error(`unsupported Keychain secret: ${name} (expected one of: ${KEYCHAIN_SECRET_NAMES.join(", ")})`);
    }
}

function setKeychainSecret(target: string): number {
    assertKeychainSecretName(target);
    const value = readFileSync(0, "utf8").trim();
    writeKeychainSecret(target, value, process.env);
    writeLine(`stored ${target} in macOS Keychain`);
    return 0;
}

function deleteKeychainSecret(target: string): number {
    assertKeychainSecretName(target);
    const deleted = didDeleteKeychainSecret(target, process.env);
    writeLine(deleted ? `deleted ${target} from macOS Keychain` : `${target} was not present in macOS Keychain`);
    return 0;
}

function reportKeychainSecretStatus(target: string | undefined): number {
    const names = target ? [target] : [...KEYCHAIN_SECRET_NAMES];
    for (const name of names) {
        assertKeychainSecretName(name);
        const isPresent = readKeychainSecret(name, process.env) !== null;
        writeLine(`${name}: ${isPresent ? "present" : "missing"}`);
    }
    return 0;
}

function migrateKeychainSecrets(target: string): number {
    migrateEnvironmentSecretsToKeychain(target, process.env);
    return 0;
}

function cli(argv: string[]): number {
    const [command, subcommand, target, extra] = argv;
    if (command === "keychain") {
        if (subcommand === "set" && target && extra === undefined) return setKeychainSecret(target);
        if (subcommand === "delete" && target && extra === undefined) return deleteKeychainSecret(target);
        if (subcommand === "status" && extra === undefined) return reportKeychainSecretStatus(target);
        if (subcommand === "migrate" && target && extra === undefined) return migrateKeychainSecrets(target);
    }
    throw new Error("usage: install-state auth <env-file> | keychain <set|delete|status|migrate> [target]");
}

function runCli(): void {
    try {
        process.exitCode = cli(process.argv.slice(2));
    } catch (error) {
        writeErrorLine(`install-state: ${errorMessage(error)}`);
        process.exitCode = 1;
    }
}

if (isEntryPoint(import.meta.url)) {
    runCli();
}
