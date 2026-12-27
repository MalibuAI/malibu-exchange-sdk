/** Machine-readable error codes raised by the SDK and the offline verifier. */
export type MalibuErrorCode =
  | "base64url"
  | "json"
  | "utf8"
  | "not_object"
  | "forbidden_exchange_sig"
  | "non_canonical_jcs"
  | "unsafe_number"
  | "schema_mismatch"
  | "invalid_envelope"
  | "unknown_key"
  | "key_not_usable"
  | "invalid_key"
  | "bad_signature"
  | "invalid_payload"
  | "missing_provider_envelope"
  | "core_sha256_mismatch"
  | "arithmetic_check"
  | "role_isolation"
  | "invalid_bid"
  | "http"
  | "api";

/** Base class for every error thrown by this package. */
export class MalibuError extends Error {
  readonly code: MalibuErrorCode;

  constructor(code: MalibuErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "MalibuError";
    this.code = code;
  }
}

/** Non-2xx HTTP response from the exchange API. */
export class ApiError extends MalibuError {
  readonly status: number;
  /** `error.code` from the response body, when present. */
  readonly apiCode: string | undefined;
  /** Raw response body. */
  readonly body: string;

  constructor(status: number, message: string, details: { apiCode?: string; body: string }) {
    super("api", `API error ${status}: ${message}`);
    this.name = "ApiError";
    this.status = status;
    this.apiCode = details.apiCode;
    this.body = details.body;
  }
}
