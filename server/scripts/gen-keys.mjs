// Generates the RSA key pair that signs Minecraft profile properties (authlib-injector verifies them).
// Usage:  npm run gen-keys   then paste each block into `npx wrangler secret put <NAME>`.
// Keep the private key. If you lose or change it, every launcher must refetch the server metadata.
import { generateKeyPairSync } from "node:crypto";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 4096,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
console.log("# wrangler secret put YGG_PRIVATE_KEY\n" + privateKey);
console.log("# wrangler secret put YGG_PUBLIC_KEY\n" + publicKey);
