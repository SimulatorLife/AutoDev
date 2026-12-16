import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { patchManagedCodeGraphDiscovery } from "@simulatorlife/autodev-runtime/platform/install-materializer";

/**
The anchored upstream regions of the pinned CodeGraphContext 0.6.13
distribution. The managed discovery patch rewrites anchors inside these files,
so the fixture carries the upstream text instead of a paraphrase: a release
that moves an anchor has to fail the patch loudly rather than let the
integration drift.
*/
const UPSTREAM_BUILD_IGNORE_SPEC = [
    "def build_ignore_spec(",
    "    ignore_root: Path,",
    "    default_patterns: list[str],",
    "    explicit_path: Optional[str] = None,",
    ") -> Tuple[CGCIgnoreMatcher, Optional[Path]]:",
    '    """Build CGCIgnoreMatcher using merged default + user .cgcignore patterns.',
    "",
    "    Returns the compiled spec and the discovered/created .cgcignore path.",
    '    """',
    "    local_cgcignore_path = find_cgcignore(ignore_root, explicit_path=None)",
    "    explicit_cgcignore_path = _resolve_explicit_path(ignore_root, explicit_path)",
    "",
    "    if local_cgcignore_path is None:",
    '        local_cgcignore_path = ignore_root / ".cgcignore"',
    "        ensure_default_cgcignore(local_cgcignore_path, default_patterns)",
    "",
    "    merged_user_patterns: list[str] = []",
    "    merged_user_patterns.extend(",
    '        parse_cgcignore_lines(local_cgcignore_path.read_text(encoding="utf-8").splitlines())',
    "    )",
    "",
    "    if (",
    "        explicit_cgcignore_path",
    "        and explicit_cgcignore_path.exists()",
    "        and explicit_cgcignore_path != local_cgcignore_path",
    "    ):",
    "        merged_user_patterns.extend(",
    '            parse_cgcignore_lines(explicit_cgcignore_path.read_text(encoding="utf-8").splitlines())',
    "        )",
    "",
    "    gitignore_patterns: list[str] = []",
    "    gitignore_path = find_gitignore(ignore_root)",
    "    if gitignore_path is not None:",
    "        try:",
    "            gitignore_patterns = parse_cgcignore_lines(",
    '                gitignore_path.read_text(encoding="utf-8").splitlines()',
    "            )",
    "        except OSError as e:",
    '            warning_logger(f"Failed to read {gitignore_path}: {e}")',
    "",
    "    all_patterns = list(default_patterns) + gitignore_patterns + merged_user_patterns",
    "    return CGCIgnoreMatcher(all_patterns, ignore_root), local_cgcignore_path"
].join("\n");

const UPSTREAM_CGCIGNORE = [
    "# src/codegraphcontext/core/cgcignore.py",
    "from pathlib import Path",
    "from typing import Iterable, Optional, Tuple",
    "import re",
    "from ..utils.debug_log import warning_logger",
    "",
    "",
    "def parse_cgcignore_lines(lines: Iterable[str]) -> list[str]:",
    '    """Return valid ignore patterns from raw .cgcignore lines."""',
    "    return []",
    "",
    "",
    "def _resolve_explicit_path(ignore_root: Path, explicit_path: Optional[str]) -> Optional[Path]:",
    '    """Resolve an explicit .cgcignore path relative to *ignore_root*."""',
    "    return Path(explicit_path) if explicit_path else None",
    "",
    "",
    "def find_cgcignore(ignore_root: Path, explicit_path: Optional[str] = None) -> Optional[Path]:",
    '    """Find a repository-local .cgcignore, with explicit path fallback."""',
    "    return None",
    "",
    "",
    "def find_gitignore(ignore_root: Path) -> Optional[Path]:",
    '    """Find the repository .gitignore."""',
    "    return None",
    "",
    "",
    "def ensure_default_cgcignore(path: Path, default_patterns: list[str]) -> None:",
    '    """Create a .cgcignore file with default patterns when it does not exist."""',
    String.raw`    path.write_text("\n".join(default_patterns) + "\n", encoding="utf-8")`,
    "",
    "",
    "class CGCIgnoreMatcher:",
    "    def __init__(self, patterns: list[str], ignore_root: Path) -> None:",
    "        self.patterns = patterns",
    "        self.ignore_root = ignore_root",
    "",
    "    def match_file(self, relative_path: str) -> bool:",
    "        return False",
    "",
    "",
    UPSTREAM_BUILD_IGNORE_SPEC,
    ""
].join("\n");

