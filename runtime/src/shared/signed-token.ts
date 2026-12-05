/**
Versioned HMAC tokens over JSON claims, signed with the gateway's private
admission secret. Session grants and delegation execution contexts share this
one encoding: `<version>.<base64url claims>.<base64url HMAC-SHA256>`.
*/
import { createHmac, timingSafeEqual } from "node:crypto";

import type { z } from "zod";

const MAX_TOKEN_LENGTH = 4096;

function signature(secret: string, body: string): string {
    return createHmac("sha256", secret).update(body).digest("base64url");
}

export function issueSignedToken<Schema extends z.ZodType>(secret: string, version: string, schema: Schema, claims: z.input<Schema>): string {
    const body = Buffer.from(JSON.stringify(schema.parse(claims))).toString("base64url");
    return `${version}.${body}.${signature(secret, body)}`;
}

/**
The token's claims, or null for a forged, malformed, foreign-version or
expired token. Claims must carry `expiresAt` in epoch milliseconds.
*/
export function verifySignedToken<Schema extends z.ZodType<{ readonly expiresAt: number }>>(
    secret: string,
    version: string,
    schema: Schema,
    token: unknown,
    now: number = Date.now()
): z.output<Schema> | null {
    if (typeof token !== "string" || token.length > MAX_TOKEN_LENGTH) return null;
    const [presentedVersion, body, mac, extra] = token.split(".", 4);
    if (presentedVersion !== version || !body || !mac || extra !== undefined) return null;
    const expected = Buffer.from(signature(secret, body), "utf8");
    const presented = Buffer.from(mac, "utf8");
    if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) return null;
    try {
        const claims = schema.parse(JSON.parse(Buffer.from(body, "base64url").toString("utf8")));
        return claims.expiresAt > now ? claims : null;
    } catch {
        return null;
    }
}
