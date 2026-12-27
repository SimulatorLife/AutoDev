/**
The pure JSON-value validation, without a schema library.

A run result crosses the wire as a JSON value, and the browser reads it
without loading Zod. The depth and cycle rules the schema enforces live
here, so the schema and the browser-safe contract guards read one owner
and cannot drift apart.
*/

const MAX_JSON_VALUE_DEPTH = 64;

/**
Whether every value path stays within the contract's depth bound. Shared
objects are rechecked when reached through a deeper path so a shallow visit
cannot hide excessive nesting. A cycle's expanding path is bounded here, and
the shape check also refuses cycles directly.
*/
export function isWithinJsonValueDepth(value: unknown): boolean {
    const pending: Array<{ readonly value: unknown; readonly depth: number }> = [{ value, depth: 0 }];
    const deepestVisit = new WeakMap<object, number>();

    while (pending.length > 0) {
        const current = pending.pop()!;
        if (current.depth > MAX_JSON_VALUE_DEPTH) return false;
        if (typeof current.value !== "object" || current.value === null) continue;

        const previousDepth = deepestVisit.get(current.value);
        if (previousDepth !== undefined && previousDepth >= current.depth) continue;
        deepestVisit.set(current.value, current.depth);

        const children = Array.isArray(current.value) ? current.value : Object.values(current.value);
        for (const child of children) {
            pending.push({ value: child, depth: current.depth + 1 });
        }
    }

    return true;
}

/**
Whether the value is a JSON value the contract publishes: a finite number,
a string, a boolean, null, or an array or object of such values, nested no
deeper than the contract allows. A value that contains itself is not a JSON
value, so a cycle is refused rather than read.
*/
export function isPlaytestJsonValue(value: unknown): boolean {
    if (!isWithinJsonValueDepth(value)) return false;
    return hasJsonValueShape(value, new WeakSet<object>());
}

function hasJsonValueShape(value: unknown, ancestors: WeakSet<object>): boolean {
    if (value === null || typeof value === "boolean" || typeof value === "string") return true;
    if (typeof value === "number") return Number.isFinite(value);
    if (typeof value !== "object" || ancestors.has(value)) return false;
    if (!Array.isArray(value)) {
        const prototype = Object.getPrototypeOf(value);
        if (prototype !== null && prototype !== Object.prototype) return false;
    }
    ancestors.add(value);
    let isValid = true;
    if (Array.isArray(value)) {
        for (let index = 0; index < value.length; index += 1) {
            if (!Object.hasOwn(value, index) || !hasJsonValueShape(value[index], ancestors)) {
                isValid = false;
                break;
            }
        }
    } else {
        isValid = Object.values(value).every((item) => hasJsonValueShape(item, ancestors));
    }
    ancestors.delete(value);
    return isValid;
}
