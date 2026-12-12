/**
The mount path of the Control API's Incur operation gateway.

The Runtime serves its first-party operations under this prefix, and the
Console reaches them by the same path. It is a contract between the two, so
Core owns it: a caller that only knows the Control API contract must not
depend on the Runtime module that serves it.
*/
export const CONTROL_API_OPERATIONS_PATH = "/control/operations";
