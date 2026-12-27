import crypto from "node:crypto";

import { canonicalizeJCS, encodeUnpadded } from "../dist/index.js";

/** Generate an Ed25519 key pair with a raw base64url public key. */
export function makeKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const der = publicKey.export({ format: "der", type: "spki" });
  const raw = der.subarray(der.length - 32);
  return { privateKey, pubkeyB64: encodeUnpadded(raw) };
}

export function signRaw(privateKey, kid, schema, rawBytes) {
  const message = Buffer.concat([Buffer.from(`${schema}\n`, "utf8"), Buffer.from(rawBytes)]);
  const signature = crypto.sign(null, message, privateKey);
  return {
    schema,
    kid,
    raw_jcs_b64: encodeUnpadded(rawBytes),
    sig_b64: encodeUnpadded(signature),
  };
}

export function makeDetachedEnvelope(privateKey, kid, schema, payload) {
  const raw = Buffer.from(canonicalizeJCS(payload), "utf8");
  return signRaw(privateKey, kid, schema, raw);
}

export function makeSignedBid(privateKey, kid, unsignedBid) {
  const raw = Buffer.from(canonicalizeJCS(unsignedBid), "utf8");
  const message = Buffer.concat([Buffer.from("ce-bid/v1\n", "utf8"), raw]);
  const signature = crypto.sign(null, message, privateKey);
  return { ...unsignedBid, signing: { kid, sig_b64: encodeUnpadded(signature) } };
}
