import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";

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
