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
