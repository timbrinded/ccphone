import {
  describe,
  expect,
  it,
  beforeAll,
  afterAll,
} from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { Effect, Layer } from "effect";
import * as schema from "../../src/db/schema";
import { Db, type DbClient } from "../../src/db/client";
import {
  HealthService,
  HealthServiceLive,
  HEALTH_CHECK_DEFAULTS,
} from "../../src/services/health";
import { unlinkSync, existsSync } from "node:fs";

const TEST_DB_PATH = "./test-health-service.db";

describe("HealthService", () => {
  let sqlite: Database;
  let db: DbClient;
  let testLayer: Layer.Layer<HealthService>;

  beforeAll(() => {
    // Clean up any existing test database
    if (existsSync(TEST_DB_PATH)) {
      unlinkSync(TEST_DB_PATH);
    }

    // Create fresh database and run migrations
    sqlite = new Database(TEST_DB_PATH, { create: true });
    db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: "./src/db/migrations" });

    // Create a test layer that provides all dependencies
    const TestDbLayer = Layer.succeed(Db, db);
    testLayer = HealthServiceLive.pipe(Layer.provide(TestDbLayer));
  });

  afterAll(() => {
    sqlite.close();
    // Clean up test database
    if (existsSync(TEST_DB_PATH)) {
      unlinkSync(TEST_DB_PATH);
    }
  });

  describe("dbHealthCheck", () => {
    it("returns healthy status with latency when database is accessible", async () => {
      const program = Effect.gen(function* () {
        const health = yield* HealthService;
        const result = yield* health.dbHealthCheck();
        return result;
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(result.status).toBe("healthy");
      expect(typeof result.latencyMs).toBe("number");
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
      expect(result.error).toBeUndefined();
    });

    it("reports latency as a reasonable value (less than 1 second for simple query)", async () => {
      const program = Effect.gen(function* () {
        const health = yield* HealthService;
        const result = yield* health.dbHealthCheck();
        return result;
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      // A simple SELECT 1 should complete in well under 1 second
      expect(result.latencyMs).toBeLessThan(1000);
    });

    it("returns unhealthy status when database connection fails", async () => {
      // Create a separate test with an invalid database to simulate failure
      // We'll create a db client pointing to a closed database
      const closedSqlite = new Database(":memory:");
      const closedDb = drizzle(closedSqlite, { schema });
      closedSqlite.close(); // Close to simulate connection failure

      const FailingDbLayer = Layer.succeed(Db, closedDb);
      const failingLayer = HealthServiceLive.pipe(Layer.provide(FailingDbLayer));

      const program = Effect.gen(function* () {
        const health = yield* HealthService;
        const result = yield* health.dbHealthCheck();
        return result;
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(failingLayer))
      );

      expect(result.status).toBe("unhealthy");
      expect(typeof result.latencyMs).toBe("number");
      expect(result.error).toBeDefined();
    });

    it("includes error message when health check fails", async () => {
      // Create a closed database connection to force failure
      const closedSqlite = new Database(":memory:");
      const closedDb = drizzle(closedSqlite, { schema });
      closedSqlite.close();

      const FailingDbLayer = Layer.succeed(Db, closedDb);
      const failingLayer = HealthServiceLive.pipe(Layer.provide(FailingDbLayer));

      const program = Effect.gen(function* () {
        const health = yield* HealthService;
        const result = yield* health.dbHealthCheck();
        return result;
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(failingLayer))
      );

      expect(result.status).toBe("unhealthy");
      expect(result.error).toBeDefined();
      expect(typeof result.error).toBe("string");
      expect(result.error!.length).toBeGreaterThan(0);
    });

    it("never throws - always returns a ComponentHealth result", async () => {
      // Even with a completely broken DB, should return a result, not throw
      const closedSqlite = new Database(":memory:");
      const closedDb = drizzle(closedSqlite, { schema });
      closedSqlite.close();

      const FailingDbLayer = Layer.succeed(Db, closedDb);
      const failingLayer = HealthServiceLive.pipe(Layer.provide(FailingDbLayer));

      const program = Effect.gen(function* () {
        const health = yield* HealthService;
        // This should never throw, even with a broken DB
        const result = yield* health.dbHealthCheck();
        return result;
      });

      // This should complete without throwing
      const result = await Effect.runPromise(
        program.pipe(Effect.provide(failingLayer))
      );

      // Should get a valid ComponentHealth result
      expect(result).toHaveProperty("status");
      expect(result).toHaveProperty("latencyMs");
    });
  });

  describe("HEALTH_CHECK_DEFAULTS", () => {
    it("has correct default values", () => {
      expect(HEALTH_CHECK_DEFAULTS.maxRetries).toBe(3);
      expect(HEALTH_CHECK_DEFAULTS.retryBaseDelayMs).toBe(100);
    });
  });
});
