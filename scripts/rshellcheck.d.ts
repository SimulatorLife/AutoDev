// @kjanat/rshellcheck ships its runtime entry point without TypeScript declarations.
declare module "@kjanat/rshellcheck" {
    export function binaryPath(platform?: NodeJS.Platform, arch?: NodeJS.Architecture): string;
}
