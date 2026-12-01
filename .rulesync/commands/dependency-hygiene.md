---
targets: ["*"]
description: Improve dependency hygiene by removing or updating one safe, evidence-backed unused or redundant entry.
---

# Improve dependency hygiene

Audit the target repository's documented dependency manifests and lockfiles for one safe, evidence-backed hygiene improvement:
- an unused/redundant dependency to remove
- a deprecated API use to upgrade/migrate
- an inconsistent version constraint
- a duplicated version number that should be single-sourced/catalog-owned
- a pinned version that should be loosened to allow updates

Do not assume a language, package manager, or manifest filename. Remove or update only what you can prove is safe, preserve lockfile integrity, and run the repository's documented install/build/test checks. Avoid adding heavy dependencies or unrelated tooling changes.
