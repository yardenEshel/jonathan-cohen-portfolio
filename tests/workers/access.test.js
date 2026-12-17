import { env } from "cloudflare:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import worker from "../../workers/admin/index.js";
import { verifyAccessJwt } from "../../workers/admin/access.js";

const TEAM = "jcohen.cloudflareaccess.com";
const AUD = "aud-tag-123";

async function keys() {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
  return { privateKey, jwks: createLocalJWKSet({ keys: [jwk] }) };
}
const sign = (privateKey, claims = {}, { iss = `https://${TEAM}`, aud = AUD, exp = "5m" } = {}) =>
  new SignJWT({ email: "jonathan@example.com", ...claims }).setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(iss).setAudience(aud).setIssuedAt().setExpirationTime(exp).sign(privateKey);

describe("Cloudflare Access JWT", () => {
  it("accepts a token signed by the team key for this app", async () => {
    const { privateKey, jwks } = await keys();
    const payload = await verifyAccessJwt(await sign(privateKey), { teamDomain: TEAM, aud: AUD, jwks });
    expect(payload.email).toBe("jonathan@example.com");
  });

  it("rejects a token signed by another key", async () => {
    const { jwks } = await keys();
    const other = await keys();
    await expect(verifyAccessJwt(await sign(other.privateKey), { teamDomain: TEAM, aud: AUD, jwks })).rejects.toThrow();
  });

  it("rejects wrong audience, wrong issuer and expired tokens", async () => {
    const { privateKey, jwks } = await keys();
    const opts = { teamDomain: TEAM, aud: AUD, jwks };
    await expect(verifyAccessJwt(await sign(privateKey, {}, { aud: "other-app" }), opts)).rejects.toThrow();
    await expect(verifyAccessJwt(await sign(privateKey, {}, { iss: "https://evil.cloudflareaccess.com" }), opts)).rejects.toThrow();
    await expect(verifyAccessJwt(await sign(privateKey, {}, { exp: Math.floor(Date.now() / 1000) - 60 }), opts)).rejects.toThrow();
  });

  it("worker rejects a forged header when Access is required", async () => {
    const e = { ...env, REQUIRE_ACCESS: "1", ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };
    const forged = await worker.fetch(new Request("https://admin/api/admin/usage", { headers: { "Cf-Access-Jwt-Assertion": "x.y.z" } }), e);
    expect(forged.status).toBe(401);
    const none = await worker.fetch(new Request("https://admin/"), e);
    expect(none.status).toBe(401);
  });

  it("worker fails closed when Access is required but not configured", async () => {
    const e = { ...env, REQUIRE_ACCESS: "1", ACCESS_TEAM_DOMAIN: undefined, ACCESS_AUD: undefined };
    const res = await worker.fetch(new Request("https://admin/api/admin/usage", { headers: { "Cf-Access-Jwt-Assertion": "x.y.z" } }), e);
    expect(res.status).toBe(500);
  });

});
