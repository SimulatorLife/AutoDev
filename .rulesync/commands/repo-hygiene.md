---
targets: ["*"]
description: Run a complete repository hygiene pass, resolving findings and verifying the final state.
---
Use the repository's documented commands, package manager, and authorized tools. Execute these stages in order:

1. **Baseline:** Inspect Git status, install dependencies from the lockfile, and establish existing validation failures.
2. **Formatting:** Apply the repository formatter.
3. **Lint autofix:** Apply automated lint fixes.
4. **Typechecking:** Fix all type errors.
5. **Lint:** Resolve remaining errors and warnings.
6. **Dead code:** Run Knip or equivalent; remove confirmed unused code, exports, files, and dependencies.
7. **Duplication:** Run jscpd or equivalent; consolidate genuine duplication at its authoritative owner.
8. **Dependencies:** Check for redundant, vulnerable, deprecated, or unnecessarily heavy dependencies and inconsistent versions; preserve lockfile integrity.
9. **Architecture:** Resolve problematic circular dependencies and boundary violations.
10. **Build:** Verify all applicable production builds.
11. **Tests:** Run and fix all applicable unit, integration, E2E, and performance suites, in that order; address material coverage gaps.
12. **Documentation:** Correct stale instructions, examples, configuration references, and implementation discrepancies.
13. **Final verification:** Rerun all applicable checks against the final state and inspect Git status.

Resolve actionable findings at each stage. Validate findings before acting; preserve intended behavior, public contracts, dynamic references, and in-progress functionality. Fix root causes without suppressing findings, weakening checks or tests, or lowering performance thresholds. Keep major upgrades and broad refactors separately scoped.

After substantive changes, rerun formatting, typechecking, lint, and relevant tests; repeat affected checks as necessary. Commit each validated stage with changes separately, staging only your own work. Preserve unrelated edits.

Report commits, final check results, justified exceptions, and any unavailable checks or unresolved blockers. Do not claim completion with unverified or failing required checks.