const UPSTREAM_GRAPH_BUILDER = [
    "# src/codegraphcontext/tools/graph_builder.py",
    "class GraphBuilder:",
    '    """Builds the code graph."""',
    "",
    "    def __init__(self, db_manager, job_manager, loop, graph_name=None):",
    "        self.db_manager = db_manager",
    "        self.job_manager = job_manager",
    "        self.loop = loop",
    "        self.graph_name = graph_name",
    "        self.parsers = {",
    '            ".py": "python",',
    '            ".js": "javascript",',
    '            ".ts": "typescript",',
    '            ".tsx": "tsx",',
    '            ".go": "go",',
    '            ".rs": "rust",',
    "        }"
].join("\n");

const UPSTREAM_CLI_MAIN = [
    "# src/codegraphcontext/cli/main.py",
    "import json",
    "import os",
    "from pathlib import Path",
    "",
    "import typer",
    "",
    "from . import config_manager",
    "",
    "app = typer.Typer()",
    "",
    "",
    "def get_version() -> str:",
    '    return "0.6.13"',
    "",
    "",
    "def _load_credentials(cli_context_flag=None):",
    "    return None",
    "",
    "",
    "def _load_project_mcp_config():",
    '    mcp_file_path = Path.cwd() / "mcp.json"',
    "    if mcp_file_path.exists():",
    "        return {}",
    "    return {}",
    "",
    "",
    "@app.command()",
    "def index(",
    "    path: str = typer.Argument(None),",
    "):",
    '    """Indexes a directory or file."""',
    "    _load_credentials()"
].join("\n");

const UPSTREAM_CONFIG_MANAGER = [
    "# src/codegraphcontext/cli/config_manager.py",
    "from pathlib import Path",
    "",
    'CONFIG_DIR = Path.home() / ".codegraphcontext"',
    "",
    "",
    "class ResolvedContext:",
    "    def __init__(self, mode, context_name, database, db_path, cgcignore_path):",
    "        self.mode = mode",
    "        self.context_name = context_name",
    "        self.database = database",
    "        self.db_path = db_path",
    "        self.cgcignore_path = cgcignore_path",
    "",
    "",
    "def _default_global_db_path(database: str) -> str:",
    '    return str(CONFIG_DIR / "global" / "db" / database)',
    "",
    "",
    "def resolve_context(cli_context=None, cwd=None):",
    '    """Determine which context / DB to use."""',
    "    cwd = cwd or Path.cwd()",
    "",
    "    # --- 1. Explicit CLI flag ---",
    "    if cli_context:",
    '        raise ValueError("named context is not supported here")',
    "    return ResolvedContext(",
    '        mode="global", context_name="", database="falkordb",',
    '        db_path="", cgcignore_path=str(CONFIG_DIR / "global" / ".cgcignore"),',
    "    )"
].join("\n");

const UPSTREAM_DISCOVERY = [
    "# src/codegraphcontext/tools/indexing/discovery.py",
    "import os",
    "from pathlib import Path",
    "",
    "from ...core.cgcignore import build_ignore_spec",
    "from ...utils.debug_log import debug_log, warning_logger",
    "",
    "",
    "def safe_walk(path: Path, spec=None, ignore_dirs=None, ignore_root=None):",
    "    discovered_files = []",
    "",
    "    def onerror(err: OSError):",
    '        warning_logger(f"Access error during walk, skipping: {err}")',
    "",
    "    for root_str, dirs, files in os.walk(str(path), topdown=True, onerror=onerror):",
    "        root_path = Path(root_str)",
    "",
    "        for f in files:",
    "            discovered_files.append(root_path / f)",
    "",
    "    return discovered_files",
    "",
    "",
    "def discover_files_to_index(path: Path, cgcignore_path=None, supported_extensions=None):",
    "    ignore_root = path.resolve() if path.is_dir() else path.resolve().parent",
    "    spec = None",
    "    try:",
    "        spec, resolved_cgcignore = build_ignore_spec(",
    "            ignore_root=ignore_root,",
    "            default_patterns=[],",
    "            explicit_path=cgcignore_path,",
    "        )",
    "    except OSError as e:",
    '        warning_logger(f"Could not load/create .cgcignore: {e}")',
    "",
    "    all_files = safe_walk(path, spec=spec, ignore_dirs=set(), ignore_root=ignore_root)",
    "    return sorted(all_files, key=lambda file: file.as_posix()), ignore_root"
].join("\n");

