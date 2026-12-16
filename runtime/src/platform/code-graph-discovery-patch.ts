/**
Narrow integration with pinned CGC discovery. The graph builder and the
read-only inventory use the same parser registry, ignore policy and context.
Keep the patch fail-closed: an incompatible upstream package cannot certify
current coverage via a different file inventory.
*/
import { readFileSync } from "node:fs";
import path from "node:path";

import { atomicWriteSync } from "@simulatorlife/autodev-data/files";

const MANAGED = 'os.getenv("AUTODEV_CGC_MANAGED") == "1"';
const INVENTORY_COMMAND = "autodev-inventory";

/**
The upstream file a transformation belongs to. It travels with every
replacement so an incompatible package names the file and the anchor that
moved instead of failing with a generic message.
*/
interface PatchContext {
    readonly relativePath: string;
}

interface PatchTarget extends PatchContext {
    readonly label: string;
}

function anchor(context: PatchContext, label: string): PatchTarget {
    return { relativePath: context.relativePath, label };
}

/**
The failure an operator has to act on: which file of the pinned package no
longer carries the upstream text this integration patches, and which anchor in
it moved.
*/
function missingTarget(target: PatchTarget): Error {
    return new Error(
        `Incompatible CodeGraphContext package (${target.relativePath}): managed discovery patch target is missing (${target.label}). ` +
            "Reinstall the pinned CodeGraphContext package to restore the upstream file this integration patches."
    );
}

function replaceRequired(source: string, before: string, after: string, target: PatchTarget): string {
    if (source.includes(after)) return source;
    if (!source.includes(before)) throw missingTarget(target);
    return source.replace(before, () => after);
}

/**
A transformation several upstream or already-patched shapes converge on. The
first shape present is adopted, a package that already carries the managed
result is left untouched, and a package that carries none of the shapes fails
closed instead of silently keeping a different behaviour.
*/
interface Convergence {
    readonly before: string;
    readonly after: string;
}

function replaceConverging(source: string, convergences: readonly Convergence[], target: PatchTarget): string {
    if (convergences.some((convergence) => source.includes(convergence.after))) return source;
    const convergence = convergences.find((candidate) => source.includes(candidate.before));
    if (!convergence) throw missingTarget(target);
    return source.replace(convergence.before, () => convergence.after);
}

function patchParserRegistry(source: string, context: PatchContext): string {
    const marker = "    AUTODEV_PARSER_REGISTRY = ";
    if (source.includes(marker)) return source;
    const start = source.indexOf("        self.parsers = {");
    const end = source.indexOf("\n        }", start);
    if (start === -1 || end === -1) throw missingTarget(anchor(context, "parser registry literal"));
    const assignment = source.slice(start, end + "\n        }".length);
    const registry = assignment.replace("        self.parsers = ", () => marker).replaceAll("\n        ", "\n    ");
    return replaceRequired(
        source.replace(assignment, "        self.parsers = dict(self.AUTODEV_PARSER_REGISTRY)"),
        "    def __init__(",
        registry + "\n\n    def __init__(",
        anchor(context, "parser registry class attribute")
    );
}

const CLI_INVENTORY = String.raw`
@app.command("${INVENTORY_COMMAND}", hidden=True)
def autodev_inventory(path: str):
    """Read the exact managed indexer's file inventory without opening a graph."""
    import hashlib
    import stat
    from codegraphcontext.tools.graph_builder import GraphBuilder
    from codegraphcontext.tools.indexing.discovery import discover_files_to_index
    if not (${MANAGED}):
        raise typer.Exit(code=1)
    _load_credentials()
    root = Path(path).resolve(strict=True)

    def discover():
        ctx = config_manager.resolve_context(cwd=root)
        files, _ = discover_files_to_index(
            root, cgcignore_path=ctx.cgcignore_path,
            supported_extensions=set(GraphBuilder.AUTODEV_PARSER_REGISTRY),
        )
        return sorted(files)

    def identity(info):
        return (info.st_dev, info.st_ino, info.st_size, info.st_mode, info.st_mtime_ns, info.st_ctime_ns)

    def index_config():
        config = config_manager.load_config()
        keys = (
            "INDEX_SOURCE", "INDEX_VARIABLES", "SKIP_EXTERNAL_RESOLUTION",
            "MAX_FILE_SIZE_MB", "IGNORE_TEST_FILES", "IGNORE_HIDDEN_FILES", "MAX_DEPTH",
            "IGNORE_DIRS", "ENABLE_VECTOR_RESOLVE", "ENABLE_INHERIT_RESOLVE",
            "CGC_EMBEDDING_MODEL", "REDACT_SECRETS",
        )
        return [(key, config.get(key)) for key in keys]

    config = index_config()
    files = discover()
    digest = hashlib.sha256(b"autodev-cgc-inventory-v1\0")
    digest.update(get_version().encode("utf-8"))
    digest.update(json.dumps(config).encode("utf-8"))
    paths = []
    observations = []
    for file in files:
        relative = file.relative_to(root).as_posix()
        if file.resolve(strict=True) != file or file.is_symlink():
            raise RuntimeError("Managed CodeGraphContext discovery escaped the repository")
        before = file.stat(follow_symlinks=False)
        if not stat.S_ISREG(before.st_mode):
            raise RuntimeError("Managed CodeGraphContext discovered a non-regular file")
        with os.fdopen(os.open(file, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)), "rb") as stream:
            opened = os.fstat(stream.fileno())
            if identity(before) != identity(opened):
                raise RuntimeError("Managed CodeGraphContext input changed during observation")
            content = hashlib.sha256()
            remaining = opened.st_size
            while remaining:
                chunk = stream.read(min(remaining, 65536))
                if not chunk:
                    raise RuntimeError("Managed CodeGraphContext input changed during observation")
                remaining -= len(chunk)
                content.update(chunk)
            if stream.read(1) or identity(opened) != identity(os.fstat(stream.fileno())):
                raise RuntimeError("Managed CodeGraphContext input changed during observation")
        paths.append(relative)
        observations.append((file, identity(before)))
        digest.update(json.dumps([relative, content.hexdigest()]).encode("utf-8"))
    if index_config() != config or discover() != files or any(
        file.resolve(strict=True) != file or identity(file.stat(follow_symlinks=False)) != observed
        for file, observed in observations
    ):
        raise RuntimeError("Managed CodeGraphContext inventory changed during observation")
    code_files = sum(file.suffix in GraphBuilder.AUTODEV_PARSER_REGISTRY for file in files)
    print("AUTODEV_CGC_INVENTORY=" + json.dumps({
        "stamp": digest.hexdigest(), "paths": paths, "codeFiles": code_files,
    }, ensure_ascii=True))


`;

