# CLI startup performance

The Runtime CLI startup benchmark runs a separate Node process for each sample and measures a root command's generated help. The shared Data subprocess runner discards command output and enforces a 30-second deadline per sample. The benchmark needs no running AutoDev services.

Run it with:

```sh
pnpm run bench:cli-startup -- --command=gateway --iterations=7
```

The report includes the first sample, minimum, median, p95, and maximum wall time in milliseconds. Compare runs on the same machine and Node version; the first process may include cold filesystem and compile-cache work.

When a top-level command is explicit, the CLI loads only that command group's module graph. Root help and unrecognized commands still load the complete tree so their command inventory stays complete.

Seven-sample runs on the same machine and Node version on 2026-12-21:

| Run          |    First |   Median | Minimum |      p95 |
| ------------ | -------: | -------: | ------: | -------: |
| Before       | 1,674 ms | 1,007 ms |  981 ms | 1,674 ms |
| After, run 1 | 1,337 ms |   775 ms |  760 ms | 1,337 ms |
| After, run 2 | 1,969 ms |   758 ms |  729 ms | 1,969 ms |

Both post-change medians are 23.0–24.7% faster than the baseline. The first sample varied with cold startup work; p95 is the maximum with seven samples.
