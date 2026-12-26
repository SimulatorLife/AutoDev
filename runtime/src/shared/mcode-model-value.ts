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
The effort level each thinking variant stands for.

MiniMax Code publishes an effort selector only for a model that names effort
levels. A model that only switches thinking on or off (`MiniMax-M3`) publishes
none: its variant is its effort, and the catalogue names the two states `high`
and `none`.
*/
const VARIANT_EFFORTS: Readonly<Record<string, string>> = { thinking: "high", "none-thinking": "none" };

/**
The effort a model value itself selects, or null when its variant states none.
*/
export function mcodeVariantEffort(value: string): string | null {
    const variant = parseMcodeModelValue(value)?.variant;
    return variant && Object.hasOwn(VARIANT_EFFORTS, variant) ? VARIANT_EFFORTS[variant]! : null;
}

/**
Use the advertised value itself, not a synthesized option. An explicit
reasoning effort takes the variant on its side of the thinking switch when
the model offers one: `none` the non-thinking variant, any other level the
thinking one. The effort itself is confirmed after the model selection.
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
    if (selected !== undefined && !reasoningEffort) return selected;
    const variant = reasoningEffort === "none" ? "none-thinking" : "thinking";
    return matches.find((value) => parseMcodeModelValue(value)?.variant === variant) ?? selected ?? matches[0];
}
