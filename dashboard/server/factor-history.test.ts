import { test } from "node:test";
import assert from "node:assert/strict";
import { factorChange } from "./app.ts";

test("History names each change to a person's ways to sign in", () => {
  assert.equal(factorChange("POST", "/api/passkeys/verify"), "Passkey or security key added");
  assert.equal(factorChange("DELETE", "/api/passkeys/abc"), "Passkey or security key removed");
  assert.equal(factorChange("PATCH", "/api/passkeys/abc"), "Passkey renamed");
  assert.equal(factorChange("POST", "/api/totp/verify"), "Authenticator app turned on");
  assert.equal(factorChange("DELETE", "/api/totp"), "Authenticator app turned off");
  assert.equal(factorChange("PUT", "/api/password"), "Password changed");
});

test("Starting a passkey or authenticator setup isn't recorded", () => {
  assert.equal(factorChange("POST", "/api/passkeys/options"), null);
  assert.equal(factorChange("POST", "/api/totp/setup"), null);
  assert.equal(factorChange("PUT", "/api/profile"), null);
});
