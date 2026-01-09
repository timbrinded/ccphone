import { Schema } from "effect";

/**
 * ApiKey branded type and validation schema
 *
 * Validation rules:
 * - Minimum 32 characters
 * - Only alphanumeric characters (a-z, A-Z, 0-9)
 */

// Alphanumeric pattern regex
const ALPHANUMERIC_PATTERN = /^[a-zA-Z0-9]+$/;

// Schema for ApiKey validation
export const ApiKeySchema = Schema.String.pipe(
  Schema.minLength(32, {
    message: () => "API key must be at least 32 characters",
  }),
  Schema.pattern(ALPHANUMERIC_PATTERN, {
    message: () => "API key must contain only alphanumeric characters",
  }),
  Schema.brand("ApiKey")
);

// ApiKey branded type - extracted from schema for type safety
export type ApiKey = typeof ApiKeySchema.Type;

// Decode unknown value to ApiKey (validates and brands)
export const decodeApiKey = Schema.decodeUnknown(ApiKeySchema);

// Encode ApiKey back to string (removes brand)
export const encodeApiKey = Schema.encode(ApiKeySchema);

// Synchronous decode for cases where Effect is not needed
export const decodeApiKeySync = Schema.decodeUnknownSync(ApiKeySchema);
