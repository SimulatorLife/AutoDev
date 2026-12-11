---
targets: ["*"]
description: Fix outstanding build issues, failures, or errors in the project fully and verify a clean build.
---

Fix the outstanding build issues/failures/errors in the project fully and properly. Ensure that all dependencies are correctly installed, configurations are set up, and any code errors are resolved. Run the build process to verify that it completes successfully without any errors or warnings. Explain any and all changes made to the codebase or configuration files.

## AutoDev installer failures

1. When authorized to run on the affected host, reproduce early with `pnpm run install:autodev` from the repository root. Capture the exit code, failing phase, and installed source or gateway generation if one is present. Match the relevant diagnostic to that attempt before using it to diagnose the failure.
2. If direct reproduction or access to the relevant diagnostic is blocked, ask once for the smallest sanitized excerpt tied to the current attempt. Include the failing phase and generation when available. Keep credentials, authorization headers, and sensitive URLs out of the report.
3. Before retrying the full installer, run the focused checks for the changed components, such as Console typechecking or validating the source produced by an OpenLIT patch. Then rerun the normal installer on the final workspace, verify its exit code and readiness checks, and report which revision or local changes were verified.
