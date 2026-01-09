import {
  describe,
  expect,
  it,
  beforeAll,
  afterAll,
  beforeEach,
} from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { Effect, Layer, Exit } from "effect";
import * as schema from "../../src/db/schema";
import { apiKeys } from "../../src/db/schema";
import { Db, type DbClient } from "../../src/db/client";
import {
  ApiKeyRepository,
  ApiKeyRepositoryLive,
} from "../../src/repositories/api-key";
import { CryptoService, CryptoServiceLive } from "../../src/services/crypto";
import { AppConfig } from "../../src/config";
import { AuthMiddleware, AuthMiddlewareLive, AuthError } from "../../src/middleware/auth";
import { decodeApiKeySync } from "../../src/schemas/api-key";
import { unlinkSync, existsSync } from "node:fs";

const TEST_DB_PATH = "./test-auth-middleware.db";

describe("AuthMiddleware", () => {
  let sqlite: Database;
  let db: DbClient;
  let testLayer: Layer.Layer<AuthMiddleware>;

  // Test API key (32 char alphanumeric)
  const testApiKey = "abcdefghijklmnopqrstuvwxyz123456";

  beforeAll(async () => {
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

    // Compose layers: AuthMiddleware needs ApiKeyRepository and CryptoService
    const repoLayer = ApiKeyRepositoryLive.pipe(Layer.provide(TestDbLayer));
    const cryptoLayer = CryptoServiceLive.pipe(Layer.provide(TestConfigLayer));

    testLayer = AuthMiddlewareLive.pipe(
      Layer.provide(repoLayer),
      Layer.provide(cryptoLayer)
    );

    // Create a test API key in the database
    const hashProgram = Effect.gen(function* () {
      const cryptoSvc = yield* CryptoService;
      // Properly decode the test key to get branded type
      const validApiKey = decodeApiKeySync(testApiKey);
      return yield* cryptoSvc.hashApiKey(validApiKey);
    });

    const hash = await Effect.runPromise(
      hashProgram.pipe(Effect.provide(cryptoLayer))
    );

    // Insert directly into database
    await db.insert(apiKeys).values({
      id: crypto.randomUUID(),
      keyHash: hash,
      userId: "test-user",
      createdAt: new Date(),
      lastUsedAt: null,
      rateLimit: 60,
      isActive: true,
    });
  });

  afterAll(() => {
    sqlite.close();
    if (existsSync(TEST_DB_PATH)) {
      unlinkSync(TEST_DB_PATH);
    }
  });

  beforeEach(async () => {
    // Don't clear keys - we need the test key to persist
  });

  describe("authenticate", () => {
    it("returns 401 Unauthorized for request without Authorization header", async () => {
      const program = Effect.gen(function* () {
        const auth = yield* AuthMiddleware;
        return yield* auth.authenticate(null);
      });

      const exit = await Effect.runPromiseExit(
        program.pipe(Effect.provide(testLayer))
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const error = exit.cause;
        expect(error._tag).toBe("Fail");
        if (error._tag === "Fail") {
          expect(error.error).toBeInstanceOf(AuthError);
          expect((error.error as AuthError).code).toBe("MISSING_HEADER");
        }
      }
    });

    it("returns 401 Unauthorized for request with invalid Bearer token format", async () => {
      const program = Effect.gen(function* () {
        const auth = yield* AuthMiddleware;
        return yield* auth.authenticate("InvalidFormat token123");
      });

      const exit = await Effect.runPromiseExit(
        program.pipe(Effect.provide(testLayer))
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const error = exit.cause;
        expect(error._tag).toBe("Fail");
        if (error._tag === "Fail") {
          expect((error.error as AuthError).code).toBe("INVALID_FORMAT");
        }
      }
    });

    it("returns 401 Unauthorized for request with invalid API key", async () => {
      const program = Effect.gen(function* () {
        const auth = yield* AuthMiddleware;
        // Valid format but non-existent key
        return yield* auth.authenticate(
          "Bearer wrongkeyabcdefghijklmnopqrstuvwxyz"
        );
      });

      const exit = await Effect.runPromiseExit(
        program.pipe(Effect.provide(testLayer))
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const error = exit.cause;
        expect(error._tag).toBe("Fail");
        if (error._tag === "Fail") {
          expect((error.error as AuthError).code).toBe("INVALID_KEY");
        }
      }
    });

    it("returns 401 Unauthorized for API key with invalid format (too short)", async () => {
      const program = Effect.gen(function* () {
        const auth = yield* AuthMiddleware;
        return yield* auth.authenticate("Bearer tooshort");
      });

      const exit = await Effect.runPromiseExit(
        program.pipe(Effect.provide(testLayer))
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const error = exit.cause;
        expect(error._tag).toBe("Fail");
        if (error._tag === "Fail") {
          expect((error.error as AuthError).code).toBe("INVALID_KEY");
          expect((error.error as AuthError).message).toBe(
            "Invalid API key format"
          );
        }
      }
    });

    it("attaches ApiKeyContext for valid Bearer token", async () => {
      const program = Effect.gen(function* () {
        const auth = yield* AuthMiddleware;
        return yield* auth.authenticate(`Bearer ${testApiKey}`);
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(result.apiKeyRecord).toBeDefined();
      expect(result.apiKeyRecord.userId).toBe("test-user");
      expect(result.apiKeyRecord.isActive).toBe(true);
    });

    it("updates lastUsedAt timestamp on successful authentication", async () => {
      const program = Effect.gen(function* () {
        const auth = yield* AuthMiddleware;
        return yield* auth.authenticate(`Bearer ${testApiKey}`);
      });

      await Effect.runPromise(program.pipe(Effect.provide(testLayer)));

      // Check that lastUsedAt was updated from null to a date
      const updatedKeys = await db.select().from(apiKeys);
      const updatedLastUsed = updatedKeys[0]?.lastUsedAt;

      // The key should now have a lastUsedAt timestamp
      expect(updatedLastUsed).not.toBeNull();
      expect(updatedLastUsed).toBeDefined();
      expect(updatedLastUsed).toBeInstanceOf(Date);
    });

    it("returns 401 for deactivated API key", async () => {
      // Create a deactivated key
      const deactivatedKey = "deactivatedkey12345678901234567890";

      // Hash and insert the deactivated key
      const hashProgram = Effect.gen(function* () {
        const cryptoSvc = yield* CryptoService;
        const validDeactivatedKey = decodeApiKeySync(deactivatedKey);
        return yield* cryptoSvc.hashApiKey(validDeactivatedKey);
      });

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
      const cryptoLayer = CryptoServiceLive.pipe(Layer.provide(TestConfigLayer));

      const hash = await Effect.runPromise(
        hashProgram.pipe(Effect.provide(cryptoLayer))
      );

      await db.insert(apiKeys).values({
        id: crypto.randomUUID(),
        keyHash: hash,
        userId: "deactivated-user",
        createdAt: new Date(),
        lastUsedAt: null,
        rateLimit: 60,
        isActive: false, // Deactivated
      });

      const program = Effect.gen(function* () {
        const auth = yield* AuthMiddleware;
        return yield* auth.authenticate(`Bearer ${deactivatedKey}`);
      });

      const exit = await Effect.runPromiseExit(
        program.pipe(Effect.provide(testLayer))
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const error = exit.cause;
        expect(error._tag).toBe("Fail");
        if (error._tag === "Fail") {
          expect((error.error as AuthError).code).toBe("INVALID_KEY");
        }
      }
    });
  });
});
