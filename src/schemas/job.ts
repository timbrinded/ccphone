import { Schema } from "effect";

/**
 * Job schema definition with branded types
 *
 * Fields:
 * - id: JobId branded UUID
 * - status: JobStatus enum (QUEUED|RUNNING|COMPLETED|FAILED|CANCELLED|TIMED_OUT)
 * - prompt: string (the LLM prompt)
 * - timeout_seconds: number (execution timeout)
 * - callback_url: optional HTTPS URL for webhook
 * - api_key_id: foreign key to api_keys table
 * - created_at: timestamp when job was submitted
 * - started_at: timestamp when execution started (nullable)
 * - completed_at: timestamp when execution finished (nullable)
 * - error: error message if failed (nullable)
 * - result: job output if completed (nullable)
 */

// UUID v4 pattern for validation
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * JobId branded type - UUID identifier for jobs
 */
export const JobIdSchema = Schema.String.pipe(
  Schema.pattern(UUID_PATTERN, {
    message: () => "JobId must be a valid UUID v4",
  }),
  Schema.brand("JobId")
);

export type JobId = typeof JobIdSchema.Type;

/**
 * JobStatus enum - all possible job states
 */
export const JobStatusSchema = Schema.Literal(
  "QUEUED",
  "RUNNING",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
  "TIMED_OUT"
);

export type JobStatus = typeof JobStatusSchema.Type;

// Convenience constants for job statuses
export const JobStatus = {
  QUEUED: "QUEUED",
  RUNNING: "RUNNING",
  COMPLETED: "COMPLETED",
  FAILED: "FAILED",
  CANCELLED: "CANCELLED",
  TIMED_OUT: "TIMED_OUT",
} as const;

/**
 * HTTPS URL validation schema (reused from job-input)
 */
const HttpsUrl = Schema.String.pipe(
  Schema.filter(
    (value) => {
      try {
        const url = new URL(value);
        return url.protocol === "https:";
      } catch {
        return false;
      }
    },
    {
      message: () => "callback_url must be a valid HTTPS URL",
    }
  ),
  Schema.brand("HttpsUrl")
);

/**
 * Job schema - complete job record as stored in database
 */
export const JobSchema = Schema.Struct({
  // Primary key
  id: JobIdSchema,

  // Job state
  status: JobStatusSchema,

  // Input fields
  prompt: Schema.String,
  timeout_seconds: Schema.Number.pipe(Schema.int()),
  callback_url: Schema.NullOr(HttpsUrl),

  // Foreign key to api_keys
  api_key_id: Schema.String,

  // Timestamps (stored as Unix milliseconds)
  created_at: Schema.Number.pipe(Schema.int()),
  started_at: Schema.NullOr(Schema.Number.pipe(Schema.int())),
  completed_at: Schema.NullOr(Schema.Number.pipe(Schema.int())),

  // Output fields
  error: Schema.NullOr(Schema.String),
  result: Schema.NullOr(Schema.String),
});

export type Job = typeof JobSchema.Type;

/**
 * JobCreate - fields needed to create a new job (excludes generated fields)
 */
export const JobCreateSchema = Schema.Struct({
  prompt: Schema.String.pipe(
    Schema.minLength(1, { message: () => "prompt cannot be empty" })
  ),
  timeout_seconds: Schema.Number.pipe(Schema.int()),
  callback_url: Schema.NullOr(HttpsUrl),
  api_key_id: Schema.String,
});

export type JobCreate = typeof JobCreateSchema.Type;

// Decode unknown value to Job (validates all fields)
export const decodeJob = Schema.decodeUnknown(JobSchema);

// Synchronous decode for cases where Effect is not needed
export const decodeJobSync = Schema.decodeUnknownSync(JobSchema);

// Decode JobCreate input
export const decodeJobCreate = Schema.decodeUnknown(JobCreateSchema);
export const decodeJobCreateSync = Schema.decodeUnknownSync(JobCreateSchema);
