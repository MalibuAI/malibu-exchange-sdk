import { MalibuError } from "./errors.js";
import { MAX_SAFE_INTEGER, isPlainObject } from "./jcs.js";

export function expectObject(value: unknown, what: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new MalibuError("invalid_payload", `${what} must be a JSON object`);
  }
  return value;
}

export function expectArray(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new MalibuError("invalid_payload", `${what} must be an array`);
  }
  return value;
}

export function expectStringField(obj: Record<string, unknown>, key: string, what: string): string {
  const value = obj[key];
  if (typeof value !== "string") {
    throw new MalibuError("invalid_payload", `${what}.${key} must be a string`);
  }
  return value;
}

export function expectNumberField(obj: Record<string, unknown>, key: string, what: string): number {
  const value = obj[key];
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_SAFE_INTEGER
  ) {
    throw new MalibuError("invalid_payload", `${what}.${key} must be a non-negative safe integer`);
  }
  return value;
}

export function expectBooleanField(
  obj: Record<string, unknown>,
  key: string,
  what: string,
): boolean {
  const value = obj[key];
  if (typeof value !== "boolean") {
    throw new MalibuError("invalid_payload", `${what}.${key} must be a boolean`);
  }
  return value;
}

export function expectOptionalStringField(
  obj: Record<string, unknown>,
  key: string,
  what: string,
): string | null | undefined {
  const value = obj[key];
  if (value === undefined || value === null || typeof value === "string") {
    return value;
  }
  throw new MalibuError("invalid_payload", `${what}.${key} must be a string or null`);
}

export function expectOptionalNumberField(
  obj: Record<string, unknown>,
  key: string,
  what: string,
): number | null | undefined {
  const value = obj[key];
  if (value === undefined || value === null) {
    return value;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_SAFE_INTEGER) {
    throw new MalibuError("invalid_payload", `${what}.${key} must be a non-negative safe integer or null`);
  }
  return value;
}

export function expectObjectField(obj: Record<string, unknown>, key: string, what: string): Record<string, unknown> {
  return expectObject(obj[key], `${what}.${key}`);
}
