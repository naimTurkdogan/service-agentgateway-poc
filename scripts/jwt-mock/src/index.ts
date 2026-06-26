/**
 * JWT Mock — local RSA token issuer for agentgateway auth testing.
 *
 * Endpoints:
 *   GET  /.well-known/jwks.json  → public key as JWKS (used by agentgateway)
 *   POST /token                  → sign and return a JWT
 *     Body: { sub, org_id, exp_seconds? }
 *
 * Usage:
 *   curl -X POST http://localhost:4456/token \
 *     -H "Content-Type: application/json" \
 *     -d '{"sub":"user-1","org_id":"eu-org-1"}'
 */

import express, { Request, Response } from "express";
import { generateKeyPair, exportJWK, SignJWT, importJWK, type JWK } from "jose";

const PORT = Number(process.env.PORT ?? 4456);
const ISSUER = process.env.ISSUER ?? `http://jwt-mock:${PORT}`;

// Generate RSA-256 key pair once on startup
const { privateKey, publicKey } = await generateKeyPair("RS256");
const publicJWK = await exportJWK(publicKey);
const privateJWK = await exportJWK(privateKey);

// Assign a key ID so agentgateway can match kid in JWT header
const KID = "poc-key-1";
publicJWK.kid = KID;
publicJWK.use = "sig";
publicJWK.alg = "RS256";

console.log(`[jwt-mock] RSA-256 key pair generated (kid=${KID})`);
console.log(`[jwt-mock] Issuer: ${ISSUER}`);

const app = express();
app.use(express.json());

// JWKS endpoint — agentgateway fetches this to verify tokens
app.get("/.well-known/jwks.json", (_req: Request, res: Response) => {
  res.json({ keys: [publicJWK] });
});

// Token endpoint — mint a JWT with the given claims
app.post("/token", async (req: Request, res: Response) => {
  const { sub, org_id, exp_seconds = 3600 } = req.body as {
    sub?: string;
    org_id?: string;
    exp_seconds?: number;
  };

  if (!sub || !org_id) {
    res.status(400).json({ error: "sub and org_id are required" });
    return;
  }

  const signingKey = await importJWK({ ...privateJWK, alg: "RS256" });

  const token = await new SignJWT({ org_id })
    .setProtectedHeader({ alg: "RS256", kid: KID })
    .setIssuer(ISSUER)
    .setAudience("agentgateway")
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime(`${exp_seconds}s`)
    .sign(signingKey);

  res.json({
    token,
    claims: { sub, org_id, iss: ISSUER, aud: "agentgateway" },
    expires_in: exp_seconds,
  });
});

app.get("/health", (_req: Request, res: Response) => {
  res.json({ status: "ok", issuer: ISSUER, kid: KID });
});

app.listen(PORT, () => {
  console.log(`[jwt-mock] Listening on :${PORT}`);
  console.log(`[jwt-mock] JWKS: http://localhost:${PORT}/.well-known/jwks.json`);
  console.log(`[jwt-mock] Token: POST http://localhost:${PORT}/token`);
});
