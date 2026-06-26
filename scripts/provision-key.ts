#!/usr/bin/env node
/**
 * Tenant API Key Provisioner
 *
 * Generates a random API key for a tenant and prints the config snippet
 * needed to register it in agentgateway + .env.
 *
 * Usage:
 *   npx tsx scripts/provision-key.ts --tenant eu-org-1 --env-var TENANT_EU_API_KEY
 */

import crypto from "crypto";

const args = process.argv.slice(2);
const tenantIdx = args.indexOf("--tenant");
const envIdx = args.indexOf("--env-var");

const tenant = tenantIdx >= 0 ? args[tenantIdx + 1] : "my-tenant";
const envVar = envIdx >= 0 ? args[envIdx + 1] : "TENANT_API_KEY";

const key = crypto.randomBytes(32).toString("hex");

console.log("\n=== Generated API Key ===\n");
console.log(`Tenant:  ${tenant}`);
console.log(`Key:     ${key}`);

console.log("\n--- Add to .env ---\n");
console.log(`${envVar}=${key}`);

console.log("\n--- Add to gateway/config.yaml (apiKey.keys section) ---\n");
console.log(`              - key: $${envVar}    # tenant: ${tenant}`);

console.log("\n--- Mint a JWT for this tenant (after services are running) ---\n");
console.log(
  `curl -X POST http://localhost:4456/token \\
  -H "Content-Type: application/json" \\
  -d '{"sub":"${tenant}","org_id":"${tenant}"}'`
);

console.log(
  "\n--- Test the LLM gateway with this API key (no JWT needed) ---\n"
);
console.log(
  `curl http://localhost:8080/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "x-api-key: ${key}" \\
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hello"}]}'`
);
