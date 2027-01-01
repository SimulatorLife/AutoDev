# Managed worker benchmark

`pnpm run bench:managed-worker` compares workers on the same small task. It starts no worker and changes no provider priority: it writes the fixture, checks the finished work and compares the results, and the run itself is an ordinary XACPX delegation. A run spends the provider's quota or money, so an operator decides when to submit one.

| Variant | Role       | Task                                                           | Passes when                                                |
| ------- | ---------- | -------------------------------------------------------------- | ---------------------------------------------------------- |
| `edit`  | `worker`   | Fix one function in one file                                   | The fixture's test passes and only that file changed       |
| `read`  | `explorer` | Add up a value from eight files                                | The answer states the sum and nothing changed              |
| `tools` | `worker`   | Change one line in each of eight files, reading each one first | Each file has exactly that change and nothing else changed |

1. **Prepare.** Each run needs a new folder inside the workspace of the orchestrator that will delegate it. In this repository `tmp/` is ignored by Git.

    ```sh
    pnpm run bench:managed-worker -- prepare --variant=edit --directory=tmp/bench/edit-1 --provider=lattice --model=gemma-4-12b
    ```

    The answer holds the fixture's commit, which is the same for every run, and the arguments for `delegate_request`. `routingConstraint` names the exact provider, so a provider that is not available is refused instead of replaced. `parallel` gives the task a worker session of its own, which keeps its usage apart.

2. **Run.** Have the orchestrator delegate those arguments unchanged and wait for the task to finish. For concurrency, prepare several folders and delegate them together.

3. **Record.** Add the task to a results file. For `read`, pass the worker's reply with `--answer`.

    ```sh
    pnpm run bench:managed-worker -- record --variant=edit --directory=tmp/bench/edit-1 --task-id=<task id> --results=tmp/bench/results.jsonl
    ```

4. **Compare.**

    ```sh
    pnpm run bench:managed-worker -- summary --results=tmp/bench/results.jsonl
    ```

The summary groups runs by variant, provider, model and reasoning effort, with how many ran, how many passed, and the median and p95 of task time, time to the first recorded file change, time to the model's first output, time in tools, time waiting for the model, tool calls, tokens and cost. Only passing runs count toward the times, and `samples` says how many of them reported the figure. A figure the provider did not report stays `null`. Agents do not report how many model calls a turn made, so there is no figure for it.

`record` reads Usage from the running OpenLIT, so it needs an installed release at least as new as the checkout. When Usage cannot be read it records nothing and says so.

The check runs code the worker wrote. It does so under Node's permission model, which lets that code read the fixture and nothing else.
