/**
The routing area: the provider registry the Router allocates from, and the
ingress that serves it.

The registry is read through the Router's own loader, so the qualification
sees exactly the configuration the Router would allocate from rather than a
second parse of the same file.
*/
import { readIngressControlSecret } from "@simulatorlife/autodev-runtime/platform";
import { loadRoutingConfig } from "@simulatorlife/autodev-runtime/router/routing";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import { ingressControlSocketPath, queryIngressStatus } from "@simulatorlife/autodev-runtime/shared/router-ingress-client";

import { blocked, failed, passed, type QualificationCheck } from "../types.ts";

export const routingChecks: readonly QualificationCheck[] = [
    {
        id: "routing.registry",
        area: "routing",
        title: "The provider registry loads and validates",
        run: (context) => {
            let file: string;
            let providers: number;
            try {
                const loaded = loadRoutingConfig(context.environment);
                file = loaded.file;
                providers = Object.keys(loaded.config.providers).length;
            } catch (error) {
                return failed(
                    `The provider registry did not load: ${errorMessage(error)}`,
                    "Fix the provider registry, then qualify again."
                );
            }
            if (providers === 0) {
                return failed(`The provider registry at ${file} registers no provider.`);
            }
            return passed(`The provider registry at ${file} registers ${String(providers)} providers.`);
        }
    },
    {
        id: "routing.service",
        area: "routing",
        title: "The Router serves the routing policy",
        run: async (context) => {
            const token = readIngressControlSecret(context.codexHome);
            if (!token) {
                return blocked("The Router ingress control secret is not installed, so the routing service cannot be asked.");
            }
            const status = await queryIngressStatus(ingressControlSocketPath(context.codexHome), token);
            if (!status) {
                return blocked("The Router ingress is not answering, so no routing decision can be observed.");
            }
            if (!status.ready) {
                return failed("The Router ingress answered but reports that it is not ready to serve routing decisions.");
            }
            return passed(`The Router serves routing decisions from generation ${status.activeGenerationId ?? "an unnamed generation"}.`);
        }
    }
];
