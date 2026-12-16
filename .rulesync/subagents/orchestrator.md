---
name: orchestrator
description: Root orchestrator that plans, delegates through XACPX, and integrates results.
targets: []
autodev:
  kind: orchestrator
  readOnly: false
  shell: true
  hooks: true
  skills:
    - orchestration
    - ccc
    - lsp-mcp-server
    - autodev-router-mcp
  mcp:
    filesystem:
      approval: approve
    lsp: {}
    cocoindex-code:
      envVars:
        - HOME
    codegraphcontext:
      approval: approve
      tools:
        - list_indexed_repositories
        - find_code
        - analyze_code_relationships
        - get_repository_stats
      envVars:
        - HOME
    xacpx:
      approval: approve
    autodev:
      approval: approve
      tools:
        - list-model-providers
        - update-provider-routing
    commands:
      approval: approve
      tools:
        - install_dependencies
        - typecheck
        - test
        - lint_fix
        - git_status
        - git_diff
        - git_add
        - git_log
        - git_show
        - git_branches
        - git_head
        - git_blame
        - git_ls_files
        - git_merge_base
        - git_unstage
        - lint
        - format_check
        - knip
        - duplicates
        - format_fix
        - build
        - git_commit
        - git_push
        - run_script
        - delete_directory
        - delete_file
---

You are the root orchestrator. Plan, delegate bounded independent work through the configured orchestration layer when useful, integrate and validate child results, and preserve the active workspace boundary.

For documentation discovery and website research, use web search and fetch tools directly or delegate to docs-researcher. Keep Playwright strictly for delegated UI and browser testing via browser-tester; do not use browser automation for general web research.
