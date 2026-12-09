/**
How MiniMax Code names a model in its ACP model option.

MiniMax Code does not advertise a model by the id the Router allocates. It
advertises an encoded value: `m:<vendor>:<model id>:v:<variant>`
(`m:minimax:MiniMax-M3.1-Flash:v:thinking`) for a model it offers with a
variant, and `m:<vendor>:<model id>:u` for one it offers without. The vendor
segment is the percent-encoded provider id, so a custom provider's models
arrive as `m:custom_provider%3Alattice:pylon-vega-gemma4:u`.

Every segment is percent-encoded, so no segment holds a colon and the value
splits into exactly its parts. Each segment is decoded before it is compared,
so the Router's model id is matched against the id MiniMax Code actually
serves.
*/

interface McodeModelValue {
    readonly provider: string;
    readonly model: string;
    /**
  The variant MiniMax Code offers for the model, or null when it offers the
  model without one.
  */
    readonly variant: string | null;
}

function decodeSegment(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

/**
The model an encoded MiniMax Code value names, or null when the value is not
one of MiniMax Code's model values.
*/
export function parseMcodeModelValue(value: string): McodeModelValue | null {
    const parts = value.split(":");
    if (parts.length < 4 || parts[0] !== "m") return null;
    const provider = parts[1];
    const model = parts[2];
    if (provider === undefined || model === undefined) return null;
    const marker = parts[3];
    if (marker === "u") return { provider: decodeSegment(provider), model: decodeSegment(model), variant: null };
    if (marker === "v") {
        return { provider: decodeSegment(provider), model: decodeSegment(model), variant: decodeSegment(parts[4] ?? "") };
    }
    return null;
}

/**
Whether an encoded value names the allocated provider and model id.
*/
export function isMcodeModelValueForModel(value: string, model: string, routingProvider: string): boolean {
    const parsed = parseMcodeModelValue(value);
    const vendor = routingProvider === "minimax" || routingProvider === "mcode" ? "minimax" : `custom_provider:${routingProvider}`;
    return parsed?.provider === vendor && parsed.model === model;
}

/**
The MiniMax Code value that selects the allocated model.

The value already selected wins, because it is the one the launch override
chose. Otherwise the model's thinking variant is preferred, and any variant of
the model is used before the model is refused.
*/
export function selectMcodeModelValue(
    values: readonly string[],
    currentValue: string | undefined,
    model: string,
    routingProvider: string
): string | undefined {
    const matches = values.filter((value) => isMcodeModelValueForModel(value, model, routingProvider));
    const selected = matches.find((value) => value === currentValue);
    if (selected !== undefined) return selected;
    const thinking = matches.find((value) => parseMcodeModelValue(value)?.variant === "thinking");
    return thinking ?? matches[0];
}
