---
targets: ["*"]
description: Audit one confirmed dead-code candidate and remove it with evidence-backed safety.
---
Perform a conservative audit of the repository to locate **confirmed unused/dead or legacy items**, such as:
- Functions, variables, or classes that are never referenced or imported; 
- Files, assets, or documentation sections that are redundant or superseded; 
- Commented-out code blocks; 
- Deprecated configuration settings no longer in effect; 
- Empty directories or files; 
- Empty try/catch or conditional blocks that serve no purpose; 
- Outdated JSDoc comments that no longer correspond to current code behavior; 
- Duplicate definitions that can be safely consolidated.

Only propose removal or consolidation if there is **clear evidence** of obsolescence:
- Verify that the item is not referenced, imported, or required by any active feature, build script, or configuration
- Cross-check recent commits and branches for related changes (e.g., in-flight features or pending integrations)
- Prefer flagging questionable items with inline comments or TODOs over outright deletion if any uncertainty remains

Each change should be:
- **Tightly scoped** (one well-justified cleanup)
- **Non-breaking** (no effect on build, tests, or runtime)
- **Documented** in the commit description, explaining why the removal is safe

If nothing meets the removal criteria, provide a note confirming the audit's no-op completion.