function patchCli(source: string, context: PatchContext): string {
    const command = "@app.command()\ndef index(";
    const patched = replaceRequired(source, command, CLI_INVENTORY + command, anchor(context, "index command declaration"));
    return replaceRequired(
        patched,
        "    if mcp_file_path.exists():",
        `    if mcp_file_path.exists() and not (${MANAGED}):`,
        anchor(context, "project mcp.json lookup")
    );
}

function patchContext(source: string, context: PatchContext): string {
    const declaration = "    # --- 1. Explicit CLI flag ---";
    return replaceRequired(
        source,
        declaration,
        `    if ${MANAGED}:
        return ResolvedContext(
            mode="global", context_name="", database="falkordb",
            db_path=_default_global_db_path("falkordb"),
            cgcignore_path=str(CONFIG_DIR / ".cgcignore"),
        )

` + declaration,
        anchor(context, "context resolution order")
    );
}

/**
The local ignore read converges from the shapes the pinned package can carry.
Upstream 0.6.13 reads the file without a guard, an earlier managed integration
guarded the read, and this integration previously wrote a guard that still
dereferenced a missing path. All three converge on one managed shape that
never dereferences a missing path and refuses a local ignore file that is not
a regular file.
*/
const LOCAL_IGNORE_EXTEND = "merged_user_patterns.extend(";
const LOCAL_IGNORE_PARSE = 'parse_cgcignore_lines(local_cgcignore_path.read_text(encoding="utf-8").splitlines())';
const LOCAL_IGNORE_GUARD = "    if local_cgcignore_path is not None and local_cgcignore_path.exists():";

/**
The upstream local ignore read at the given indentation: the statement that
extends the merged patterns and the read it performs.
*/
function localIgnoreRead(indent: number): string {
    const padding = " ".repeat(indent);
    return [padding + LOCAL_IGNORE_EXTEND, padding + " ".repeat(4) + LOCAL_IGNORE_PARSE, padding + ")"].join("\n");
}

const LOCAL_IGNORE_READ_UPSTREAM = localIgnoreRead(4);

const LOCAL_IGNORE_READ_GUARDED = [LOCAL_IGNORE_GUARD, localIgnoreRead(8)].join("\n");

const LOCAL_IGNORE_READ_PREVIOUSLY_MANAGED = ["    if local_cgcignore_path.exists():", localIgnoreRead(8)].join("\n");

const MANAGED_LOCAL_IGNORE_READ = [
    LOCAL_IGNORE_GUARD,
    "        if " + MANAGED + " and not local_cgcignore_path.is_file():",
    '            raise OSError("Managed CodeGraphContext ignore file is not a regular file")',
    localIgnoreRead(8)
].join("\n");

