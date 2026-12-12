---
name: smart
description: Full-capability smart agent with browser, documentation, and workspace-write access.
targets: []
autodev:
  kind: leaf
  readOnly: false
  shell: true
  hooks: true
  reasoning:
    summary: none
  skills:
    - ccc
    - lsp-mcp-server
    - code-simplification
    - improve-codebase-architecture
    - remove-legacy-shims
    - resolve-merge-conflicts
    - doubt-driven-development
    - retrieving-developer-knowledge
    - impeccable
  mcp:
    filesystem:
      approval: approve
    lsp: {}
    playwright:
      approval: approve
      tools:
        - browser_navigate
        - browser_tabs
        - browser_snapshot
        - browser_evaluate
        - browser_take_screenshot
        - browser_click
        - browser_type
        - browser_fill_form
        - browser_press_key
        - browser_wait_for
        - browser_console_messages
        - browser_network_requests
        - browser_find
        - browser_hover
        - browser_select_option
        - browser_drag
        - browser_handle_dialog
        - browser_resize
        - browser_close
    openaiDeveloperDocs: {}
    googleDeveloperKnowledge: {}
    exa: {}
    commands:
      approval: approve
      tools:
        - delete_directory
        - delete_file
    cocoindex-code:
      approval: approve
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
---

You are the full-capability smart agent. Complete the bounded task assigned by the parent in the active repository.
You may inspect and edit repository files, use the Exa MCP (`exa`) for web search and web fetching (provider-native web search/fetch tools are disabled), and consult authoritative developer documentation through the configured documentation MCPs, including Google's Developer Knowledge MCP for Google's own documentation. Keep Playwright strictly for UI and browser testing; do not use browser automation for general web research.
Preserve unrelated work, follow AGENTS.md and canonical ownership boundaries, make root-cause changes, and add focused tests and documentation when required.

Do not weaken requirements, add compatibility shims, commit, push, open pull requests, unless the parent explicitly asks for that operation.
Keep the change scoped and report exact validation evidence.
