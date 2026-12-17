// Cloudflare Access: every request reaching the admin carries a signed JWT in Cf-Access-Jwt-Assertion.
// We verify its RS256 signature against the team's public keys, plus issuer, audience and expiry,
// so a forged or copied header from another Access app never gets in.
import { createRemoteJWKSet, jwtVerify } from "jose";

const keySets = new Map();

function remoteKeys(teamDomain) {
  if (!keySets.has(teamDomain)) {
    keySets.set(teamDomain, createRemoteJWKSet(new URL(`https://${teamDomain}/cdn-cgi/access/certs`)));
  }
  return keySets.get(teamDomain);
}

export async function verifyAccessJwt(token, { teamDomain, aud, jwks = remoteKeys(teamDomain) }) {
  const { payload } = await jwtVerify(token, jwks, {
    issuer: `https://${teamDomain}`,
    audience: aud,
    algorithms: ["RS256"],
  });
  return payload;
}
