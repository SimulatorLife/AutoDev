/**
The site's MCP app that carries AutoDev's tools.

The shared gateway publishes one surface for every role, and the site reaches
it through the one connector the operator installed. The connector's display
name is what the site's own UI shows and what the transport selects, so
AutoDev defines the name and the operator installs the connector under it.
Which role a conversation acts as is bound per conversation, not per app.
*/

/**
An explicit app name, when the operator installed the connector under another.
*/
export const CHATGPT_MCP_APP_ENV = "AUTODEV_CHATGPT_MCP_APP";
export const DEFAULT_CHATGPT_MCP_APP = "AutoDev";

/**
The name of the app every role's turns attach.
*/
export function resolveChatgptMcpApp(environment: NodeJS.ProcessEnv = process.env): string {
    return environment[CHATGPT_MCP_APP_ENV]?.trim() || DEFAULT_CHATGPT_MCP_APP;
}
