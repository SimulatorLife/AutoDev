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
    readonly hasPendingChallenge?: boolean;
}

/**
In-place operator action to start a read-only diagnostics identity verification
challenge for an unresolved ChatGPT conversation UUID. Never enrolls the tab for
`/goal` continuation or grants workspace/browser permissions.
*/
export function ChatgptVerificationAction({ conversationUuid, hasPendingChallenge = false }: ChatgptVerificationActionProperties): React.JSX.Element {
    // The same-origin route forwards only the selected canonical operation mode.
    type VerificationOutput =
        AutoDevelopmentOperations["postBeginChatgptConversationVerification"]["responses"][200]["content"]["application/json"]["data"];
    type ManualReceipt = Pick<Extract<VerificationOutput, { readonly mode: "manual" }>, "mode" | "browserConversationId" | "expiresAt" | "prompt">;
    type BrowserReceipt = Pick<
        Extract<VerificationOutput, { readonly mode: "explicit_tab" }>,
        "mode" | "browserConversationId" | "expiresAt" | "submitted"
    >;
    const [pending, setPending] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);
    const [challenge, setChallenge] = React.useState<ManualReceipt | BrowserReceipt | null>(null);

    async function handleGenerate(shouldSubmit: boolean): Promise<void> {
        setPending(true);
        setError(null);
        setChallenge(null);
        try {
            const response = await fetch("/api/mcp-gateway/conversation-verification", {
                method: "POST",
                headers: { "Content-Type": "application/json", Accept: "application/json" },
                body: JSON.stringify({ conversationId: conversationUuid, submit: shouldSubmit })
            });
            const bodyRead = await readBoundedJsonResponse(response, {
                maxBytes: 64 * 1024,
                timeoutMs: 10_000,
                label: "ChatGPT verification challenge response"
            });
            const payload =
                bodyRead.kind === "ok" && bodyRead.data !== null && typeof bodyRead.data === "object"
                    ? (bodyRead.data as Record<string, unknown>)
                    : null;
            if (!payload || !response.ok) {
                const failure = payload?.error as { readonly message?: unknown } | undefined;
                setError(typeof failure?.message === "string" ? failure.message : `Verification could not be started (HTTP ${response.status}).`);
                return;
            }
            const { mode, browserConversationId, expiresAt } = payload;
            if (browserConversationId !== conversationUuid || typeof expiresAt !== "string" || !Number.isFinite(Date.parse(expiresAt))) {
                setError("Verification returned an invalid conversation receipt.");
                return;
            }
            if (shouldSubmit && mode === "explicit_tab" && typeof payload.submitted === "boolean") {
                setChallenge({ mode, browserConversationId, expiresAt, submitted: payload.submitted });
            } else if (!shouldSubmit && mode === "manual" && typeof payload.prompt === "string") {
                setChallenge({ mode, browserConversationId, expiresAt, prompt: payload.prompt });
            } else {
                setError("Verification returned an unexpected result. Check the conversation before retrying.");
            }
        } catch {
            setError("Could not confirm verification. Check the conversation before retrying.");
        } finally {
            setPending(false);
        }
    }

    const replacing = hasPendingChallenge || challenge !== null;
    const verifyButton = React.createElement(
        Button,
        {
            type: "button",
            variant: "secondary",
            disabled: pending,
            onClick: () => {
                void handleGenerate(true);
            }
        },
        pending
            ? React.createElement(LoadingSpinner, { label: "Verifying conversation identity", size: 14 })
            : replacing
              ? "Verify open chat again"
              : "Verify conversation identity in open chat"
    );
    const manualButton = React.createElement(
        Button,
        {
            type: "button",
            variant: "secondary",
            disabled: pending,
            onClick: () => {
                void handleGenerate(false);
            }
        },
        "Generate copyable prompt"
    );
    const copyButton = React.createElement(CopyTextButton, {
        value: challenge?.mode === "manual" ? challenge.prompt : "",
        label: "verification prompt"
    });
    const conversationLinkButton = React.createElement(CopyTextButton, {
        value: "/usage?" + new URLSearchParams({ sessionId: `https://chatgpt.com/c/${conversationUuid}` }),
        label: "conversation link",
        absoluteUrl: true
    });
    const challengeSection =
        challenge?.mode === "manual"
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
            : challenge?.mode === "explicit_tab"
              ? React.createElement(
                    "p",
                    { className: MUTED_BODY_CLASS, role: "status" },
                    challenge.submitted
                        ? "Verification prompt sent to the selected chat. Refresh after it completes. Expires "
                        : "Submission was not confirmed. Check the requested chat before retrying. Expires ",
                    React.createElement(InstantDisplay, { value: challenge.expiresAt, label: "Expires" })
                )
              : null;

    return React.createElement(
        "div",
        { className: `${LIST_PANEL_CLASS} flex flex-col gap-3`, "data-chatgpt-verification": "true" },
        React.createElement(
            "div",
            { className: "flex flex-wrap items-center gap-3" },
            verifyButton,
            manualButton,
            React.createElement(
                "span",
                { className: MUTED_META_CLASS },
                `CLI: pnpm autodev -- operations begin-chatgpt-conversation-verification --conversation-id ${conversationUuid}`
            )
        ),
        React.createElement(
            "p",
            { className: MUTED_META_CLASS },
            "Verification in an open chat sends one read-only prompt to the exact idle conversation."
        ),
        replacing
            ? React.createElement("p", { className: MUTED_META_CLASS }, "A new diagnostics challenge replaces any previous diagnostics challenge.")
            : null,
        error ? React.createElement("p", { className: CALLOUT_ERROR_CLASS, role: "status" }, error) : null,
        challengeSection
    );
}
