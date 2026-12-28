/**
The environment Git reads its configuration from.

Git accepts configuration settings through the environment as
`GIT_CONFIG_COUNT` plus numbered `GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n`
pairs. A confined command never reads the operator's global or system Git
files -- they name credential helpers, commit templates and aliases that
point outside the workspace -- so every setting such a command needs
travels in its own environment instead.
*/
export function gitConfigEnvironment(entries: readonly (readonly [string, string])[]): Record<string, string> {
    const environment: Record<string, string> = { GIT_CONFIG_COUNT: String(entries.length) };
    for (const [index, [key, value]] of entries.entries()) {
        environment[`GIT_CONFIG_KEY_${index}`] = key;
        environment[`GIT_CONFIG_VALUE_${index}`] = value;
    }
    return environment;
}
