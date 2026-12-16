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

function replaceRequired(source: string, before: string, after: string): string {
    if (source.includes(after)) return source;
    if (!source.includes(before)) throw new Error("Incompatible CodeGraphContext package: managed discovery patch target is missing.");
    return source.replace(before, () => after);
}

function patchParserRegistry(source: string): string {
    const marker = "    AUTODEV_PARSER_REGISTRY = ";
    if (source.includes(marker)) return source;
    const start = source.indexOf("        self.parsers = {");
    const end = source.indexOf("\n        }", start);
    if (start === -1 || end === -1) throw new Error("Incompatible CodeGraphContext parser registry.");
    const assignment = source.slice(start, end + "\n        }".length);
    const registry = assignment.replace("        self.parsers = ", () => marker).replaceAll("\n        ", "\n    ");
    return replaceRequired(
        source.replace(assignment, "        self.parsers = dict(self.AUTODEV_PARSER_REGISTRY)"),
        "    def __init__(",
        registry + "\n\n    def __init__("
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

function patchCli(source: string): string {
    const command = "@app.command()\ndef index(";
    const patched = replaceRequired(source, command, CLI_INVENTORY + command);
    return replaceRequired(patched, "    if mcp_file_path.exists():", `    if mcp_file_path.exists() and not (${MANAGED}):`);
}

function patchContext(source: string): string {
    const target = "    # --- 1. Explicit CLI flag ---";
    return replaceRequired(
        source,
        target,
        `    if ${MANAGED}:
        return ResolvedContext(
            mode="global", context_name="", database="falkordb",
            db_path=_default_global_db_path("falkordb"),
            cgcignore_path=str(CONFIG_DIR / ".cgcignore"),
        )

` + target
    );
}

function patchIgnore(source: string): string {
    let result = replaceRequired(source, "import re\n", "import re\nimport os\n");
    result = replaceRequired(
        result,
        "        ensure_default_cgcignore(local_cgcignore_path, default_patterns)",
        `        if not (${MANAGED}):
            ensure_default_cgcignore(local_cgcignore_path, default_patterns)`
    );
    const readLocal = [
        "    merged_user_patterns.extend(",
        '        parse_cgcignore_lines(local_cgcignore_path.read_text(encoding="utf-8").splitlines())',
        "    )"
    ].join("\n");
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
    ` + localTarget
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
    ` + gitTarget
    );
    const readFailure = '            warning_logger(f"Failed to read {gitignore_path}: {e}")';
    result = replaceRequired(
        result,
        readFailure,
        `            if ${MANAGED}:
                raise
` + readFailure
    );
    return replaceRequired(
        result,
        readLocal,
        "    if local_cgcignore_path.exists():\n" +
            readLocal
                .split("\n")
                .map((line) => " ".repeat(4) + line)
                .join("\n")
    );
}

function patchDiscovery(source: string): string {
    const accessError = '        warning_logger(f"Access error during walk, skipping: {err}")';
    let result = replaceRequired(
        source,
        accessError,
        `        if ${MANAGED}:
            raise err
` + accessError
    );
    result = replaceRequired(
        result,
        "            discovered_files.append(root_path / f)",
        `            candidate = root_path / f
            if ${MANAGED} and candidate.is_symlink():
                continue
            discovered_files.append(candidate)`
    );
    const ignoreError = '        warning_logger(f"Could not load/create .cgcignore: {e}")';
    return replaceRequired(
        result,
        ignoreError,
        `        if ${MANAGED}:
            raise
` + ignoreError
    );
}

function patchDatabaseFactory(source: string): string {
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

` + target
    );
}

function patchIndexCompletion(source: string): string {
    const fallback = "        if isinstance(e, FalkorDBUnavailableError):";
    const patched = replaceRequired(
        source,
        fallback,
        `        if ${MANAGED}:
            raise
` + fallback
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
                job = graph_builder.job_manager.get_job(job_id)`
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
    const changes = transforms.map(([relative, transform]) => {
        const file = path.join(packageDirectory, relative);
        const original = readFileSync(file, "utf8");
        return { file, original, patched: transform(original) };
    });
    for (const { file, original, patched } of changes) {
        if (original !== patched) atomicWriteSync(file, patched);
    }
}
