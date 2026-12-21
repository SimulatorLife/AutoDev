/**
The portable Control API authorization contract.

Core owns these contracts because the Runtime that serves the Control API and
every other consumer of the same authorization vocabulary must agree on one
definition. A consumer that declares its own copy drifts from the contract it
serves.
*/
export type ControlApiRole = "viewer" | "operator";

export const CONTROL_API_PLAYTESTING_SERVICE_ROLES = ["playtester", "validator", "root", "operator"] as const;
export type ControlApiPlaytestingServiceRole = (typeof CONTROL_API_PLAYTESTING_SERVICE_ROLES)[number];

/**
Fixed installation identity used by the single-user local Console.
*/
export const LOCAL_CONTROL_API_ACTOR = "autodev-local";

export interface ControlApiActor {
    readonly actor: string;
    readonly role: ControlApiRole;
    /**
  The actor is on the installation's host-admin allowlist.
  */
    readonly hostAdmin?: true;
    /**
  Private Playtesting credential; its route and bound role are enforced.
  */
    readonly playtestingService?: true;
    readonly playtestingServiceRole?: ControlApiPlaytestingServiceRole;
}

export interface ControlApiConfig {
    readonly serviceToken: string;
    readonly viewers: ReadonlySet<string>;
    readonly operators: ReadonlySet<string>;
    readonly hostAdmins: ReadonlySet<string>;
}

export type ControlApiAvailability =
    { readonly enabled: false; readonly reason: string } | { readonly enabled: true; readonly config: ControlApiConfig };

export type ControlApiAuthorization =
    | ({ readonly authorized: true } & ControlApiActor)
    | {
          readonly authorized: false;
          readonly status: number;
          readonly code: string;
          readonly message: string;
      };
