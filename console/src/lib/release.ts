import rootPackage from "../../../package.json" with { type: "json" };

const repositoryUrl = rootPackage.repository.url.replace(/\.git$/u, "");

export const releaseVersion = rootPackage.version;
export const releaseUrl = `${repositoryUrl}/releases/tag/v${releaseVersion}`;
