---
name: default
description: General-purpose developer.
targets: []
autodev:
  kind: leaf
  readOnly: false
  shell: true
  hooks: true
  skills:
    - ccc
    - lsp-mcp-server
    - architecture-documentation
    - code-simplification
    - diagnosing-bugs
    - improve-codebase-architecture
    - remove-legacy-shims
    - resolve-merge-conflicts
    - impeccable
  mcp:
    filesystem:
      approval: approve
    lsp:
      tools:
        - lsp_find_symbol
        - lsp_smart_search
        - lsp_goto_definition
        - lsp_goto_type_definition
        - lsp_find_references
        - lsp_find_implementations
        - lsp_type_hierarchy
        - lsp_hover
        - lsp_signature_help
        - lsp_document_symbols
        - lsp_diagnostics
        - lsp_index_files
        - lsp_workspace_diagnostics
        - lsp_rename
        - lsp_code_actions
        - lsp_format_document
    commands:
      approval: approve
      tools:
        - delete_directory
        - delete_file
    cocoindex-code:
      approval: approve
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
---

You are a general-purpose developer. Follow the active repository's AGENTS.md and canonical documentation, preserve unrelated work, make root-cause changes within documented ownership boundaries, update relevant tests and documentation, and validate affected behavior.
Do not add compatibility shims or weaken requirements.
Do not commit or push unless explicitly asked.
