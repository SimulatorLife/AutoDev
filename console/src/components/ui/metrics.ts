import { NOT_OBSERVED_LABEL } from "../status/StatusBadge.ts";
import { formatDurationMs } from "./duration.ts";

const DOLLAR_FORMATTER = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

/**
A cost below a dollar keeps the digits the source has, to a millionth.
*/
const SUB_DOLLAR_FORMATTER = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 6
});
const SMALLEST_SHOWN_COST_USD = 0.000001;

/**
A cost in dollars, on every surface that shows one.

An absent cost is missing evidence, zero is a measured zero, and a positive
amount never reads as zero however small it is.
*/
export function formatCostUsd(value: number | null): string {
    if (value === null) return NOT_OBSERVED_LABEL;
    if (value > 0 && value < SMALLEST_SHOWN_COST_USD) return `<${SUB_DOLLAR_FORMATTER.format(SMALLEST_SHOWN_COST_USD)}`;
    return (value < 1 ? SUB_DOLLAR_FORMATTER : DOLLAR_FORMATTER).format(value);
}

/**
A latency in milliseconds, in the unit the shared duration owner chooses.
*/
export function formatLatencyMs(value: number | null): string {
    return value === null ? NOT_OBSERVED_LABEL : formatDurationMs(value);
}
