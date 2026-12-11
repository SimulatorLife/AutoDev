/**
The Permissions feature's public surface.

The feature is one read-only page over a repository-owned policy, so it has
one entrypoint: the page renders `PermissionsView`.
*/

export { PermissionsView, type PermissionsViewProperties } from "./PermissionsView.ts";
