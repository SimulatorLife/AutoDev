/**
Whether a file mode grants permission bits the Runtime refuses.

POSIX platforms enforce `stat.mode`, so a private file or directory is one
whose group and other bits are clear. Windows does not: Node synthesizes the
mode from the read-only attribute (`0o666` or `0o444` for a file, `0o777` for a
directory), so those bits say nothing about who can open the path, whose access
is an ACL Node cannot read. The portable privacy checks read modes through this
predicate, so it measures the platform's real permission model instead of
refusing every Windows path as shared.
*/
const HAS_POSIX_FILE_MODES = process.platform !== "win32";

export function hasModeBits(mode: number, bits: number): boolean {
    return HAS_POSIX_FILE_MODES && (mode & bits) !== 0;
}
