---
targets: ["*"]
description: Prioritize reusing existing dependencies instead of maintaining redundant custom code.
---
Prioritize leveraging our existing dependencies instead of maintaining custom implementations of functionality they already provide.

Review the current dependency catalog, installed public APIs, existing integrations, and canonical target-state documentation. Identify opportunities to substantially simplify the architecture, reduce custom code, eliminate duplication, and improve reliability and maintainability.

Pick one high-value opportunity to replace custom code with a dependency-provided implementation. Ensure the replacement is well-tested, documented, and aligned with the target architecture. Avoid introducing new dependencies.