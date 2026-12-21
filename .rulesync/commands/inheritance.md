---
targets: ["*"]
description: Discover shared behavior across related types and unify it through inheritance where every subtype honors the same contract.
---

## Discover shared behavior

- Compare related objects, methods, and standalone functions, even without a common parent. Match by purpose, state changes, and lifecycle steps across different names and signatures.
- Trace callers and tests for one candidate. Look for repeated type switches, copied workflows, or fixes that drift across variants. Separate intentional differences from accidental divergence.
- Check whether parameters or defaults express the differences safely. Verify limits and side effects.

## Example — Unify two healing operations

Before

```ts
class Enemy {
    constructor(public health: number, public readonly maxHealth: number) {}

    heal(): void {
        this.health = this.maxHealth;
    }
}

class Player {
    constructor(public health: number, public readonly maxHealth: number) {}

    addHealth(amount: number): void {
        this.health += amount;
    }
}

const enemy = new Enemy(4, 10);
const player = new Player(8, 10);
enemy.heal();        // 10
player.addHealth(3); // 11
```

After, if both types support both operations and all callers can migrate

```ts
abstract class Entity {
    constructor(public health: number, public readonly maxHealth: number) {}

    heal(amount?: number): void {
        this.health = amount === undefined
            ? this.maxHealth
            : this.health + amount;
    }
}

class Enemy extends Entity {}
class Player extends Entity {}

const enemy = new Enemy(4, 10);
const player = new Player(8, 10);
enemy.heal();   // 10
player.heal(3); // 11, preserving uncapped addition
player.heal(0); // 11, preserving zero as an explicit amount
```

## Choose the abstraction

- **Interface** — Share a contract when implementations differ. Extend it only if all original guarantees hold.
- **Concrete class** — Specialize a usable base through its designed extension points.
- **Abstract class** — Prefer a shallow base when interchangeable types must share state rules or a fixed lifecycle. Let the base enforce the sequence and expose only varying steps as hooks.

Move common behavior to the nearest suitable ancestor. Introduce a parent only when every subtype supports the shared operation. Compose independent policies. Use a helper for incidental duplication. If no hierarchy improves the design, explain why and stop.

## Example — Replace a fixed lifecycle collaborator with inheritance

- Both jobs always construct the same runner and forward the same dependency. Only the work varies. Put the lifecycle on `Job` and keep logging injectable.
- Keep composition if callers need to swap runners or reuse the workflow across unrelated types.

Before

```ts
type Log = (message: string) => void;

class Runner {
    run(log: Log, work: () => void): void {
        log("start");
        try {
            work();
        } finally {
            log("finish");
        }
    }
}

class ImportJob {
    private readonly runner = new Runner();

    run(log: Log): void {
        this.runner.run(log, () => log("import"));
    }
}

class ExportJob {
    private readonly runner = new Runner();

    run(log: Log): void {
        this.runner.run(log, () => log("export"));
    }
}

new ImportJob().run(console.log); // start, import, finish
new ExportJob().run(console.log); // start, export, finish
```

After

```ts
type Log = (message: string) => void;

abstract class Job {
    run(log: Log): void {
        log("start");
        try {
            this.work(log);
        } finally {
            log("finish");
        }
    }

    protected abstract work(log: Log): void;
}

class ImportJob extends Job {
    protected override work(log: Log): void {
        log("import");
    }
}

class ExportJob extends Job {
    protected override work(log: Log): void {
        log("export");
    }
}

new ImportJob().run(console.log); // start, import, finish
new ExportJob().run(console.log); // start, export, finish
```

## Verify substitution

- Reject overrides that tighten inputs, weaken guarantees, or disable operations.
- Preserve public behavior. Test every subtype against the shared contract and cover variant-specific defaults, boundaries, failures, and cleanup. Update affected docs and run relevant checks.
