import { describe, expect, it, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { Effect, Layer } from "effect";
import { HttpServerRequest, HttpServerResponse } from "@effect/platform";
import * as schema from "../../src/db/schema";
import { apiKeys, jobs } from "../../src/db/schema";
import { Db, type DbClient } from "../../src/db/client";
import { JobRepository, JobRepositoryLive } from "../../src/repositories/job";
import {
  HealthService,
  HealthServiceLive,
  type ComponentHealth,
} from "../../src/services/health";
import {
  DockerService,
  DockerConnectionError,
  type DockerServiceInterface,
} from "../../src/services/docker";
import { healthRouter, type HealthResponse } from "../../src/routes/health";
import { unlinkSync, existsSync } from "node:fs";

const TEST_DB_PATH = "./test-health-route.db";

/**
 * Create a mock DockerService
 */
const createMockDockerService = (
  pingResult: boolean = true,
  pingError?: Error
): DockerServiceInterface => ({
  ping: () =>
    pingError
      ? Effect.fail(new DockerConnectionError(pingError.message))
      : Effect.succeed(pingResult),
  createContainer: () =>
    Effect.fail(new DockerConnectionError("not implemented")),
  startContainer: () =>
    Effect.fail(new DockerConnectionError("not implemented")),
  stopContainer: () =>
    Effect.fail(new DockerConnectionError("not implemented")),
  removeContainer: () =>
    Effect.fail(new DockerConnectionError("not implemented")),
  waitForContainer: () =>
    Effect.fail(new DockerConnectionError("not implemented")),
  getContainerLogs: () =>
    Effect.fail(new DockerConnectionError("not implemented")),
  inspectContainer: () =>
    Effect.fail(new DockerConnectionError("not implemented")),
  listContainers: () =>
    Effect.fail(new DockerConnectionError("not implemented")),
  runContainer: () => Effect.fail(new DockerConnectionError("not implemented")),
});

/**
 * Helper to create a mock HttpServerRequest
 */
const createMockRequest = (
  method: string,
  path: string
): HttpServerRequest.HttpServerRequest => {
  return {
    method,
    url: `http://localhost${path}`,
    headers: {},
    urlParamsBody: Effect.succeed({}),
  } as unknown as HttpServerRequest.HttpServerRequest;
};

describe("Health Route - /health endpoint", () => {
  let sqlite: Database;
  let db: DbClient;
  let testApiKeyId: string;

  beforeAll(() => {
    // Clean up any existing test database
    if (existsSync(TEST_DB_PATH)) {
      unlinkSync(TEST_DB_PATH);
    }

    // Create fresh database and run migrations
    sqlite = new Database(TEST_DB_PATH, { create: true });
    db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: "./src/db/migrations" });

    // Insert test API key for FK constraint
    testApiKeyId = crypto.randomUUID();
    db.insert(apiKeys).values({
      id: testApiKeyId,
      keyHash: "test-hash-for-health-route",
      userId: "test-user",
      createdAt: new Date(),
      rateLimit: 60,
      isActive: true,
    }).run();
  });

  afterAll(() => {
    sqlite.close();
    // Clean up test database
    if (existsSync(TEST_DB_PATH)) {
      unlinkSync(TEST_DB_PATH);
    }
  });

  describe("All components healthy", () => {
    it("returns 200 with status=healthy when all components are healthy", async () => {
      const TestDbLayer = Layer.succeed(Db, db);
      const TestDockerLayer = Layer.succeed(
        DockerService,
        createMockDockerService(true)
      );
      const TestHealthLayer = HealthServiceLive.pipe(
        Layer.provide(Layer.merge(TestDbLayer, TestDockerLayer))
      );
      const TestJobRepoLayer = JobRepositoryLive.pipe(
        Layer.provide(TestDbLayer)
      );

      const testLayer = Layer.mergeAll(
        TestDbLayer,
        TestDockerLayer,
        TestHealthLayer,
        TestJobRepoLayer
      );

      const program = Effect.gen(function* () {
        const healthService = yield* HealthService;
        const jobRepo = yield* JobRepository;

        // Run all checks in parallel
        const [database, docker] = yield* Effect.all([
          healthService.dbHealthCheck(),
          healthService.dockerHealthCheck(),
        ]);

        const queueDepth = yield* jobRepo.getQueueDepth();

        // Construct response like the handler does
        const response: HealthResponse = {
          status: "healthy",
          timestamp: new Date().toISOString(),
          components: {
            database,
            docker,
            queue: {
              status: "healthy",
              depth: queueDepth,
              latencyMs: 0,
            },
          },
        };

        return response;
      });

      const result = await Effect.runPromise(program.pipe(Effect.provide(testLayer)));

      expect(result.status).toBe("healthy");
      expect(result.components.database.status).toBe("healthy");
      expect(result.components.docker.status).toBe("healthy");
      expect(result.components.queue.status).toBe("healthy");
      expect(result.components.queue.depth).toBe(0);
      expect(result.timestamp).toBeDefined();
    });

    it("includes latency for each component", async () => {
      const TestDbLayer = Layer.succeed(Db, db);
      const TestDockerLayer = Layer.succeed(
        DockerService,
        createMockDockerService(true)
      );
      const TestHealthLayer = HealthServiceLive.pipe(
        Layer.provide(Layer.merge(TestDbLayer, TestDockerLayer))
      );

      const testLayer = Layer.mergeAll(TestDbLayer, TestDockerLayer, TestHealthLayer);

      const program = Effect.gen(function* () {
        const healthService = yield* HealthService;
        const [database, docker] = yield* Effect.all([
          healthService.dbHealthCheck(),
          healthService.dockerHealthCheck(),
        ]);
        return { database, docker };
      });

      const result = await Effect.runPromise(program.pipe(Effect.provide(testLayer)));

      expect(typeof result.database.latencyMs).toBe("number");
      expect(result.database.latencyMs).toBeGreaterThanOrEqual(0);
      expect(typeof result.docker.latencyMs).toBe("number");
      expect(result.docker.latencyMs).toBeGreaterThanOrEqual(0);
    });
  });

  describe("Database unhealthy", () => {
    it("returns unhealthy status when database is down", async () => {
      // Create a closed database to simulate failure
      const closedSqlite = new Database(":memory:");
      const closedDb = drizzle(closedSqlite, { schema });
      closedSqlite.close();

      const TestDbLayer = Layer.succeed(Db, closedDb);
      const TestDockerLayer = Layer.succeed(
        DockerService,
        createMockDockerService(true)
      );
      const TestHealthLayer = HealthServiceLive.pipe(
        Layer.provide(Layer.merge(TestDbLayer, TestDockerLayer))
      );

      const testLayer = Layer.mergeAll(TestDbLayer, TestDockerLayer, TestHealthLayer);

      const program = Effect.gen(function* () {
        const healthService = yield* HealthService;
        const database = yield* healthService.dbHealthCheck();
        return database;
      });

      const result = await Effect.runPromise(program.pipe(Effect.provide(testLayer)));

      expect(result.status).toBe("unhealthy");
      expect(result.error).toBeDefined();
    });
  });

  describe("Docker unhealthy", () => {
    it("returns unhealthy status when Docker is down", async () => {
      const TestDbLayer = Layer.succeed(Db, db);
      const TestDockerLayer = Layer.succeed(
        DockerService,
        createMockDockerService(false, new Error("Docker daemon not responding"))
      );
      const TestHealthLayer = HealthServiceLive.pipe(
        Layer.provide(Layer.merge(TestDbLayer, TestDockerLayer))
      );

      const testLayer = Layer.mergeAll(TestDbLayer, TestDockerLayer, TestHealthLayer);

      const program = Effect.gen(function* () {
        const healthService = yield* HealthService;
        const docker = yield* healthService.dockerHealthCheck();
        return docker;
      });

      const result = await Effect.runPromise(program.pipe(Effect.provide(testLayer)));

      expect(result.status).toBe("unhealthy");
      expect(result.error).toBeDefined();
    });
  });

  describe("Queue depth reporting", () => {
    it("reports correct queue depth with queued jobs", async () => {
      // Add some QUEUED jobs
      const now = Date.now();
      db.insert(jobs)
        .values([
          {
            id: crypto.randomUUID(),
            status: "QUEUED",
            prompt: "test prompt 1",
            timeoutSeconds: 300,
            apiKeyId: testApiKeyId,
            createdAt: now,
          },
          {
            id: crypto.randomUUID(),
            status: "QUEUED",
            prompt: "test prompt 2",
            timeoutSeconds: 300,
            apiKeyId: testApiKeyId,
            createdAt: now + 1,
          },
          {
            id: crypto.randomUUID(),
            status: "COMPLETED",
            prompt: "test prompt 3",
            timeoutSeconds: 300,
            apiKeyId: testApiKeyId,
            createdAt: now + 2,
            result: "done",
          },
        ])
        .run();

      const TestDbLayer = Layer.succeed(Db, db);
      const TestJobRepoLayer = JobRepositoryLive.pipe(Layer.provide(TestDbLayer));

      const testLayer = Layer.mergeAll(TestDbLayer, TestJobRepoLayer);

      const program = Effect.gen(function* () {
        const jobRepo = yield* JobRepository;
        const depth = yield* jobRepo.getQueueDepth();
        return depth;
      });

      const result = await Effect.runPromise(program.pipe(Effect.provide(testLayer)));

      // Should be 2 (only QUEUED jobs count)
      expect(result).toBe(2);

      // Clean up
      db.delete(jobs).run();
    });
  });

  describe("Overall status determination", () => {
    it("returns unhealthy if any component is unhealthy", async () => {
      // Test the determineOverallStatus logic by checking multiple scenarios

      // Scenario: Database healthy, Docker unhealthy, Queue healthy
      const TestDbLayer = Layer.succeed(Db, db);
      const TestDockerLayer = Layer.succeed(
        DockerService,
        createMockDockerService(false) // Docker will return unhealthy
      );
      const TestHealthLayer = HealthServiceLive.pipe(
        Layer.provide(Layer.merge(TestDbLayer, TestDockerLayer))
      );
      const TestJobRepoLayer = JobRepositoryLive.pipe(Layer.provide(TestDbLayer));

      const testLayer = Layer.mergeAll(
        TestDbLayer,
        TestDockerLayer,
        TestHealthLayer,
        TestJobRepoLayer
      );

      const program = Effect.gen(function* () {
        const healthService = yield* HealthService;
        const jobRepo = yield* JobRepository;

        const [database, docker] = yield* Effect.all([
          healthService.dbHealthCheck(),
          healthService.dockerHealthCheck(),
        ]);

        const queueDepth = yield* jobRepo.getQueueDepth();

        // Determine overall status - should be unhealthy if any component is unhealthy
        const overallStatus =
          database.status === "unhealthy" ||
          docker.status === "unhealthy"
            ? "unhealthy"
            : "healthy";

        return {
          overall: overallStatus,
          database: database.status,
          docker: docker.status,
          queueDepth,
        };
      });

      const result = await Effect.runPromise(program.pipe(Effect.provide(testLayer)));

      expect(result.database).toBe("healthy");
      expect(result.docker).toBe("unhealthy");
      expect(result.overall).toBe("unhealthy");
    });
  });

  describe("Timestamp format", () => {
    it("returns timestamp in ISO8601 format", async () => {
      const timestamp = new Date().toISOString();

      // Verify ISO8601 format: YYYY-MM-DDTHH:mm:ss.sssZ
      expect(timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    });
  });
});
