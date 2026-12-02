---
targets: ["*"]
description: Replace one stringly-typed flag with a typed alternative such as an enum object, constant map, or schema.
---
Replace one "stringly-typed" flag in the codebase. Locate code that branches on raw string literals to determine behaviour. Introduce a typed alternative (enum object, constant map, schema) that centralises valid values, validates inputs, and updates call sites. Add regression coverage showing that invalid strings now fail fast while valid ones keep working. Limit the change to one representative flag or option to keep the diff focused.
