/**
The GitHub Actions workflow states, and the subset of them a write may change.

Core owns this vocabulary. The Control API contract publishes it, the Runtime
reads it to decide whether an observed state is known and whether a write may
change it, and no other module keeps a second copy of the list.
*/
import { z } from "zod";

/**
The states the GitHub Actions API reports for a workflow.

"deleted" is one of them: the API reports it for a workflow that no longer
exists in the repository. It is known, but there is nothing left to change.
*/
export const GITHUB_WORKFLOW_STATES = ["active", "disabled_manually", "disabled_inactivity", "deleted"] as const;

/**
A state the GitHub Actions API reports.
*/
export type GithubWorkflowKnownState = (typeof GITHUB_WORKFLOW_STATES)[number];

/**
The known states a write may change. Every one of them is also a known state.
*/
export const GITHUB_WORKFLOW_MUTABLE_STATES = ["active", "disabled_manually", "disabled_inactivity"] as const;

/**
A known state a write may change.
*/
export type GithubWorkflowMutableState = (typeof GITHUB_WORKFLOW_MUTABLE_STATES)[number];

/**
The state a workflow carries: a state the GitHub Actions API reports, or
"unknown" when GitHub reported something outside that vocabulary.
*/
export type GithubWorkflowState = GithubWorkflowKnownState | "unknown";

const GITHUB_WORKFLOW_STATE_VALUES = [...GITHUB_WORKFLOW_STATES, "unknown"] as const;

/**
The schema of one state the GitHub Actions API reports.
*/
export const githubWorkflowKnownStateSchema = z.enum(GITHUB_WORKFLOW_STATES);

/**
The schema of one state a write may change.
*/
export const githubWorkflowMutableStateSchema = z.enum(GITHUB_WORKFLOW_MUTABLE_STATES);

/**
The schema of one state a workflow carries.
*/
export const githubWorkflowStateSchema = z.enum(GITHUB_WORKFLOW_STATE_VALUES);

/**
Whether the GitHub Actions API reported a state this vocabulary knows.
*/
export function isGithubWorkflowKnownState(value: string | undefined): value is GithubWorkflowKnownState {
    return value !== undefined && githubWorkflowKnownStateSchema.safeParse(value).success;
}

/**
Whether the GitHub Actions API reported a state a write may change.
*/
export function isGithubWorkflowMutableState(value: string | undefined): value is GithubWorkflowMutableState {
    return value !== undefined && githubWorkflowMutableStateSchema.safeParse(value).success;
}
