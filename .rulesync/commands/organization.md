---
targets: ["*"]
description: Improve ownership and organization by making one small structural improvement at the proper owner.
---
Improve ownership and organization in the codebase. Identify one cohesive ownership/organizational problem in the target repository: related logic split across the wrong files, a module with a mismatched responsibility, or a public surface broader than necessary. Trace callers and tests, then make one structural improvement at the proper owner. Preserve behavior, avoid transitional wrappers, and add focused validation for the moved responsibility.
