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
import {
  DockerService,
  DockerServiceLive,
  DockerConnectionError,
  type DockerServiceInterface,
} from "../../src/services/docker";
import { unlinkSync, existsSync } from "node:fs";

const TEST_DB_PATH = "./test-health-service.db";

/**
 * Create a mock DockerService that returns healthy ping
 */
const createMockDockerService = (
  pingResult: boolean = true,
  pingError?: Error
): DockerServiceInterface => ({
  ping: () =>
    pingError
      ? Effect.fail(new DockerConnectionError(pingError.message))
      : Effect.succeed(pingResult),
  createContainer: () => Effect.fail(new DockerConnectionError("not implemented")),
  startContainer: () => Effect.fail(new DockerConnectionError("not implemented")),
  stopContainer: () => Effect.fail(new DockerConnectionError("not implemented")),
  removeContainer: () => Effect.fail(new DockerConnectionError("not implemented")),
  waitForContainer: () => Effect.fail(new DockerConnectionError("not implemented")),
  getContainerLogs: () => Effect.fail(new DockerConnectionError("not implemented")),
  inspectContainer: () => Effect.fail(new DockerConnectionError("not implemented")),
  listContainers: () => Effect.fail(new DockerConnectionError("not implemented")),
  runContainer: () => Effect.fail(new DockerConnectionError("not implemented")),
});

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
    const TestDockerLayer = Layer.succeed(DockerService, createMockDockerService(true));
    testLayer = HealthServiceLive.pipe(
      Layer.provide(Layer.merge(TestDbLayer, TestDockerLayer))
    );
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
      const MockDockerLayer = Layer.succeed(DockerService, createMockDockerService(true));
      const failingLayer = HealthServiceLive.pipe(
        Layer.provide(Layer.merge(FailingDbLayer, MockDockerLayer))
      );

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
      const MockDockerLayer = Layer.succeed(DockerService, createMockDockerService(true));
      const failingLayer = HealthServiceLive.pipe(
        Layer.provide(Layer.merge(FailingDbLayer, MockDockerLayer))
      );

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
      const MockDockerLayer = Layer.succeed(DockerService, createMockDockerService(true));
      const failingLayer = HealthServiceLive.pipe(
        Layer.provide(Layer.merge(FailingDbLayer, MockDockerLayer))
      );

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

  describe("dockerHealthCheck", () => {
    it("returns healthy status when Docker daemon is accessible", async () => {
      const program = Effect.gen(function* () {
        const health = yield* HealthService;
        const result = yield* health.dockerHealthCheck();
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

    it("reports latency as a reasonable value (less than 1 second for ping)", async () => {
      const program = Effect.gen(function* () {
        const health = yield* HealthService;
        const result = yield* health.dockerHealthCheck();
        return result;
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      // A ping should complete in well under 1 second
      expect(result.latencyMs).toBeLessThan(1000);
    });

    it("returns unhealthy status when Docker daemon connection fails", async () => {
      // Create layer with Docker mock that fails
      const TestDbLayer = Layer.succeed(Db, db);
      const FailingDockerLayer = Layer.succeed(
        DockerService,
        createMockDockerService(false, new Error("Cannot connect to Docker daemon"))
      );
      const failingLayer = HealthServiceLive.pipe(
        Layer.provide(Layer.merge(TestDbLayer, FailingDockerLayer))
      );

      const program = Effect.gen(function* () {
        const health = yield* HealthService;
        const result = yield* health.dockerHealthCheck();
        return result;
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(failingLayer))
      );

      expect(result.status).toBe("unhealthy");
      expect(typeof result.latencyMs).toBe("number");
      expect(result.error).toBeDefined();
      // The error message comes from our HealthCheckError fallback handling
      expect(result.error).toContain("Docker daemon");
    });

    it("returns unhealthy status when Docker ping returns false", async () => {
      // Create layer with Docker mock that returns false (not an error)
      const TestDbLayer = Layer.succeed(Db, db);
      const FailingDockerLayer = Layer.succeed(
        DockerService,
        createMockDockerService(false)
      );
      const failingLayer = HealthServiceLive.pipe(
        Layer.provide(Layer.merge(TestDbLayer, FailingDockerLayer))
      );

      const program = Effect.gen(function* () {
        const health = yield* HealthService;
        const result = yield* health.dockerHealthCheck();
        return result;
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(failingLayer))
      );

      expect(result.status).toBe("unhealthy");
      expect(result.error).toBeDefined();
      expect(result.error).toContain("ping returned false");
    });

    it("never throws - always returns a ComponentHealth result", async () => {
      // Even with a completely broken Docker, should return a result, not throw
      const TestDbLayer = Layer.succeed(Db, db);
      const FailingDockerLayer = Layer.succeed(
        DockerService,
        createMockDockerService(false, new Error("Connection refused"))
      );
      const failingLayer = HealthServiceLive.pipe(
        Layer.provide(Layer.merge(TestDbLayer, FailingDockerLayer))
      );

      const program = Effect.gen(function* () {
        const health = yield* HealthService;
        // This should never throw, even with a broken Docker connection
        const result = yield* health.dockerHealthCheck();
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
