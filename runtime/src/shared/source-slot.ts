/**
A single-writer slot for a Runtime-owned source function.

The Control API registers and reads these sources from module scope. Keeping
the value in an object means the setter assigns a property of one owner
instead of reassigning a module-level variable.
*/
export interface SourceSlot<Source> {
    current: Source | null;
}

export function createSourceSlot<Source>(): SourceSlot<Source> {
    return { current: null };
}
