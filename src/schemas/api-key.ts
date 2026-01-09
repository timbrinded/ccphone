import { Schema } from "effect";

/**
 * ApiKey branded type and validation schema
 *
 * Validation rules:
 * - Minimum 32 characters
 * - Only alphanumeric characters (a-z, A-Z, 0-9)
 */

// Brand symbol for type safety
const ApiKeyBrand = Symbol.for("ApiKey");

// Alphanumeric pattern regex
const ALPHANUMERIC_PATTERN = /^[a-zA-Z0-9]+$/;

// ApiKey branded type - a string that has been validated
export type ApiKey = string & { readonly [ApiKeyBrand]: typeof ApiKeyBrand };

// Schema for ApiKey validation
export const ApiKey = Schema.String.pipe(
  Schema.minLength(32, {
    message: () => "API key must be at least 32 characters",
  }),
  Schema.pattern(ALPHANUMERIC_PATTERN, {
    message: () => "API key must contain only alphanumeric characters",
  }),
  Schema.brand(ApiKeyBrand)
);

// Type alias for the schema
export type ApiKeySchema = typeof ApiKey;

// Decode unknown value to ApiKey (validates and brands)
export const decodeApiKey = Schema.decodeUnknown(ApiKey);

// Encode ApiKey back to string (removes brand)
export const encodeApiKey = Schema.encode(ApiKey);

// Synchronous decode for cases where Effect is not needed
export const decodeApiKeySync = Schema.decodeUnknownSync(ApiKey);
