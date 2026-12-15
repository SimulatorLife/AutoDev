/**
On-disk cache for the compiled form of the Runtime's modules.
*/
import { constants, enableCompileCache } from "node:module";

/**
Whether this process compiles its modules through the on-disk cache.
*/
export type RuntimeCompileCacheStatus = "enabled" | "already-enabled" | "unavailable";

/**
Enable Node's module compile cache for this process.

AutoDev runs from TypeScript sources, so every process that starts compiles
the whole module graph before it can do any work: the command line alone
compiles several hundred modules, and the same compilation is repeated by
every process and every run. The compiled form of an unchanged file is
always the same, so Node can keep it on disk and skip the work on the next
start.

The cache is a cache. A directory that cannot be written or read costs one
compilation and never correctness, so a failure is reported instead of
thrown, and a process that cannot use the cache still runs.

The cache has to be enabled before the modules it should cover are loaded,
because a module that was already compiled is compiled again. The directory
is Node's default under the operating system's temporary directory, unless
`NODE_COMPILE_CACHE` names one, which is how a caller that wants the cache
somewhere else says so.
*/
export function enableRuntimeCompileCache(): RuntimeCompileCacheStatus {
    try {
        const result = enableCompileCache();
        if (result.status === constants.compileCacheStatus.ALREADY_ENABLED) return "already-enabled";
        return result.status === constants.compileCacheStatus.ENABLED ? "enabled" : "unavailable";
    } catch {
        return "unavailable";
    }
}
