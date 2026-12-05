// Verifies a Google Identity Services ID token ("credential") without any extra dependency.
// Checks the RS256 signature against Google's published keys, then issuer, audience, expiry and a verified email.
const crypto = require("crypto");
const { HttpError } = require("./http-error");

const JWKS_URL = () => process.env.GOOGLE_JWKS_URL || "https://www.googleapis.com/oauth2/v3/certs";
const ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
let cache = { keys: null, until: 0 };

async function keys(force) {
  if (!force && cache.keys && Date.now() < cache.until) return cache.keys;
  const r = await fetch(JWKS_URL());
  if (!r.ok) throw new Error("Couldn't load Google's signing keys");
  const maxAge = /max-age=(\d+)/.exec(r.headers.get("cache-control") || "")?.[1];
  cache = { keys: (await r.json()).keys || [], until: Date.now() + Math.min(Number(maxAge || 3600), 24 * 3600) * 1000 };
  return cache.keys;
}

const b64 = (s) => Buffer.from(s, "base64url");
const invalid = () => new HttpError(401, "We couldn't verify your Google sign-in. Please try again.");

/** Returns { sub, email, name } for a valid token or throws an HttpError. */
async function verifyGoogleCredential(credential) {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  if (!clientId) throw new HttpError(503, "Google sign-in isn't set up yet.");
  const parts = typeof credential === "string" ? credential.split(".") : [];
  if (parts.length !== 3 || credential.length > 8000) throw invalid();
  let header, claims;
  try { header = JSON.parse(b64(parts[0]).toString()); claims = JSON.parse(b64(parts[1]).toString()); } catch { throw invalid(); }
  if (header.alg !== "RS256" || !header.kid) throw invalid();

  let jwk = (await keys(false)).find((k) => k.kid === header.kid);
  if (!jwk) jwk = (await keys(true)).find((k) => k.kid === header.kid); // keys rotate
  if (!jwk) throw invalid();
  const good = crypto.verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), crypto.createPublicKey({ key: jwk, format: "jwk" }), b64(parts[2]));
  const now = Math.floor(Date.now() / 1000);
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!good || !ISSUERS.includes(claims.iss) || !aud.includes(clientId) || typeof claims.exp !== "number" || claims.exp < now - 30 || (claims.nbf && claims.nbf > now + 30)) throw invalid();
  if (!claims.sub || !claims.email || claims.email_verified !== true) throw new HttpError(401, "Your Google account's email isn't verified, so we can't use it to sign in.");
  return { sub: String(claims.sub), email: String(claims.email).toLowerCase(), name: String(claims.name || claims.email.split("@")[0]).slice(0, 120) };
}

module.exports = { verifyGoogleCredential };
