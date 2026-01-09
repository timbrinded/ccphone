import { describe, expect, it, beforeAll, afterAll, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import * as schema from "../../src/db/schema";
import { apiKeys } from "../../src/db/schema";
import { Db, type DbClient } from "../../src/db/client";
import { AppConfig } from "../../src/config";
import { ApiKeyRepository, ApiKeyRepositoryLive } from "../../src/repositories/api-key";
import { CryptoService, CryptoServiceLive } from "../../src/services/crypto";
import { generateSecureApiKey, generateAndStoreApiKey } from "../../src/cli/generate-key";
import { decodeApiKeySync } from "../../src/schemas/api-key";
import { unlinkSync, existsSync } from "node:fs";

const TEST_DB_PATH = "./test-generate-key.db";

describe("API Key Generation CLI", () => {
  let sqlite: Database;
  let db: DbClient;
  let testLayer: Layer.Layer<ApiKeyRepository | CryptoService>;

  beforeAll(() => {
    // Clean up any existing test database
    if (existsSync(TEST_DB_PATH)) {
      unlinkSync(TEST_DB_PATH);
    }

    // Create fresh database and run migrations
    sqlite = new Database(TEST_DB_PATH, { create: true });
    db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: "./src/db/migrations" });

    // Create test layers
    const TestDbLayer = Layer.succeed(Db, db);
    const TestConfigLayer = Layer.succeed(AppConfig, {
      dbPath: TEST_DB_PATH,
      maxConcurrency: 5,
      jobTimeoutSeconds: 300,
      apiKeyHashRounds: 3,
      port: 3000,
      corsOrigins: "*",
      maxQueueDepth: 1000,
      maxResultSize: 10 * 1024 * 1024,
      resultRetentionDays: 7,
    });

    const repoLayer = ApiKeyRepositoryLive.pipe(Layer.provide(TestDbLayer));
    const cryptoLayer = CryptoServiceLive.pipe(Layer.provide(TestConfigLayer));

    testLayer = Layer.mergeAll(repoLayer, cryptoLayer);
  });

  afterAll(() => {
    sqlite.close();
    // Clean up test database
    if (existsSync(TEST_DB_PATH)) {
      unlinkSync(TEST_DB_PATH);
    }
  });

  beforeEach(async () => {
    // Clear all api_keys before each test for isolation
    await db.delete(apiKeys);
  });

  describe("generateSecureApiKey", () => {
    it("generates a 32-character key by default", () => {
      const key = generateSecureApiKey();
      expect(key).toHaveLength(32);
    });

    it("generates keys of custom length", () => {
      const key = generateSecureApiKey(64);
      expect(key).toHaveLength(64);
    });

    it("generates only alphanumeric characters", () => {
      const key = generateSecureApiKey();
      expect(key).toMatch(/^[a-zA-Z0-9]+$/);
    });

    it("generates unique keys on each call", () => {
      const keys = new Set<string>();
      for (let i = 0; i < 100; i++) {
        keys.add(generateSecureApiKey());
      }
      // All 100 keys should be unique
      expect(keys.size).toBe(100);
    });

    it("passes ApiKey schema validation", () => {
      const key = generateSecureApiKey();
      // Should not throw
      const apiKey = decodeApiKeySync(key);
      expect(String(apiKey)).toBe(key);
    });
  });

  describe("generateAndStoreApiKey", () => {
    it("generates key and stores hash in database", async () => {
      const program = generateAndStoreApiKey("test-user");

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      // Verify the returned key is valid
      expect(result.apiKey).toHaveLength(32);
      expect(result.apiKey).toMatch(/^[a-zA-Z0-9]+$/);

      // Verify the API key ID is a valid UUID
      expect(result.apiKeyId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      );

      // Verify the record was stored in database
      const records = await db
        .select()
        .from(apiKeys)
        .where(eq(apiKeys.id, result.apiKeyId));

      expect(records).toHaveLength(1);
      expect(records[0]!.userId).toBe("test-user");
      expect(records[0]!.isActive).toBe(true);
    });

    it("stores hashed key, not plain key", async () => {
      const program = generateAndStoreApiKey("test-user");

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      // Get the stored record
      const records = await db
        .select()
        .from(apiKeys)
        .where(eq(apiKeys.id, result.apiKeyId));

      expect(records).toHaveLength(1);
      const storedHash = records[0]!.keyHash;

      // The stored hash should be an Argon2 hash, not the plain key
      expect(storedHash).toStartWith("$argon2id$");
      expect(storedHash).not.toBe(result.apiKey);
    });

    it("generated key can authenticate via CryptoService", async () => {
      // First generate and store the key
      const genProgram = generateAndStoreApiKey("auth-test-user");
      const result = await Effect.runPromise(
        genProgram.pipe(Effect.provide(testLayer))
      );

      // Get the stored hash from database
      const records = await db
        .select()
        .from(apiKeys)
        .where(eq(apiKeys.id, result.apiKeyId));

      const storedHash = records[0]!.keyHash;

      // Verify the plain key against the stored hash
      const verifyProgram = Effect.gen(function* () {
        const crypto = yield* CryptoService;
        return yield* crypto.verifyApiKey(
          decodeApiKeySync(result.apiKey),
          storedHash
        );
      });

      const isValid = await Effect.runPromise(
        verifyProgram.pipe(Effect.provide(testLayer))
      );

      expect(isValid).toBe(true);
    });

    it("uses custom rate limit when provided", async () => {
      const program = generateAndStoreApiKey("rate-limit-user", 200);

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      // Verify the rate limit was stored
      const records = await db
        .select()
        .from(apiKeys)
        .where(eq(apiKeys.id, result.apiKeyId));

      expect(records[0]!.rateLimit).toBe(200);
    });

    it("uses default rate limit when not provided", async () => {
      const program = generateAndStoreApiKey("default-rate-user");

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      // Verify default rate limit (60 from schema default)
      const records = await db
        .select()
        .from(apiKeys)
        .where(eq(apiKeys.id, result.apiKeyId));

      expect(records[0]!.rateLimit).toBe(60);
    });

    it("associates key with the specified user ID", async () => {
      const userId = "specific-user-123";
      const program = generateAndStoreApiKey(userId);

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      const records = await db
        .select()
        .from(apiKeys)
        .where(eq(apiKeys.id, result.apiKeyId));

      expect(records[0]!.userId).toBe(userId);
    });

    it("creates active key by default", async () => {
      const program = generateAndStoreApiKey("active-test-user");

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      const records = await db
        .select()
        .from(apiKeys)
        .where(eq(apiKeys.id, result.apiKeyId));

      expect(records[0]!.isActive).toBe(true);
    });
  });
});
