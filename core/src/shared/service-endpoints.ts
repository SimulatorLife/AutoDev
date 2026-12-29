declare const listenerPortBrand: unique symbol;
declare const clientAddressPortBrand: unique symbol;
declare const endpointHostBrand: unique symbol;
declare const durationMsBrand: unique symbol;

export type ListenerPort = number & { readonly [listenerPortBrand]: true };
export type ClientAddressPort = number & { readonly [clientAddressPortBrand]: true };
export type EndpointHost = string & { readonly [endpointHostBrand]: true };
export type DurationMs = number & { readonly [durationMsBrand]: true };

type PortPolicy = {
    name: string;
    fallback: number;
    minimum?: number;
    maximum?: number;
    allowEphemeral?: boolean;
};

type ListenerPortPolicy = PortPolicy & { kind: "listener" };
type ClientAddressPortPolicy = PortPolicy & { kind: "client-address" };

const INVALID_HOST_CHARACTER_CODES: ReadonlySet<number> = new Set([35, 47, 63, 64, 92]);

function isDecimalDigits(value: string): boolean {
    if (value.length === 0) {
        return false;
    }

    for (const character of value) {
        const code = character.charCodeAt(0);
        if (code < 48 || code > 57) {
            return false;
        }
    }
    return true;
}

function parseWholeDecimal(value: string | number, name: string): number {
    if (typeof value === "string") {
        if (!isDecimalDigits(value)) {
            throw new RangeError(`${name} must be a whole decimal number`);
        }

        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed)) {
            throw new RangeError(`${name} must be a safe integer`);
        }
        return parsed;
    }

    if (!Number.isSafeInteger(value)) {
        throw new RangeError(`${name} must be a safe integer`);
    }
    return value;
}

function validatePort(value: string | number, policy: ListenerPortPolicy | ClientAddressPortPolicy): number {
    const maximum = policy.maximum ?? 65_535;
    const minimum = policy.minimum ?? (policy.kind === "listener" && policy.allowEphemeral === true ? 0 : 1);
    if (!Number.isSafeInteger(minimum) || !Number.isSafeInteger(maximum) || minimum < 0 || maximum > 65_535 || minimum > maximum) {
        throw new RangeError(`${policy.name} has invalid port bounds`);
    }

    const port = parseWholeDecimal(value, policy.name);
    if (port < minimum || port > maximum) {
        throw new RangeError(`${policy.name} must be between ${minimum} and ${maximum}`);
    }
    if (port === 0 && (policy.kind !== "listener" || policy.allowEphemeral !== true)) {
        throw new RangeError(`${policy.name} may use port 0 only for an ephemeral listener`);
    }
    return port;
}

export function resolveServicePort(value: string | number | undefined, policy: ListenerPortPolicy): ListenerPort;
export function resolveServicePort(value: string | number | undefined, policy: ClientAddressPortPolicy): ClientAddressPort;
export function resolveServicePort(
    value: string | number | undefined,
    policy: ListenerPortPolicy | ClientAddressPortPolicy
): ListenerPort | ClientAddressPort {
    const port = validatePort(value === undefined || value === "" ? policy.fallback : value, policy);
    return port as ListenerPort | ClientAddressPort;
}

export function isClientAddressPort(value: unknown): value is ClientAddressPort {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 65_535;
}

export function resolveBoundedInteger(
    value: string | number | undefined,
    policy: { name: string; fallback: number; minimum?: number; maximum: number }
): number {
    const minimum = policy.minimum ?? 0;
    const maximum = policy.maximum;
    if (!Number.isSafeInteger(minimum) || !Number.isSafeInteger(maximum) || minimum < 0 || maximum < minimum) {
        throw new RangeError(`${policy.name} has invalid integer bounds`);
    }

    const integer = parseWholeDecimal(value === undefined || value === "" ? policy.fallback : value, policy.name);
    if (integer < minimum || integer > maximum) {
        throw new RangeError(`${policy.name} must be between ${minimum} and ${maximum}`);
    }
    return integer;
}

export function resolveDurationMs(
    value: string | number | undefined,
    policy: { name: string; fallback: number; minimum?: number; maximum: number }
): DurationMs {
    const minimum = policy.minimum ?? 0;
    const maximum = policy.maximum;
    if (!Number.isSafeInteger(minimum) || !Number.isSafeInteger(maximum) || minimum < 0 || maximum < minimum) {
        throw new RangeError(`${policy.name} has invalid duration bounds`);
    }

    const duration = parseWholeDecimal(value === undefined || value === "" ? policy.fallback : value, policy.name);
    if (duration < minimum || duration > maximum) {
        throw new RangeError(`${policy.name} must be between ${minimum} and ${maximum} milliseconds`);
    }
    return duration as DurationMs;
}

