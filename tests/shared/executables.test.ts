import assert from "node:assert/strict";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  codexCliVersion,
  findPnpmGlobalBinary,
  resolveCommandOnPath
} from "@simulatorlife/autodev-runtime/shared/executables";

/**
A home directory with nothing in it, so every lookup in a test starts from
a known-empty machine rather than the one the test runs on.
*/
function homeFixture(): { home: string; cleanup: () => void } {
  const home = mkdtempSync(join(tmpdir(), "autodev-copilot-home-"));
  return {
    home,
    cleanup: () => rmSync(home, { recursive: true, force: true })
  };
}

function installExecutable(path: string): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

/**
A Codex CLI that reports the given version, or one that reports no version
at all when the version is null.
*/
function installCodex(path: string, version: string | null): string {
  mkdirSync(join(path, ".."), { recursive: true });
  const script =
    version === null
      ? `#!/bin/sh\nexit 0\n`
      : `#!/bin/sh\necho 'codex-cli ${version}'\n`;
  writeFileSync(path, script, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

/**
A Runtime layout holding a private copy of the resolver module, so the test
controls the package symlink it resolves through while that one module
instance stays loaded -- the way the long-lived bridge does across an install.
*/
function runtimeFixture(): {
  root: string;
  load: () => Promise<
    typeof import("@simulatorlife/autodev-runtime/shared/executables")
  >;
  installPackage: (name: string) => string;
  linkPackage: (name: string) => void;
  cleanup: () => void;
} {
  const root = mkdtempSync(join(tmpdir(), "autodev-opencli-runtime-"));
  const moduleDir = join(root, "runtime", "src", "shared");
  mkdirSync(moduleDir, { recursive: true });
  const modulePath = join(moduleDir, "executables.ts");
  for (const file of [
    "bundled-plugins.ts",
    "executable-path.ts",
    "executables.ts",
    "subprocess.ts"
  ]) {
    copyFileSync(
      new URL(`../../runtime/src/shared/${file}`, import.meta.url),
      join(moduleDir, file)
    );
  }
  // The copied resolver reads a CLI's version through the Runtime's own
  // command runner, so the fixture needs the dependency that runner imports --
  // the way an installed Runtime's dependency closure has it.
  const modulesDirectory = join(root, "runtime", "node_modules");
  mkdirSync(modulesDirectory, { recursive: true });
  const execaPackage = fileURLToPath(
    new URL("../../runtime/node_modules/execa", import.meta.url)
  );
  symlinkSync(realpathSync(execaPackage), join(modulesDirectory, "execa"));
  const scope = join(modulesDirectory, "@jackwener");
  return {
    root,
    load: () => import(pathToFileURL(modulePath).href),
    installPackage: (name) => {
      const directory = join(root, "store", name);
      mkdirSync(join(directory, "dist", "src"), { recursive: true });
      writeFileSync(
        join(directory, "package.json"),
        JSON.stringify({
          name: "@jackwener/opencli",
          type: "module",
          exports: { ".": "./dist/src/main.js" },
          bin: { opencli: "dist/src/main.js" }
        })
      );
      writeFileSync(join(directory, "dist", "src", "main.js"), "");
      return join(directory, "dist", "src", "main.js");
    },
    linkPackage: (name) => {
      mkdirSync(scope, { recursive: true });
      const link = join(scope, "opencli");
      try {
        unlinkSync(link);
      } catch {
        // First link: nothing to replace.
      }
      symlinkSync(join(root, "store", name), link);
    },
    cleanup: () => rmSync(root, { recursive: true, force: true })
  };
}

test("resolveCommandOnPath locates executable binaries without spawning a shell", (context) => {
  const fixture = homeFixture();
  context.after(fixture.cleanup);
  const binA = join(fixture.home, "bin-a");
  const binB = join(fixture.home, "bin-b");
  const directoryShadow = join(fixture.home, "directory-shadow");
  const executableDirectory = join(directoryShadow, "my-tool");
  const nonExecutable = join(binA, "my-tool");
  const executable = installExecutable(join(binB, "my-tool"));
  mkdirSync(binA);
  mkdirSync(executableDirectory, { recursive: true, mode: 0o755 });
  writeFileSync(nonExecutable, "#!/bin/sh\n", { mode: 0o644 });

  const environment = { PATH: [directoryShadow, binA, binB].join(delimiter) };
  assert.equal(
    resolveCommandOnPath("my-tool", environment),
    executable,
    "directories and non-executable files in earlier PATH entries are skipped"
  );
  assert.equal(resolveCommandOnPath("my-tool", environment.PATH), executable);
  assert.equal(resolveCommandOnPath("missing-tool", environment), null);
  assert.equal(resolveCommandOnPath(executable, {}), executable);
  assert.equal(resolveCommandOnPath(nonExecutable, environment), null);
  assert.equal(resolveCommandOnPath(executableDirectory, environment), null);
});

test("opencli is resolved through the package symlink as it is now, not as it was first resolved", async (t) => {
  const fixture = runtimeFixture();
  t.after(fixture.cleanup);
  const v1 = fixture.installPackage("v1");
  const v2 = fixture.installPackage("v2");
  const { resolveOpencliCommand } = await fixture.load();

  fixture.linkPackage("v1");
  assert.deepEqual(resolveOpencliCommand({}), {
    command: process.execPath,
    args: [realpathSync(v1)]
  });

  // pnpm install swaps the symlink under the running process.
  fixture.linkPackage("v2");
  assert.deepEqual(resolveOpencliCommand({}), {
    command: process.execPath,
    args: [realpathSync(v2)]
  });
});

test("a missing opencli package is reported as not installed", async (t) => {
  const fixture = runtimeFixture();
  t.after(fixture.cleanup);
  const { resolveOpencliCommand, findOpencliCommand } = await fixture.load();
  assert.throws(() => resolveOpencliCommand({}), /opencli is not installed/);
  assert.equal(findOpencliCommand({}), null);

  // A package whose bin entry was not built is a different, named failure.
  const entry = fixture.installPackage("broken");
  fixture.linkPackage("broken");
  rmSync(entry);
  assert.throws(() => resolveOpencliCommand({}), /entry point is missing/);
});

test("OPENCLI_BIN still wins over the package", async (t) => {
  const fixture = runtimeFixture();
  t.after(fixture.cleanup);
  fixture.installPackage("v1");
  fixture.linkPackage("v1");
  const binary = installExecutable(join(fixture.root, "bin", "opencli"));
  const { resolveOpencliCommand } = await fixture.load();
  assert.deepEqual(resolveOpencliCommand({ OPENCLI_BIN: binary }), {
    command: binary,
    args: []
  });
  assert.throws(
    () => resolveOpencliCommand({ OPENCLI_BIN: join(fixture.root, "nope") }),
    /opencli is not executable/
  );
});

const managedClis = [
  { name: "codex", packageName: "@openai/codex", override: "CODEX_BIN", lookup: "findCodexBinary" },
  { name: "claude", packageName: "@anthropic-ai/claude-code", override: "CLAUDE_BIN", lookup: "findClaudeBinary" },
  { name: "copilot", packageName: "@github/copilot", override: "COPILOT_BIN", lookup: "findCopilotBinary" },
  { name: "mcode", packageName: "@minimax-ai/code", override: "MCODE_BIN", lookup: "findMcodeBinary" }
] as const;

test("agent CLIs resolve only their Runtime package, with explicit overrides", async (t) => {
  const fixture = runtimeFixture();
  t.after(fixture.cleanup);
  const runtime = await fixture.load();
  const external = join(fixture.root, "external-bin");
  const pnpmHome = join(fixture.root, "global");
  const home = join(fixture.root, "home");
  const environment = { PATH: external, HOME: home, PNPM_HOME: pnpmHome };

  for (const cli of managedClis) {
    const lookup = runtime[cli.lookup];
    const global = installExecutable(join(external, cli.name));
    installExecutable(join(pnpmHome, "bin", cli.name));
    installExecutable(join(home, ".local", "bin", cli.name));
    assert.equal(lookup(environment), null, `${cli.name} must not fall back to global executables`);

    const directory = join(fixture.root, "runtime", "node_modules", cli.packageName);
    const entry = installExecutable(join(directory, "bin", cli.name));
    writeFileSync(join(directory, "package.json"), JSON.stringify({
      name: cli.packageName,
      bin: { [cli.name]: `bin/${cli.name}` }
    }));
    assert.equal(lookup(environment), realpathSync(entry));
    assert.equal(lookup({ PATH: "", HOME: home }), realpathSync(entry));
    assert.equal(lookup({ ...environment, [cli.override]: global }), global);
    assert.equal(lookup({ ...environment, [cli.override]: cli.name }), global);

    rmSync(entry);
    assert.equal(lookup(environment), null, "missing package entry is not installed");
  }
});

test("an invalid explicit agent CLI never falls back to another installation", async (t) => {
  const fixture = runtimeFixture();
  t.after(fixture.cleanup);
  const runtime = await fixture.load();
  const missing = join(fixture.root, "missing");
  assert.throws(() => runtime.findCodexBinary({ CODEX_BIN: missing }), /codex CLI is not executable/);
  assert.throws(() => runtime.resolveCodexBinary({ PATH: "" }), /Codex CLI not found/);
  assert.equal(runtime.findClaudeBinary({ CLAUDE_BIN: missing }), null);
  assert.equal(runtime.findCopilotBinary({ COPILOT_BIN: missing }), null);
  assert.equal(runtime.findMcodeBinary({ MCODE_BIN: missing }), null);
});

test("pnpm global lookup is available for separately managed development tools", (t) => {
  const fixture = homeFixture();
  t.after(fixture.cleanup);
  const pnpmHome = join(fixture.home, "pnpm-home");
  const binary = installExecutable(join(pnpmHome, "bin", "pnpm"));
  assert.equal(findPnpmGlobalBinary("pnpm", fixture.home, { PNPM_HOME: pnpmHome }), binary);
});

test("the Codex CLI version is read from the binary itself", (t) => {
  const fixture = homeFixture();
  t.after(fixture.cleanup);
  const binary = installCodex(join(fixture.home, "codex"), "0.154.0");
  assert.equal(codexCliVersion(binary), "0.154.0");
  assert.equal(codexCliVersion(join(fixture.home, "missing")), null);
});
