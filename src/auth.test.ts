import assert from "node:assert/strict";
import { test } from "node:test";

import {
  AuthorizationError,
  assertSessionOwner,
  requirePermission,
  toAuthorizationError,
  type AccessContext,
} from "./auth.js";

function accessWith(permissions: string[]): AccessContext {
  return {
    claims: {},
    clientId: "test-client",
    permissions: new Set(permissions),
    scopes: [],
    token: "token",
    userId: "user-1",
  };
}

test("jose token errors map to 401, not 500", () => {
  const joseError = Object.assign(new Error("JWT expired"), {
    code: "ERR_JWT_EXPIRED",
  });
  const mapped = toAuthorizationError(joseError);
  assert.equal(mapped.status, 401);
  // Must not leak the underlying verifier message.
  assert.equal(mapped.message, "Invalid or expired token.");
});

test("non-token failures map to 503 without leaking internals", () => {
  const networkError = Object.assign(new Error("ECONNREFUSED 1.2.3.4:443"), {
    code: "ECONNREFUSED",
  });
  const mapped = toAuthorizationError(networkError);
  assert.equal(mapped.status, 503);
  assert.equal(mapped.message, "Unable to verify token.");
});

test("requirePermission fails closed when no permission claims are present", () => {
  // Old behavior returned early (allow-all) on an empty permission set,
  // which let a claim-less token approve its own changes.
  assert.throws(
    () => requirePermission(accessWith([]), "approvals_decide"),
    (error: unknown) =>
      error instanceof AuthorizationError && error.status === 403,
  );
});

test("requirePermission allows an explicitly granted permission", () => {
  assert.doesNotThrow(() =>
    requirePermission(accessWith(["approvals_decide"]), "approvals_decide"),
  );
});

test("submit permission cannot approve: decider permission is distinct", () => {
  // A token granted only approvals_submit must NOT satisfy approvals_decide.
  assert.throws(
    () => requirePermission(accessWith(["approvals_submit"]), "approvals_decide"),
    (error: unknown) =>
      error instanceof AuthorizationError && error.status === 403,
  );
});

test("assertSessionOwner rejects a different user reusing a session id", () => {
  assert.throws(
    () => assertSessionOwner("user-1", "user-2"),
    (error: unknown) =>
      error instanceof AuthorizationError && error.status === 403,
  );
});

test("assertSessionOwner allows the original session owner", () => {
  assert.doesNotThrow(() => assertSessionOwner("user-1", "user-1"));
});
