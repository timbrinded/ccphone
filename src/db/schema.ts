import { sqliteTable, text, integer, index } from "drizzle-orm/sqlite-core";

/**
 * API Keys table for authentication
 * Stores hashed API keys with rate limiting and usage tracking
 */
export const apiKeys = sqliteTable("api_keys", {
  // UUID primary key
  id: text("id").primaryKey(),

  // Argon2 hash of the API key (PHC format)
  keyHash: text("key_hash").notNull(),

  // User/tenant identifier for multi-tenancy
  userId: text("user_id").notNull(),

  // Unix timestamp when the key was created
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),

  // Unix timestamp of last API call with this key (nullable for never-used keys)
  lastUsedAt: integer("last_used_at", { mode: "timestamp" }),

  // Requests per minute allowed for this key
  rateLimit: integer("rate_limit").notNull().default(60),

  // Soft delete flag - inactive keys are rejected
  isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
});

// Type inference for select and insert operations
export type ApiKeyRecord = typeof apiKeys.$inferSelect;
export type NewApiKeyRecord = typeof apiKeys.$inferInsert;

/**
 * Jobs table for tracking Claude Code execution jobs
 * Stores job state, input, output, and timing information
 */
export const jobs = sqliteTable(
  "jobs",
  {
    // UUID primary key (JobId branded type at application level)
    id: text("id").primaryKey(),

    // Job state: QUEUED | RUNNING | COMPLETED | FAILED | CANCELLED | TIMED_OUT
    status: text("status").notNull(),

    // Input fields
    prompt: text("prompt").notNull(),
    timeoutSeconds: integer("timeout_seconds").notNull(),
    callbackUrl: text("callback_url"),

    // Foreign key to api_keys table
    apiKeyId: text("api_key_id")
      .notNull()
      .references(() => apiKeys.id),

    // Timestamps (stored as Unix milliseconds)
    createdAt: integer("created_at").notNull(),
    startedAt: integer("started_at"),
    completedAt: integer("completed_at"),

    // Output fields
    error: text("error"),
    result: text("result"),
  },
  (table) => [
    // Index for efficient queries by API key
    index("jobs_api_key_id_idx").on(table.apiKeyId),
    // Index for efficient queries by status (queue polling)
    index("jobs_status_idx").on(table.status),
    // Composite index for finding queued jobs ordered by creation time
    index("jobs_status_created_at_idx").on(table.status, table.createdAt),
  ]
);

// Type inference for select and insert operations
export type JobRecord = typeof jobs.$inferSelect;
export type NewJobRecord = typeof jobs.$inferInsert;