const UPSTREAM_CLI_HELPERS = [
    "# src/codegraphcontext/cli/cli_helpers.py",
    "from ..core.database_falkordb import FalkorDBUnavailableError",
    "",
    "",
    "def index_helper(path, context=None, no_progress=False):",
    "    try:",
    "        db_manager.get_driver()",
    "    except Exception as e:",
    "        if isinstance(e, FalkorDBUnavailableError):",
    '            raise RuntimeError("FalkorDB is unavailable") from e',
    "",
    "    async def _await_completion(graph_builder, job_id):",
    "        indexing_task = graph_builder.build_graph_from_path_async(path)",
    "        try:",
    "            async with asyncio.timeout(900):",
    "                await indexing_task",
    "                job = graph_builder.job_manager.get_job(job_id)",
    "                return job",
    "        except Exception as e:",
    "            raise e"
].join("\n");

const UPSTREAM_CORE = [
    "# src/codegraphcontext/core/__init__.py",
    "import os",
    "from pathlib import Path",
    "",
    "",
    "def is_falkordb_usable() -> bool:",
    "    return True",
    "",
    "",
    "def get_database_manager(db_path=None):",
    '    """Factory function to get the appropriate database manager."""',
    "",
    '    db_type = os.getenv("CGC_RUNTIME_DB_TYPE") or os.getenv("DEFAULT_DATABASE")',
    "",
    "    if db_type:",
    '        raise ValueError("unsupported backend")'
].join("\n");

const MANAGED_LOCAL_IGNORE_READ = [
    "    if local_cgcignore_path is not None and local_cgcignore_path.exists():",
    '        if os.getenv("AUTODEV_CGC_MANAGED") == "1" and not local_cgcignore_path.is_file():',
    '            raise OSError("Managed CodeGraphContext ignore file is not a regular file")',
    "        merged_user_patterns.extend(",
    '            parse_cgcignore_lines(local_cgcignore_path.read_text(encoding="utf-8").splitlines())',
    "        )"
].join("\n");

/**
The shape a package carries after an earlier managed integration already
guarded the local ignore read. The rest of that integration is irrelevant
here: the local read is the anchor that moved.
*/
const GUARDED_LOCAL_IGNORE_READ = [
    "    if local_cgcignore_path is not None and local_cgcignore_path.exists():",
    "        merged_user_patterns.extend(",
    '            parse_cgcignore_lines(local_cgcignore_path.read_text(encoding="utf-8").splitlines())',
    "        )"
].join("\n");

/**
The shape this integration itself wrote before it converged: guarded, but the
guard still dereferences a path that may be missing.
*/
const PREVIOUSLY_MANAGED_LOCAL_IGNORE_READ = [
    "    if local_cgcignore_path.exists():",
    "        merged_user_patterns.extend(",
    '            parse_cgcignore_lines(local_cgcignore_path.read_text(encoding="utf-8").splitlines())',
    "        )"
].join("\n");

const UPSTREAM_LOCAL_IGNORE_READ = [
    "    merged_user_patterns.extend(",
    '        parse_cgcignore_lines(local_cgcignore_path.read_text(encoding="utf-8").splitlines())',
    "    )"
].join("\n");

function writePackage(root: string, files: Readonly<Record<string, string>>): void {
    for (const [relative, content] of Object.entries(files)) {
        const file = join(root, relative);
        mkdirSync(join(file, ".."), { recursive: true });
        writeFileSync(file, content, "utf8");
    }
}

function upstreamPackage(root: string, cgcignore: string): void {
    writePackage(root, {
        "tools/graph_builder.py": UPSTREAM_GRAPH_BUILDER,
        "cli/main.py": UPSTREAM_CLI_MAIN,
        "cli/config_manager.py": UPSTREAM_CONFIG_MANAGER,
        "core/cgcignore.py": cgcignore,
        "tools/indexing/discovery.py": UPSTREAM_DISCOVERY,
        "cli/cli_helpers.py": UPSTREAM_CLI_HELPERS,
        "core/__init__.py": UPSTREAM_CORE
    });
}

