import { Schema } from "effect";

/**
 * JobInput schema for validating job submission requests
 *
 * Validation rules:
 * - prompt: required string, max 100,000 characters
 * - timeout_seconds: optional, between 10-600 (defaults handled elsewhere)
 * - callback_url: optional, must be valid HTTPS URL
 */

// Maximum prompt length (100KB of text is generous for LLM prompts)
const MAX_PROMPT_LENGTH = 100_000;

// Timeout bounds in seconds
const MIN_TIMEOUT_SECONDS = 10;
const MAX_TIMEOUT_SECONDS = 600;

/**
 * HTTPS URL validation schema
 * Uses URL constructor for parsing, then validates protocol
 */
const HttpsUrl = Schema.String.pipe(
  Schema.filter((value) => {
    try {
      const url = new URL(value);
      return url.protocol === "https:";
    } catch {
      return false;
    }
  }, {
    message: () => "callback_url must be a valid HTTPS URL",
  }),
  Schema.brand("HttpsUrl")
);

export type HttpsUrl = typeof HttpsUrl.Type;

/**
 * Prompt validation schema
 * - Non-empty string
 * - Maximum 100,000 characters
 */
const Prompt = Schema.String.pipe(
  Schema.minLength(1, {
    message: () => "prompt cannot be empty",
  }),
  Schema.maxLength(MAX_PROMPT_LENGTH, {
    message: () => `prompt must not exceed ${MAX_PROMPT_LENGTH} characters`,
  })
);

/**
 * Timeout validation schema
 * - Between 10-600 seconds
 */
const TimeoutSeconds = Schema.Number.pipe(
  Schema.int({
    message: () => "timeout_seconds must be an integer",
  }),
  Schema.greaterThanOrEqualTo(MIN_TIMEOUT_SECONDS, {
    message: () => `timeout_seconds must be at least ${MIN_TIMEOUT_SECONDS}`,
  }),
  Schema.lessThanOrEqualTo(MAX_TIMEOUT_SECONDS, {
    message: () => `timeout_seconds must not exceed ${MAX_TIMEOUT_SECONDS}`,
  })
);

/**
 * JobInput schema - the complete input validation for job submission
 */
export const JobInputSchema = Schema.Struct({
  prompt: Prompt,
  timeout_seconds: Schema.optional(TimeoutSeconds),
  callback_url: Schema.optional(HttpsUrl),
});

export type JobInput = typeof JobInputSchema.Type;

// Decode unknown value to JobInput (validates all fields)
export const decodeJobInput = Schema.decodeUnknown(JobInputSchema);

// Synchronous decode for cases where Effect is not needed
export const decodeJobInputSync = Schema.decodeUnknownSync(JobInputSchema);

// Export constants for use in tests and documentation
export const JOB_INPUT_LIMITS = {
  MAX_PROMPT_LENGTH,
  MIN_TIMEOUT_SECONDS,
  MAX_TIMEOUT_SECONDS,
} as const;
