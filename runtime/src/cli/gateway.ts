import { homedir } from "node:os";
import path from "node:path";

import {
    checkGatewayTaskListing,
    checkGatewayTools,
    checkGatewayXacpx,
    type GatewayTaskListingReport,
    type GatewayToolListingReport,
    type GatewayXacpxReport
} from "@simulatorlife/autodev-runtime/platform";

import { enrollChatgptConversation } from "../mcp/chatgpt-browser-continuation.ts";
import { type BrowserTabEnrollmentView, createBrowserEnrollmentStore, toBrowserTabEnrollmentView } from "../mcp/chatgpt-browser-enrollments.ts";
import { createOpenCliChatgptTabDriver } from "../mcp/chatgpt-browser-turns.ts";
import { mcpGatewayDirectory } from "../shared/local-admission.ts";

export interface GatewayCommandBackend {
    checkTasks(): Promise<readonly GatewayTaskListingReport[]>;
    checkTools(): Promise<readonly GatewayToolListingReport[]>;
    checkXacpx(): Promise<readonly GatewayXacpxReport[]>;
    goalTabsList?(): readonly BrowserTabEnrollmentView[];
    goalTabsEnroll?(conversationId: string): Promise<{ readonly enrollment: BrowserTabEnrollmentView; readonly submitted: boolean }>;
    goalTabsRevoke?(enrollmentId: string, reason: string): BrowserTabEnrollmentView | null;
}

function runtimeHome(): string {
    const home = process.env.HOME?.trim() || homedir();
    return process.env.CODEX_HOME?.trim() || path.join(home, ".codex");
}

function openBrowserTabs() {
    const codexHome = runtimeHome();
    return createBrowserEnrollmentStore(path.join(mcpGatewayDirectory(codexHome), "goals"));
}

export const defaultGatewayBackend: GatewayCommandBackend = {
    checkTasks: () => checkGatewayTaskListing(runtimeHome()),
    checkTools: () => checkGatewayTools(runtimeHome()),
    checkXacpx: () => checkGatewayXacpx(runtimeHome(), process.env.HOME?.trim() || homedir()),
    goalTabsList: () => openBrowserTabs().readOperatorView().tabs,
    goalTabsEnroll: async (conversationId) => {
        const enrollments = openBrowserTabs();
        const driver = createOpenCliChatgptTabDriver();
        const { enrollment, submitted } = await enrollChatgptConversation({ enrollments, driver, conversationId });
        return { enrollment: toBrowserTabEnrollmentView(enrollment), submitted };
    },
    goalTabsRevoke: (enrollmentId, reason) => {
        const enrollments = openBrowserTabs();
        const pending = enrollments.revokePendingIdentity(enrollmentId, reason);
        if (pending) return pending;
        const revoked = enrollments.revoke(enrollmentId, reason);
        if (revoked?.pageId) {
            void createOpenCliChatgptTabDriver()
                .unbind({ ...revoked, pageId: revoked.pageId })
                .catch(() => {});
        }
        return revoked && toBrowserTabEnrollmentView(revoked);
    }
};
