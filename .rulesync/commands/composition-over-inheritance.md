---
targets: ["*"]
description: Replace inheritance used for independent behavior or partial reuse with delegation.
---
- Inspect one hierarchy and its callers. Look for subclasses combining independent choices, such as retry policy and transport, or overriding inherited operations to throw or do nothing.
- Identify which behavior changes independently. Keep valid specializations that share a stable workflow. Override counts alone say little. If delegation offers no benefit, explain why and stop.

## Delegate one responsibility

- Extract the varying behavior into a function or collaborator. Supply it where the object is constructed and delegate only the operations needed.
- Preserve shared lifecycle rules. Remove redundant overrides and subclasses once callers no longer depend on them.
- Check inherited public members and runtime type checks before removing a base. If callers require the subtype relationship, retain it and delegate internally.

## Example — Separate movement from attack

- Each movement subclass repeats the ranged override. A third attack would need another subclass for every movement.
- If callers only use `act()`, compose the two choices and keep their execution order in `Enemy`.

Before

```ts
abstract class Enemy {
    protected abstract move(): string;

    protected attack(): string {
        return "bite";
    }

    act(): string {
        return `${this.move()} then ${this.attack()}`;
    }
}

class FlyingEnemy extends Enemy {
    protected override move() { return "fly"; }
}

class SwimmingEnemy extends Enemy {
    protected override move() { return "swim"; }
}

class FlyingRangedEnemy extends FlyingEnemy {
    protected override attack() { return "shoot"; }
}

class SwimmingRangedEnemy extends SwimmingEnemy {
    protected override attack() { return "shoot"; }
}

new FlyingEnemy().act();         // fly then bite
new SwimmingEnemy().act();       // swim then bite
new FlyingRangedEnemy().act();   // fly then shoot
new SwimmingRangedEnemy().act(); // swim then shoot
```

After

```ts
type Movement = () => string;
type Attack = () => string;

const fly = () => "fly";
const swim = () => "swim";
const bite = () => "bite";
const shoot = () => "shoot";

class Enemy {
    constructor(
        private readonly move: Movement,
        private readonly attack: Attack,
    ) {}

    act(): string {
        return `${this.move()} then ${this.attack()}`;
    }
}

new Enemy(fly, bite).act();   // fly then bite
new Enemy(swim, bite).act();  // swim then bite
new Enemy(fly, shoot).act();  // fly then shoot
new Enemy(swim, shoot).act(); // swim then shoot
```

## Verify combinations

- Exercise the affected combinations and failure paths. Confirm one policy can change without adding a subclass or altering unrelated behavior.
- Preserve public behavior, update affected docs, and run relevant checks.
