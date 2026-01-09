import { Context, Effect, Layer, Option } from "effect";
import { eq } from "drizzle-orm";
import { Db, type DbClient } from "../db/client";
import { apiKeys, type ApiKeyRecord, type NewApiKeyRecord } from "../db/schema";

/**
 * Error types for ApiKeyRepository operations
 */
export class ApiKeyRepositoryError {
  readonly _tag = "ApiKeyRepositoryError";
  constructor(readonly message: string, readonly cause?: unknown) {}
}

/**
 * Input for creating a new API key record
 * Omits id and createdAt which are generated, and lastUsedAt which starts null
 */
export interface CreateApiKeyInput {
  readonly keyHash: string;
  readonly userId: string;
  readonly rateLimit?: number;
}

/**
 * ApiKeyRepository service interface
 * Provides CRUD operations for API key records
 */
export interface ApiKeyRepositoryInterface {
  /**
   * Create a new API key record.
   * Generates a UUID for the id and sets createdAt to now.
   */
  readonly create: (
    input: CreateApiKeyInput
  ) => Effect.Effect<ApiKeyRecord, ApiKeyRepositoryError>;

  /**
   * Find an API key record by its hash.
   * Used during authentication to look up keys.
   * Returns Option.none if no matching active key is found.
   */
  readonly findByHash: (
    hash: string
  ) => Effect.Effect<Option.Option<ApiKeyRecord>, ApiKeyRepositoryError>;

  /**
   * Update the lastUsedAt timestamp for an API key.
   * Called after successful authentication.
   */
  readonly updateLastUsed: (
    id: string
  ) => Effect.Effect<void, ApiKeyRepositoryError>;

  /**
   * Deactivate an API key by setting isActive to false.
   * This is a soft delete - the record remains for audit purposes.
   */
  readonly deactivate: (
    id: string
  ) => Effect.Effect<void, ApiKeyRepositoryError>;

  /**
   * Find all active API key records.
   * Used during authentication to iterate and verify against each hash.
   */
  readonly findAllActive: () => Effect.Effect<
    readonly ApiKeyRecord[],
    ApiKeyRepositoryError
  >;
}

/**
 * Service tag for dependency injection
 */
export class ApiKeyRepository extends Context.Tag("ApiKeyRepository")<
  ApiKeyRepository,
  ApiKeyRepositoryInterface
>() {}

/**
 * Generate a UUID using crypto.randomUUID()
 */
const generateId = (): string => crypto.randomUUID();

/**
 * Live implementation of ApiKeyRepository using Drizzle ORM
 */
export const ApiKeyRepositoryLive = Layer.effect(
  ApiKeyRepository,
  Effect.gen(function* () {
    const db: DbClient = yield* Db;

    return {
      create: (input: CreateApiKeyInput) =>
        Effect.tryPromise({
          try: async () => {
            const now = new Date();
            const id = generateId();

            const record: NewApiKeyRecord = {
              id,
              keyHash: input.keyHash,
              userId: input.userId,
              createdAt: now,
              lastUsedAt: null,
              rateLimit: input.rateLimit,
              isActive: true,
            };

            await db.insert(apiKeys).values(record);

            // Return the inserted record with all fields
            const results = await db
              .select()
              .from(apiKeys)
              .where(eq(apiKeys.id, id));

            const inserted = results[0];
            if (!inserted) {
              throw new Error("Failed to retrieve inserted record");
            }

            return inserted;
          },
          catch: (error) =>
            new ApiKeyRepositoryError(
              "Failed to create API key",
              error
            ),
        }),

      findByHash: (hash: string) =>
        Effect.tryPromise({
          try: async () => {
            const results = await db
              .select()
              .from(apiKeys)
              .where(eq(apiKeys.keyHash, hash));

            // Return first matching active key, or none
            const activeKey = results.find((r) => r.isActive);
            return activeKey ? Option.some(activeKey) : Option.none();
          },
          catch: (error) =>
            new ApiKeyRepositoryError(
              "Failed to find API key by hash",
              error
            ),
        }),

      updateLastUsed: (id: string) =>
        Effect.tryPromise({
          try: async () => {
            await db
              .update(apiKeys)
              .set({ lastUsedAt: new Date() })
              .where(eq(apiKeys.id, id));
          },
          catch: (error) =>
            new ApiKeyRepositoryError(
              "Failed to update last used timestamp",
              error
            ),
        }),

      deactivate: (id: string) =>
        Effect.tryPromise({
          try: async () => {
            await db
              .update(apiKeys)
              .set({ isActive: false })
              .where(eq(apiKeys.id, id));
          },
          catch: (error) =>
            new ApiKeyRepositoryError(
              "Failed to deactivate API key",
              error
            ),
        }),

      findAllActive: () =>
        Effect.tryPromise({
          try: async () => {
            const results = await db
              .select()
              .from(apiKeys)
              .where(eq(apiKeys.isActive, true));
            return results;
          },
          catch: (error) =>
            new ApiKeyRepositoryError(
              "Failed to find all active API keys",
              error
            ),
        }),
    };
  })
);
