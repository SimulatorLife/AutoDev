export const MAX_GITHUB_RELEASE_BODY_LENGTH = 100_000;

export function formatReleaseBody(notes, context, maxLength) {
    const { firstRelease, repositoryUrl, tag, version } = context;
    const repositoryWebUrl = repositoryUrl
        .replace(/^git@([^:]+):/u, "https://$1/")
        .replace(/^ssh:\/\/git@/u, "https://")
        .replace(/\.git$/u, "");
    const historyUrl = repositoryWebUrl + "/commits/" + encodeURIComponent(tag);
    const body = firstRelease ? `Initial AutoDev release ${version}. See the [full commit history](${historyUrl}).` : notes;
    const notice = [
        "",
        "",
        "> Generated release notes exceeded GitHub's 125,000-character release description limit and were shortened.",
        `> See the [full commit history](${historyUrl}).`
    ].join("\n");

    if (body.length <= maxLength) return body;
    if (maxLength <= notice.length) return notice.slice(0, maxLength);

    const excerpt = body.slice(0, maxLength - notice.length);
    const lineBoundary = excerpt.lastIndexOf("\n");
    const completeLines = lineBoundary > 0 ? excerpt.slice(0, lineBoundary) : excerpt;
    return completeLines + notice;
}
