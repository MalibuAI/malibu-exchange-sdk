import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Generate a fresh Ed25519 signing key pair. */
export function generateSigningKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const privateKeyPem = privateKey.export({ format: "pem", type: "pkcs8" });
  const publicDer = publicKey.export({ format: "der", type: "spki" });
  const publicKeyB64 = publicDer.subarray(publicDer.length - 32).toString("base64url");
  return { privateKeyPem, publicKeyB64 };
}

/** Write a private key PEM locally (0o600, refuse to overwrite by default). */
export function writeSigningKeyFile(filePath, pem, { force = false } = {}) {
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  fs.writeFileSync(filePath, pem, {
    encoding: "utf8",
    mode: 0o600,
    flag: force ? "w" : "wx",
  });
}

/** Load an Ed25519 private key from a PEM file. */
export function loadSigningKey(filePath) {
  const pem = fs.readFileSync(filePath, "utf8");
  const key = crypto.createPrivateKey(pem);
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error(
      `signing key ${filePath} must be an Ed25519 private key (got ${key.asymmetricKeyType})`,
    );
  }
  return key;
}

/** Derive the unpadded base64url raw public key from a private key. */
export function publicKeyB64FromPrivateKey(privateKey) {
  const publicKey = crypto.createPublicKey(privateKey);
  const der = publicKey.export({ format: "der", type: "spki" });
  return der.subarray(der.length - 32).toString("base64url");
}
