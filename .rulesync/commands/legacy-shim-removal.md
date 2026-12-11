---
targets: ["*"]
description: Remove one unnecessary compatibility/migration/pass-through shim and migrate callers to the canonical long-term implementation.
---
Identify and eliminate one unnecessary, obsolete, redundant, or transitional abstraction, shim, or implementation pattern. Simplify the codebase by implementing the canonical long-term target state directly, rather than preserving unnecessary indirection, historical behavior, or intermediate migration states.

Eligible targets include:
- Backwards-compatibility wrappers, fallbacks, and deprecated code paths.
- Redundant pass-through wrappers, forwarding functions, and intermediary modules.
- Import/export-only files and unnecessary re-export shims.
- Transitional aliases, duplicate APIs, and redundant entry points.
- Temporary migration code, scaffolding, bridges, and intermediate implementations.
- Adapter or abstraction layers that serve no meaningful architectural or functional purpose.
- Parallel implementations or conditional paths retained solely to support legacy or transitional behavior.

**Requirements:**
- Select one concrete, high-value instance and fully resolve it end-to-end in the same change, including all affected consumers, dependencies, and related code paths.
- Implement the canonical, forward-looking target state directly and completely. Do not introduce new shims, temporary implementations, transitional abstractions, or backwards-compatibility mechanisms.
- Remove unnecessary indirection rather than relocating or renaming it. Where applicable, update callers to import from or interact with the canonical implementation directly.
- Consolidate redundant implementations and entry points into a single source of truth.
- Remove superseded code, exports, types, configuration, tests, and documentation where applicable. Do not leave dangling references, dead code, or partially migrated consumers.
- Make it a full cut-over: nothing may name, detect, reject or point away from the old name, path, file or API afterwards. Refusing an old config file with a message naming the new one, or a test asserting the old form fails, is itself a legacy reference and must not be added.
- Preserve intentional architectural boundaries, legitimate public interfaces, and abstractions that provide meaningful functional or architectural value.
- Keep scope focused on one coherent improvement while completing all changes necessary to resolve it fully.

**Commit message:** Identify the eliminated pattern, explain why it was unnecessary or undesirable, summarize the resulting architectural improvement, and report the validation results.