function normalizeIpv6(host: string, name: string): EndpointHost {
    const isBracketed = host.startsWith("[") && host.endsWith("]");
    if (host.startsWith("[") !== host.endsWith("]")) {
        throw new RangeError(`${name} must be a valid DNS, IPv4, or IPv6 host`);
    }

    const address = isBracketed ? host.slice(1, -1) : host;
    if (address.length === 0 || address.includes("[") || address.includes("]")) {
        throw new RangeError(`${name} must be a valid DNS, IPv4, or IPv6 host`);
    }

    try {
        const parsed = new URL(`http://[${address}]/`);
        const normalized = parsed.hostname;
        if (!normalized.startsWith("[") || !normalized.endsWith("]")) {
            throw new RangeError(`${name} must be a valid DNS, IPv4, or IPv6 host`);
        }
        return normalized.slice(1, -1) as EndpointHost;
    } catch {
        throw new RangeError(`${name} must be a valid DNS, IPv4, or IPv6 host`);
    }
}

function isAsciiAlphaNumeric(character: string): boolean {
    const code = character.charCodeAt(0);
    return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isValidIpv4(host: string): boolean {
    const octets = host.split(".");
    if (octets.length !== 4) {
        return false;
    }

    for (const octet of octets) {
        if (octet.length === 0 || octet.length > 3 || !isDecimalDigits(octet) || (octet.length > 1 && octet.startsWith("0")) || Number(octet) > 255) {
            return false;
        }
    }
    return true;
}

function isNumericHostCandidate(host: string): boolean {
    for (const character of host) {
        if (character !== "." && !isDecimalDigits(character)) {
            return false;
        }
    }
    return true;
}

function hasInvalidEndpointHostCharacter(host: string): boolean {
    for (const character of host) {
        const code = character.codePointAt(0) ?? 0;
        if (code === 0x7f || code <= 0x20 || INVALID_HOST_CHARACTER_CODES.has(code)) {
            return true;
        }
    }
    return false;
}

function isValidDnsLabel(label: string): boolean {
    if (label.length === 0 || label.length > 63 || !isAsciiAlphaNumeric(label[0]!) || !isAsciiAlphaNumeric(label.at(-1)!)) {
        return false;
    }

    for (const character of label) {
        if (character !== "-" && !isAsciiAlphaNumeric(character)) {
            return false;
        }
    }
    return true;
}

function normalizeEndpointHost(host: string, name: string): EndpointHost {
    if (host.length === 0 || hasInvalidEndpointHostCharacter(host)) {
        throw new RangeError(`${name} must be a valid DNS, IPv4, or IPv6 host`);
    }

    if (host.includes(":")) {
        return normalizeIpv6(host, name);
    }

    if (isNumericHostCandidate(host)) {
        if (!isValidIpv4(host)) {
            throw new RangeError(`${name} must be a valid DNS, IPv4, or IPv6 host`);
        }
        return host as EndpointHost;
    }

    const hasTrailingDot = host.endsWith(".");
    const dnsName = hasTrailingDot ? host.slice(0, -1) : host;
    if (dnsName.length === 0 || dnsName.length > 253) {
        throw new RangeError(`${name} must be a valid DNS, IPv4, or IPv6 host`);
    }

    const labels = dnsName.split(".");
    if (labels.some((label) => !isValidDnsLabel(label))) {
        throw new RangeError(`${name} must be a valid DNS, IPv4, or IPv6 host`);
    }

    return host.toLowerCase() as EndpointHost;
}

export function resolveServiceHost(value: string | undefined, fallback: string, name: string): EndpointHost {
    return normalizeEndpointHost(value === undefined || value === "" ? fallback : value, name);
}

export function serviceEndpointOrigin(host: EndpointHost, port: ListenerPort | ClientAddressPort): string {
    if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) {
        throw new RangeError("port must be an integer between 0 and 65535");
    }

    const normalizedHost = normalizeEndpointHost(host, "host");
    const authorityHost = normalizedHost.includes(":") ? `[${normalizedHost}]` : normalizedHost;
    return `http://${authorityHost}:${port}`;
}

export function serviceEndpointUrl(host: EndpointHost, port: ListenerPort | ClientAddressPort, pathname: string): string {
    if (!pathname.startsWith("/") || pathname.includes("?") || pathname.includes("#")) {
        throw new RangeError("pathname must be an absolute URL path");
    }

    return `${serviceEndpointOrigin(host, port)}${pathname}`;
}
