import { describe, expect, it, beforeAll, afterAll, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { eq } from "drizzle-orm";
import { Effect, Layer, Option } from "effect";
import * as schema from "../../src/db/schema";
import { apiKeys } from "../../src/db/schema";
import { Db, type DbClient } from "../../src/db/client";
import {
  ApiKeyRepository,
  ApiKeyRepositoryLive,
  type CreateApiKeyInput,
} from "../../src/repositories/api-key";
import { unlinkSync, existsSync } from "node:fs";

const TEST_DB_PATH = "./test-api-key-repo.db";

describe("ApiKeyRepository", () => {
  let sqlite: Database;
  let db: DbClient;
  let testLayer: Layer.Layer<ApiKeyRepository>;

  beforeAll(() => {
    // Clean up any existing test database
    if (existsSync(TEST_DB_PATH)) {
      unlinkSync(TEST_DB_PATH);
    }

    // Create fresh database and run migrations
    sqlite = new Database(TEST_DB_PATH, { create: true });
    db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: "./src/db/migrations" });

    // Create a test layer that provides Db directly
    const TestDbLayer = Layer.succeed(Db, db);
    testLayer = ApiKeyRepositoryLive.pipe(Layer.provide(TestDbLayer));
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

  describe("create", () => {
    it("inserts a row and returns the ApiKey record", async () => {
      const input: CreateApiKeyInput = {
        keyHash: "$argon2id$v=19$m=65536,t=3,p=4$testsalt$testhash",
        userId: "user-test-001",
        rateLimit: 100,
      };

      const program = Effect.gen(function* () {
        const repo = yield* ApiKeyRepository;
        return yield* repo.create(input);
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(result.id).toBeDefined();
      expect(result.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      );
      expect(result.keyHash).toBe(input.keyHash);
      expect(result.userId).toBe(input.userId);
      expect(result.rateLimit).toBe(100);
      expect(result.isActive).toBe(true);
      expect(result.createdAt).toBeInstanceOf(Date);
      expect(result.lastUsedAt).toBeNull();
    });

    it("uses default rate limit when not specified", async () => {
      const input: CreateApiKeyInput = {
        keyHash: "$argon2id$v=19$m=65536,t=3,p=4$salt2$hash2",
        userId: "user-test-002",
      };

      const program = Effect.gen(function* () {
        const repo = yield* ApiKeyRepository;
        return yield* repo.create(input);
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(result.rateLimit).toBe(60); // Default from schema
    });
  });

  describe("findByHash", () => {
    it("returns Option.some for existing active key", async () => {
      const input: CreateApiKeyInput = {
        keyHash: "$argon2id$v=19$m=65536,t=3,p=4$findhash$test",
        userId: "user-find-001",
      };

      const program = Effect.gen(function* () {
        const repo = yield* ApiKeyRepository;
        yield* repo.create(input);
        return yield* repo.findByHash(input.keyHash);
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(Option.isSome(result)).toBe(true);
      if (Option.isSome(result)) {
        expect(result.value.keyHash).toBe(input.keyHash);
        expect(result.value.userId).toBe(input.userId);
      }
    });

    it("returns Option.none for non-existent key", async () => {
      const program = Effect.gen(function* () {
        const repo = yield* ApiKeyRepository;
        return yield* repo.findByHash("$argon2id$v=19$nonexistent$hash");
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(Option.isNone(result)).toBe(true);
    });

    it("returns Option.none for deactivated key", async () => {
      const input: CreateApiKeyInput = {
        keyHash: "$argon2id$v=19$m=65536,t=3,p=4$deactivated$hash",
        userId: "user-deactivated",
      };

      const program = Effect.gen(function* () {
        const repo = yield* ApiKeyRepository;
        const created = yield* repo.create(input);
        yield* repo.deactivate(created.id);
        return yield* repo.findByHash(input.keyHash);
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(Option.isNone(result)).toBe(true);
    });
  });

  describe("updateLastUsed", () => {
    it("updates the lastUsedAt timestamp", async () => {
      const input: CreateApiKeyInput = {
        keyHash: "$argon2id$v=19$m=65536,t=3,p=4$lastused$hash",
        userId: "user-lastused",
      };

      const program = Effect.gen(function* () {
        const repo = yield* ApiKeyRepository;
        const created = yield* repo.create(input);

        // Initially lastUsedAt is null
        expect(created.lastUsedAt).toBeNull();

        // Small delay to ensure timestamp difference
        yield* Effect.sleep("10 millis");

        yield* repo.updateLastUsed(created.id);
        return yield* repo.findByHash(input.keyHash);
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(Option.isSome(result)).toBe(true);
      if (Option.isSome(result)) {
        expect(result.value.lastUsedAt).toBeInstanceOf(Date);
        expect(result.value.lastUsedAt).not.toBeNull();
      }
    });
  });

  describe("deactivate", () => {
    it("sets isActive to false", async () => {
      const input: CreateApiKeyInput = {
        keyHash: "$argon2id$v=19$m=65536,t=3,p=4$deactivate$hash",
        userId: "user-to-deactivate",
      };

      // First create and deactivate via Effect
      const createdId = await Effect.runPromise(
        Effect.gen(function* () {
          const repo = yield* ApiKeyRepository;
          const created = yield* repo.create(input);
          expect(created.isActive).toBe(true);
          yield* repo.deactivate(created.id);
          return created.id;
        }).pipe(Effect.provide(testLayer))
      );

      // Query directly from db to verify (since findByHash filters inactive)
      const results = await db
        .select()
        .from(apiKeys)
        .where(eq(apiKeys.id, createdId));

      const record = results[0];
      expect(record).toBeDefined();
      expect(record?.isActive).toBe(false);
    });
  });
});
