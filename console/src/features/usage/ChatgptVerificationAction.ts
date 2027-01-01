"use client";

import React from "react";

import { Button } from "../../components/forms/Button.ts";
import { CALLOUT_ERROR_CLASS } from "../../components/layout/Callout.ts";
import { LIST_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { LoadingSpinner } from "../../components/status/LoadingSpinner.ts";
import { CopyTextButton } from "../../components/ui/CopyTextButton.ts";
import { InstantDisplay } from "../../components/ui/InstantDisplay.ts";
import { MUTED_BODY_CLASS, MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import { readBoundedJsonResponse } from "../../lib/bounded-response.ts";
import type { operations as AutoDevelopmentOperations } from "../../lib/server/operations-openapi.ts";

export interface ChatgptVerificationActionProperties {
    readonly conversationUuid: string;
}

/**
In-place operator action to start a read-only diagnostics identity verification
challenge for an unresolved ChatGPT conversation UUID. Never enrolls the tab for
`/goal` continuation or grants workspace/browser permissions.
*/
export function ChatgptVerificationAction({ conversationUuid }: ChatgptVerificationActionProperties): React.JSX.Element {
    /**
    The verification challenge the Console's same-origin route returns.

    The route proxies the Runtime's manual challenge verbatim, and this panel is
    a client component that reads that route's JSON payload. The three fields
    it renders are the manual branch of the generated operation's own output
    type, narrowed and picked from it rather than written out a second time: a
    second copy of that shape could drift from the operation it claims to
    describe. The import is type-only, so the client bundle carries no server
    module.
    */
    type ChatgptVerificationOperationOutput =
        AutoDevelopmentOperations["postBeginChatgptConversationVerification"]["responses"][200]["content"]["application/json"]["data"];
    type ChatgptManualVerificationChallenge = Extract<ChatgptVerificationOperationOutput, { readonly mode: "manual" }>;
    type VerificationChallengeResult = Pick<ChatgptManualVerificationChallenge, "browserConversationId" | "expiresAt" | "prompt">;
    const [pending, setPending] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);
    const [challenge, setChallenge] = React.useState<VerificationChallengeResult | null>(null);

    async function handleGenerate(): Promise<void> {
        setPending(true);
        setError(null);
        try {
            const response = await fetch("/api/mcp-gateway/conversation-verification", {
                method: "POST",
                headers: { "Content-Type": "application/json", Accept: "application/json" },
                body: JSON.stringify({ conversationId: conversationUuid })
            });
            const bodyRead = await readBoundedJsonResponse(response, {
                maxBytes: 64 * 1024,
                timeoutMs: 10_000,
                label: "ChatGPT verification challenge response"
            });
            const payload =
                bodyRead.kind === "ok" && bodyRead.data !== null && typeof bodyRead.data === "object"
                    ? (bodyRead.data as VerificationChallengeResult | { readonly error?: { readonly message?: string } })
                    : null;
            if (!payload || !response.ok || !("prompt" in payload)) {
                const message =
                    payload && "error" in payload && typeof payload.error?.message === "string"
                        ? payload.error.message
                        : `Verification challenge could not be generated (HTTP ${response.status}).`;
                setError(message);
                return;
            }
            setChallenge(payload);
        } catch {
            setError("Could not reach the Console verification route.");
        } finally {
            setPending(false);
        }
    }

    const generateButtonLabel = pending
        ? React.createElement(LoadingSpinner, { label: "Generating verification challenge", size: 14 })
        : "Verify conversation identity";
    const generateButton = React.createElement(
        Button,
        {
            type: "button",
            variant: "secondary",
            disabled: pending,
            onClick: () => {
                void handleGenerate();
            }
        },
        generateButtonLabel
    );
    const copyButton = React.createElement(CopyTextButton, {
        value: challenge?.prompt ?? "",
        label: "verification prompt"
    });
    const conversationLinkButton = React.createElement(CopyTextButton, {
        value: "/usage?" + new URLSearchParams({ sessionId: conversationUuid }),
        label: "conversation link",
        absoluteUrl: true
    });
    const challengeSection = challenge
        ? React.createElement(
              "div",
              { className: "flex flex-col gap-2" },
              React.createElement(
                  "p",
                  { className: MUTED_BODY_CLASS },
                  `Send this single-use prompt once in ChatGPT conversation ${challenge.browserConversationId} before `,
                  React.createElement(InstantDisplay, { value: challenge.expiresAt, label: "Expires" }),
                  `, then reload this page. This verifies read-only diagnostics identity only and does not enable /goal continuation.`
              ),
              React.createElement("pre", { className: "overflow-x-auto rounded border border-border p-3 text-xs select-all" }, challenge.prompt),
              React.createElement("div", { className: "flex flex-wrap items-center gap-3" }, copyButton, conversationLinkButton)
          )
        : null;

    return React.createElement(
        "div",
        { className: `${LIST_PANEL_CLASS} flex flex-col gap-3`, "data-chatgpt-verification": "true" },
        React.createElement(
            "div",
            { className: "flex flex-wrap items-center gap-3" },
            generateButton,
            React.createElement(
                "span",
                { className: MUTED_META_CLASS },
                `CLI: pnpm autodev -- operations begin-chatgpt-conversation-verification --conversation-id ${conversationUuid}`
            )
        ),
        error ? React.createElement("p", { className: CALLOUT_ERROR_CLASS, role: "status" }, error) : null,
        challengeSection
    );
}
