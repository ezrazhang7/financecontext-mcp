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

    const { payload } = await jwtVerify(token, jwks, {
      ...(config.expectedAudience
        ? { audience: config.expectedAudience }
        : {}),
      issuer: config.authorizationServerIssuer,
    });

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

export function requirePermission(
  access: AccessContext,
  permission: string,
): void {
  if (access.permissions.size === 0) {
    return;
  }

  if (!access.permissions.has(permission)) {
    throw new AuthorizationError(
      `Token is missing required permission ${permission}.`,
      403,
    );
  }
}
