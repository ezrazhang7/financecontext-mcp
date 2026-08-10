import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";

import type { FinanceContextConfig } from "./config.js";

export type AccessContext = {
  claims: JWTPayload;
  clientId: string;
  expiresAt?: number;
  permissions: Set<string>;
  scopes: string[];
  token: string;
  userId: string;
};

const nestedPermissionKeys = [
  "permissions",
  "app_metadata.permissions",
  "user_metadata.permissions",
] as const;

function getNestedValue(payload: JWTPayload, path: string): unknown {
  return path.split(".").reduce<unknown>((current, segment) => {
    if (!current || typeof current !== "object") {
      return undefined;
    }

    return (current as Record<string, unknown>)[segment];
  }, payload);
}

function coercePermissions(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === "string");
  }

  if (typeof value === "string") {
    return value.split(/[,\s]+/).filter(Boolean);
  }

  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>)
      .filter(([, enabled]) => enabled === true)
      .map(([permission]) => permission);
  }

  return [];
}

function extractPermissions(payload: JWTPayload): Set<string> {
  const permissions = new Set<string>();

  for (const key of nestedPermissionKeys) {
    for (const permission of coercePermissions(getNestedValue(payload, key))) {
      permissions.add(permission);
    }
  }

  return permissions;
}

function extractClientId(payload: JWTPayload): string {
  const candidates = [
    getNestedValue(payload, "client_id"),
    getNestedValue(payload, "azp"),
    getNestedValue(payload, "app_metadata.client_id"),
    getNestedValue(payload, "user_metadata.client_id"),
  ];

  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate;
    }
  }

  return "supabase-user-token";
}

export class AuthorizationError extends Error {
  constructor(message: string, readonly status = 401) {
    super(message);
  }
}

/**
 * Map an arbitrary thrown value from token verification into an
 * AuthorizationError with the correct HTTP status.
 *
 * jose raises typed errors whose `code` starts with `ERR_JW` for any
 * token-level problem (bad signature, expiry, malformed header, failed
 * claim validation). Those are the caller's fault -> 401. Anything else
 * (e.g. the JWKS endpoint being unreachable) is the server's fault ->
 * 503. In neither case do we surface the raw error message to the
 * caller, to avoid leaking verifier internals.
 */
export function toAuthorizationError(error: unknown): AuthorizationError {
  if (error instanceof AuthorizationError) {
    return error;
  }

  const code =
    error && typeof error === "object" && "code" in error
      ? String((error as { code: unknown }).code)
      : "";

  if (code.startsWith("ERR_JW") || code.startsWith("ERR_JOSE")) {
    return new AuthorizationError("Invalid or expired token.", 401);
  }

  return new AuthorizationError("Unable to verify token.", 503);
}

/**
 * A Streamable HTTP session's tools execute against the token captured at
 * initialize time. Re-authentication on later requests proves the caller
 * holds *a* valid token, but not that it is the *same* user who opened the
 * session. Without this check, any caller who learns a session id can drive
 * another user's session (confused-deputy / cross-user access).
 */
export function assertSessionOwner(
  sessionUserId: string,
  requestUserId: string,
): void {
  if (sessionUserId !== requestUserId) {
    throw new AuthorizationError(
      "Session does not belong to the authenticated user.",
      403,
    );
  }
}

export function createTokenVerifier(config: FinanceContextConfig) {
  const jwks = createRemoteJWKSet(new URL(config.jwksUrl));

  return async function verifyAccessToken(
    authorizationHeader: string | undefined,
  ): Promise<AccessContext> {
    if (!authorizationHeader?.startsWith("Bearer ")) {
      throw new AuthorizationError("Missing bearer token.");
    }

    const token = authorizationHeader.slice("Bearer ".length).trim();

    if (!token) {
      throw new AuthorizationError("Missing bearer token.");
    }

    let payload: JWTPayload;

    try {
      ({ payload } = await jwtVerify(token, jwks, {
        ...(config.expectedAudience
          ? { audience: config.expectedAudience }
          : {}),
        issuer: config.authorizationServerIssuer,
      }));
    } catch (error) {
      throw toAuthorizationError(error);
    }

    if (!payload.sub) {
      throw new AuthorizationError("Token is missing a subject claim.");
    }

    return {
      claims: payload,
      clientId: extractClientId(payload),
      expiresAt: typeof payload.exp === "number" ? payload.exp : undefined,
      permissions: extractPermissions(payload),
      scopes: coercePermissions(getNestedValue(payload, "scope")),
      token,
      userId: payload.sub,
    };
  };
}

/**
 * Fail closed. Read-only tools never call this, so absent permission claims
 * still allow reads (matching the documented "default read-capable" posture),
 * but every write/approve tool must present an explicit permission. The old
 * behavior treated an empty permission set as "allow everything", which meant
 * a token carrying no claims could approve its own pending changes and defeat
 * the human-in-the-loop entirely.
 */
export function requirePermission(
  access: AccessContext,
  permission: string,
): void {
  if (!access.permissions.has(permission)) {
    throw new AuthorizationError(
      `Token is missing required permission ${permission}.`,
      403,
    );
  }
}
