/**
The argument AutoDev's Codex hook projection appends to every hook command.

Two layers need this one literal and neither can reach the other. The
platform layer projects the hooks into the user's Codex configuration and
appends the argument to each command it writes, while the hooks layer reads
the argument back to recognise that a session is an enrolled root rather
than an unmanaged host chat. The platform layer is kept below the hooks
layer by the architecture policy, so the argument itself lives here, in the
shared layer, where both read it from one place and the projection and the
recognition can never disagree about its spelling.
*/
export const CODEX_HOST_ARGUMENT = "--client=codex";

/**
The command a declared hook runs once projected into the user's Codex
configuration. The installer writes this form, and the Control API compares
the declaration against the applied projection in this form, so the desired
and observed hook generations describe the same commands.
*/
export function codexProjectedHookCommand(command: string): string {
    return `${command} ${CODEX_HOST_ARGUMENT}`;
}