function patchIgnore(source: string, context: PatchContext): string {
    let result = replaceRequired(source, "import re\n", "import re\nimport os\n", anchor(context, "module imports"));
    result = replaceRequired(
        result,
        "        ensure_default_cgcignore(local_cgcignore_path, default_patterns)",
        `        if not (${MANAGED}):
            ensure_default_cgcignore(local_cgcignore_path, default_patterns)`,
        anchor(context, "default .cgcignore creation")
    );
    // Confine ignore files to the admitted root for nested workspaces.
    const localTarget = "    local_cgcignore_path = find_cgcignore(ignore_root, explicit_path=None)";
    result = replaceRequired(
        result,
        localTarget,
        `    if ${MANAGED}:
        candidate = ignore_root / ".cgcignore"
        if candidate.is_symlink():
            raise OSError("Managed CodeGraphContext ignore file is a symlink")
        local_cgcignore_path = candidate if candidate.is_file() else None
    else:
    ` + localTarget,
        anchor(context, "local .cgcignore lookup")
    );
    const gitTarget = "    gitignore_path = find_gitignore(ignore_root)";
    result = replaceRequired(
        result,
        gitTarget,
        `    if ${MANAGED}:
        candidate = ignore_root / ".gitignore"
        if candidate.is_symlink():
            raise OSError("Managed CodeGraphContext ignore file is a symlink")
        gitignore_path = candidate if candidate.is_file() else None
    else:
    ` + gitTarget,
        anchor(context, "repository .gitignore lookup")
    );
    const readFailure = '            warning_logger(f"Failed to read {gitignore_path}: {e}")';
    result = replaceRequired(
        result,
        readFailure,
        `            if ${MANAGED}:
                raise
` + readFailure,
        anchor(context, "repository .gitignore read failure")
    );
    return replaceConverging(
        result,
        [
            { before: LOCAL_IGNORE_READ_UPSTREAM, after: MANAGED_LOCAL_IGNORE_READ },
            { before: LOCAL_IGNORE_READ_GUARDED, after: MANAGED_LOCAL_IGNORE_READ },
            { before: LOCAL_IGNORE_READ_PREVIOUSLY_MANAGED, after: MANAGED_LOCAL_IGNORE_READ }
        ],
        anchor(context, "local .cgcignore read")
    );
}

function patchDiscovery(source: string, context: PatchContext): string {
    const accessError = '        warning_logger(f"Access error during walk, skipping: {err}")';
    let result = replaceRequired(
        source,
        accessError,
        `        if ${MANAGED}:
            raise err
` + accessError,
        anchor(context, "walk access error handler")
    );
    result = replaceRequired(
        result,
        "            discovered_files.append(root_path / f)",
        `            candidate = root_path / f
            if ${MANAGED} and candidate.is_symlink():
                continue
            discovered_files.append(candidate)`,
        anchor(context, "discovered file collection")
    );
    const ignoreError = '        warning_logger(f"Could not load/create .cgcignore: {e}")';
    return replaceRequired(
        result,
        ignoreError,
        `        if ${MANAGED}:
            raise
` + ignoreError,
        anchor(context, "ignore specification failure handler")
    );
}

function patchDatabaseFactory(source: string, context: PatchContext): string {
    const target = '    db_type = os.getenv("CGC_RUNTIME_DB_TYPE") or os.getenv("DEFAULT_DATABASE")';
    return replaceRequired(
        source,
        target,
        `    if ${MANAGED}:
        if not is_falkordb_usable():
            raise ValueError("Managed CodeGraphContext requires FalkorDB")
        from .database_falkordb import FalkorDBManager
        manager = FalkorDBManager(db_path=db_path)
        manager.get_driver()
        return manager

` + target,
        anchor(context, "database backend selection")
    );
}

function patchIndexCompletion(source: string, context: PatchContext): string {
    const fallback = "        if isinstance(e, FalkorDBUnavailableError):";
    const patched = replaceRequired(
        source,
        fallback,
        `        if ${MANAGED}:
            raise
` + fallback,
        anchor(context, "FalkorDB fallback branch")
    );
    const target = "                await indexing_task\n                job = graph_builder.job_manager.get_job(job_id)";
    return replaceRequired(
        patched,
        target,
        `                await indexing_task
                if ${MANAGED}:
                    summary = graph_builder.last_index_summary
                    if not summary or summary.get("failed_files", 0):
                        raise RuntimeError("Managed CodeGraphContext indexing did not cover every discovered file")
                job = graph_builder.job_manager.get_job(job_id)`,
        anchor(context, "indexing completion summary")
    );
}

/**
Apply every required transformation before writing any package source. The
installer owns this pinned package integration, not individual agents.
*/
export function patchManagedCodeGraphDiscovery(packageDirectory: string): void {
    const transforms = [
        ["tools/graph_builder.py", patchParserRegistry],
        ["cli/main.py", patchCli],
        ["cli/config_manager.py", patchContext],
        ["core/cgcignore.py", patchIgnore],
        ["tools/indexing/discovery.py", patchDiscovery],
        ["cli/cli_helpers.py", patchIndexCompletion],
        ["core/__init__.py", patchDatabaseFactory]
    ] as const;
    const changes = transforms.map(([relativePath, transform]) => {
        const file = path.join(packageDirectory, relativePath);
        let original: string;
        try {
            original = readFileSync(file, "utf8");
        } catch (error) {
            throw new Error(`Incompatible CodeGraphContext package (${relativePath}): the managed discovery patch target file is missing.`, {
                cause: error
            });
        }
        return { file, original, patched: transform(original, { relativePath }) };
    });
    for (const { file, original, patched } of changes) {
        if (original !== patched) atomicWriteSync(file, patched);
    }
}
