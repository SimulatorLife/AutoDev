---
targets: ["*"]
description: Reduce one focused, high-value instance of duplicated logic, configuration, or test behavior at its authoritative owner.
---
Reduce duplication in the codebase; make it DRY. Inspect the target repository for one focused, high-value instance of duplicated logic, configuration, or test behavior. Trace the owning abstraction before editing. Consolidate/de-dupe the duplication at its authoritative owner (e.g. by reusing existing code or introducing one justified shared abstraction) without adding compatibility wrappers or broad unrelated refactoring.

If available, use the target repository's documented duplication report or a targeted search to identify clusters of duplicated logic/code. Do not depend on a workflow-provided report variable or assume a particular lint/duplication-check command.

Preserve behavior, add or update focused tests, and update documentation when the public behavior or architecture changes.