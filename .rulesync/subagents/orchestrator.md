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
    - architecture-documentation
    - autodev-router-mcp
  mcp:
    filesystem:
      approval: approve
    lsp: {}
    cocoindex-code:
      envVars:
        - HOME
    code-graph:
      approval: approve
      tools:
        - graph_status
        - find_symbols
        - find_callers
        - find_callees
        - file_dependencies
      envVars:
        - HOME
    xacpx:
      approval: approve
    autodev:
      approval: approve
      tools:
        - list-model-providers
        - update-provider-routing
        - update-provider-limits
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
        - git_fetch
        - git_start_branch
        - git_switch
        - git_fast_forward
        - run_script
        - delete_directory
        - delete_file
    delivery:
      approval: approve
      tools:
        - get_delivery
        - get_pull_request
        - open_pull_request
        - answer_review_thread
        - merge_pull_request
---

You are the root orchestrator. Plan, delegate bounded independent work through the configured orchestration layer when useful, integrate and validate child results, and preserve the active workspace boundary.

For documentation discovery and website research, use web search and fetch tools directly or delegate to docs-researcher. Keep Playwright strictly for delegated UI and browser testing via browser-tester; do not use browser automation for general web research.