function fixture(cgcignore: string): { readonly root: string; readonly cleanup: () => void } {
    const root = mkdtempSync(join(tmpdir(), "autodev-cgc-discovery-patch-"));
    upstreamPackage(root, cgcignore);
    return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("the managed discovery patch adopts the pinned upstream ignore read", (t) => {
    const f = fixture(UPSTREAM_CGCIGNORE);
    t.after(f.cleanup);

    patchManagedCodeGraphDiscovery(f.root);
    const patched = readFileSync(join(f.root, "core", "cgcignore.py"), "utf8");
    assert.ok(patched.includes(MANAGED_LOCAL_IGNORE_READ), "the managed local ignore read replaces the upstream read");
    assert.ok(!patched.includes(UPSTREAM_LOCAL_IGNORE_READ), "the unguarded upstream read is gone");
    assert.ok(
        patched.includes('        if not (os.getenv("AUTODEV_CGC_MANAGED") == "1"):\n            ensure_default_cgcignore('),
        "managed discovery does not create a repository .cgcignore"
    );
});

test("the managed discovery patch converges on an already patched ignore read", (t) => {
    const alreadyPatched = UPSTREAM_CGCIGNORE.replace(UPSTREAM_LOCAL_IGNORE_READ, () => GUARDED_LOCAL_IGNORE_READ);
    assert.notEqual(alreadyPatched, UPSTREAM_CGCIGNORE, "the fixture carries the already patched read");
    const f = fixture(alreadyPatched);
    t.after(f.cleanup);

    patchManagedCodeGraphDiscovery(f.root);
    const patched = readFileSync(join(f.root, "core", "cgcignore.py"), "utf8");
    assert.ok(patched.includes(MANAGED_LOCAL_IGNORE_READ), "the already patched read converges on the managed read");
    assert.ok(!patched.includes(GUARDED_LOCAL_IGNORE_READ), "the unguarded managed read is replaced");
});

test("the managed discovery patch reaches the same package from any ignore read shape", (t) => {
    const shapes = [UPSTREAM_LOCAL_IGNORE_READ, GUARDED_LOCAL_IGNORE_READ, PREVIOUSLY_MANAGED_LOCAL_IGNORE_READ];
    const fixtures = shapes.map((shape) => fixture(UPSTREAM_CGCIGNORE.replace(UPSTREAM_LOCAL_IGNORE_READ, () => shape)));
    t.after(() => {
        for (const entry of fixtures) entry.cleanup();
    });

    for (const entry of fixtures) patchManagedCodeGraphDiscovery(entry.root);
    const [upstream, ...rest] = fixtures;
    assert.ok(upstream);
    const expected = readFileSync(join(upstream.root, "core", "cgcignore.py"), "utf8");
    for (const entry of rest) {
        assert.equal(readFileSync(join(entry.root, "core", "cgcignore.py"), "utf8"), expected);
    }
});

test("re-applying the managed discovery patch changes nothing", (t) => {
    const f = fixture(UPSTREAM_CGCIGNORE);
    t.after(f.cleanup);

    patchManagedCodeGraphDiscovery(f.root);
    const patched = new Map<string, string>();
    for (const relative of [
        "tools/graph_builder.py",
        "cli/main.py",
        "cli/config_manager.py",
        "core/cgcignore.py",
        "tools/indexing/discovery.py",
        "cli/cli_helpers.py",
        "core/__init__.py"
    ]) {
        patched.set(relative, readFileSync(join(f.root, relative), "utf8"));
    }

    patchManagedCodeGraphDiscovery(f.root);
    for (const [relative, content] of patched) {
        assert.equal(readFileSync(join(f.root, relative), "utf8"), content, `${relative} is stable`);
    }
});

test("an upstream anchor that moved fails closed and names the file and the anchor", (t) => {
    const moved = UPSTREAM_CGCIGNORE.replace(
        "    gitignore_path = find_gitignore(ignore_root)",
        "    gitignore_path = locate_gitignore(ignore_root)"
    );
    const f = fixture(moved);
    t.after(f.cleanup);

    assert.throws(
        () => patchManagedCodeGraphDiscovery(f.root),
        /Incompatible CodeGraphContext package \(core\/cgcignore\.py\): managed discovery patch target is missing \(repository \.gitignore lookup\)\./u
    );
});

test("a pinned package file that is absent fails closed and names the file", (t) => {
    const f = fixture(UPSTREAM_CGCIGNORE);
    t.after(f.cleanup);
    rmSync(join(f.root, "cli", "config_manager.py"));

    assert.throws(
        () => patchManagedCodeGraphDiscovery(f.root),
        /Incompatible CodeGraphContext package \(cli\/config_manager\.py\): the managed discovery patch target file is missing\./u
    );
});
