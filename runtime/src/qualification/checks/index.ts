/**
The qualification check registry.

The order is the order the areas are declared in, so a report reads in the
same order every time and the first failing area is the first thing an
operator sees.
*/
import type { QualificationCheck } from "../types.ts";
import { browserChecks } from "./browser.ts";
import { commandsChecks } from "./commands.ts";
import { configChecks } from "./config.ts";
import { gatewayChecks } from "./gateway.ts";
import { gatewayToolChecks } from "./gateway-tools.ts";
import { goalChecks } from "./goals.ts";
import { identityChecks } from "./identity.ts";
import { routingChecks } from "./routing.ts";
import { runtimeChecks } from "./runtime.ts";
import { workspaceChecks } from "./workspaces.ts";
import { xacpxChecks } from "./xacpx.ts";

const QUALIFICATION_CHECKS: readonly QualificationCheck[] = [
    ...runtimeChecks,
    ...configChecks,
    ...gatewayChecks,
    ...gatewayToolChecks,
    ...identityChecks,
    ...routingChecks,
    ...xacpxChecks,
    ...commandsChecks,
    ...goalChecks,
    ...workspaceChecks,
    ...browserChecks
];

/**
The registry the runner uses.
*/
export function defaultQualificationChecks(): readonly QualificationCheck[] {
    return QUALIFICATION_CHECKS;
}
