interface RequestWithHeaders {
  headers: Record<string, string | string[] | undefined>;
}

const IPV4_MAPPED_PREFIX = /^::ffff:/;

export function isLoopbackAddress(address?: string | null): boolean {
  if (!address || typeof address !== "string") return false;
  const normalized = address.replace(IPV4_MAPPED_PREFIX, "").trim();
  return (
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized.startsWith("127.") ||
    normalized === "localhost"
  );
}

/**
Whether a request carries exactly the bearer credential a Router bridge was
given. A bridge without a credential admits nothing.
*/
export function routerAuthorizationValid(
  request: RequestWithHeaders,
  configuredToken: string
): boolean {
  if (!configuredToken) return false;
  const raw = request.headers.authorization;
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" && value === `Bearer ${configuredToken}`;
}
