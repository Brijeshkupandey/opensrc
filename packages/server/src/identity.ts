/**
 * Who is asking? The REST server never takes the user from the request body. Choose one:
 *
 *  - "os-user"   every request runs as the operating-system user that started the server (local, single user)
 *  - header      a trusted reverse proxy (SSO gateway) sets the user in a header and proves itself with a
 *                shared secret header; requests without the secret are rejected
 *  - jwt         a signed JSON Web Token in "Authorization: Bearer"; HS256 (shared secret) or RS256/ES256
 *                (public key). exp / nbf / iss / aud are checked; the user comes from a claim (default "sub")
 *  - a function  your own logic; return the user name, or undefined to reject
 */
import { createHmac, createPublicKey, timingSafeEqual, verify as verifySignature } from "node:crypto";
import type { IncomingMessage } from "node:http";
import os from "node:os";

export type IdentityOption =
  | "os-user"
  | { kind: "header"; header: string; secretHeader?: string; secret: string }
  | {
      kind: "jwt";
      /** HS256 shared secret. */
      secret?: string;
      /** PEM public key for RS256 / ES256. */
      publicKey?: string;
      issuer?: string;
      audience?: string;
      /** Claim holding the user name (default "sub"). */
      claim?: string;
      /** Allowed clock skew in seconds (default 60). */
      leewaySeconds?: number;
    }
  | ((req: IncomingMessage) => string | undefined | Promise<string | undefined>);

export class IdentityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IdentityError";
  }
}

const safeEqual = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

const USER_NAME = /^[A-Za-z0-9._@\\-]{1,128}$/;

function checkUserName(u: unknown): string {
  if (typeof u !== "string" || !USER_NAME.test(u)) throw new IdentityError("Invalid user name in identity.");
  return u;
}

const b64urlJson = (part: string): Record<string, unknown> => {
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new IdentityError("Malformed token.");
  }
};

/** Verify a compact JWS and return its claims. Only HS256, RS256 and ES256 are accepted. */
export function verifyJwt(
  token: string,
  opts: Extract<IdentityOption, { kind: "jwt" }>,
  now = Date.now(),
): Record<string, unknown> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new IdentityError("Malformed token.");
  const [h, p, s] = parts as [string, string, string];
  const header = b64urlJson(h);
  const claims = b64urlJson(p);
  const signed = Buffer.from(`${h}.${p}`);
  const sig = Buffer.from(s, "base64url");
  const alg = header.alg;
  if (alg === "HS256") {
    if (!opts.secret) throw new IdentityError("Token algorithm not allowed.");
    const expected = createHmac("sha256", opts.secret).update(signed).digest();
    if (expected.length !== sig.length || !timingSafeEqual(expected, sig))
      throw new IdentityError("Invalid token signature.");
  } else if (alg === "RS256" || alg === "ES256") {
    if (!opts.publicKey) throw new IdentityError("Token algorithm not allowed.");
    const key = createPublicKey(opts.publicKey);
    const ok = verifySignature(
      "sha256",
      signed,
      alg === "ES256" ? { key, dsaEncoding: "ieee-p1363" } : key,
      sig,
    );
    if (!ok) throw new IdentityError("Invalid token signature.");
  } else {
    throw new IdentityError("Token algorithm not allowed.");
  }
  const leeway = (opts.leewaySeconds ?? 60) * 1000;
  const num = (v: unknown) => (typeof v === "number" ? v * 1000 : undefined);
  const exp = num(claims.exp);
  const nbf = num(claims.nbf);
  if (exp === undefined) throw new IdentityError("Token has no expiry.");
  if (now > exp + leeway) throw new IdentityError("Token expired.");
  if (nbf !== undefined && now + leeway < nbf) throw new IdentityError("Token not yet valid.");
  if (opts.issuer && claims.iss !== opts.issuer) throw new IdentityError("Token issuer not accepted.");
  if (opts.audience) {
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(opts.audience)) throw new IdentityError("Token audience not accepted.");
  }
  return claims;
}

/** Resolve the user for a request, or throw IdentityError. */
export async function resolveIdentity(req: IncomingMessage, identity: IdentityOption): Promise<string> {
  if (identity === "os-user") return os.userInfo().username;
  if (typeof identity === "function") {
    const u = await identity(req);
    if (!u) throw new IdentityError("Not signed in.");
    return checkUserName(u);
  }
  if (identity.kind === "header") {
    const secretHeader = (identity.secretHeader ?? "x-asksafe-proxy-secret").toLowerCase();
    const given = req.headers[secretHeader];
    if (typeof given !== "string" || !safeEqual(given, identity.secret))
      throw new IdentityError("Request did not come through the trusted proxy.");
    return checkUserName(req.headers[identity.header.toLowerCase()]);
  }
  const auth = req.headers.authorization;
  if (typeof auth !== "string" || !auth.startsWith("Bearer ")) throw new IdentityError("Not signed in.");
  const claims = verifyJwt(auth.slice(7).trim(), identity);
  return checkUserName(claims[identity.claim ?? "sub"]);
}

export function describeIdentity(identity: IdentityOption): string {
  if (identity === "os-user") return "os-user";
  if (typeof identity === "function") return "custom";
  return identity.kind;
}
