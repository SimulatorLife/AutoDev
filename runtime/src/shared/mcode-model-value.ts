/**
MiniMax Code's ACP model selector advertises provider/model IDs with an
optional #variant suffix. The provider is part of the identity: a hosted
model-API route must never select a native model with the same name.
*/
interface McodeModelValue {
    readonly provider: string;
    readonly model: string;
    readonly variant: string | null;
}

export function parseMcodeModelValue(value: string): McodeModelValue | null {
    const separator = value.indexOf("/");
    if (separator <= 0 || separator === value.length - 1) return null;
    const provider = value.slice(0, separator);
    const modelValue = value.slice(separator + 1);
    const variantSeparator = modelValue.lastIndexOf("#");
    if (variantSeparator === 0 || variantSeparator === modelValue.length - 1) return null;
    return {
        provider,
        model: variantSeparator === -1 ? modelValue : modelValue.slice(0, variantSeparator),
        variant: variantSeparator === -1 ? null : modelValue.slice(variantSeparator + 1)
    };
}

export function isMcodeModelValueForModel(value: string, model: string, routingProvider: string): boolean {
    const parsed = parseMcodeModelValue(value);
    const vendor = routingProvider === "minimax" ? "minimax" : `custom_provider:${routingProvider}`;
    return parsed?.provider === vendor && parsed.model === model;
}

/**
Use the advertised value itself, not a synthesized option. A selected
non-thinking variant cannot satisfy an explicit reasoning-effort allocation
when the same model offers a thinking variant. The effort selector is
confirmed separately after the model selection.
*/
export function selectMcodeModelValue(
    values: readonly string[],
    currentValue: string | undefined,
    model: string,
    routingProvider: string,
    reasoningEffort?: string | null
): string | undefined {
    const matches = values.filter((value) => isMcodeModelValueForModel(value, model, routingProvider));
    const selected = matches.find((value) => value === currentValue);
    const thinking = matches.find((value) => parseMcodeModelValue(value)?.variant === "thinking");
    if (selected !== undefined && (!reasoningEffort || parseMcodeModelValue(selected)?.variant !== "none-thinking")) return selected;
    return thinking ?? selected ?? matches[0];
}
