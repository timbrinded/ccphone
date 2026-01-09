import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { Effect, Layer, Exit, Fiber, Option } from "effect";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { eq } from "drizzle-orm";
import * as fs from "node:fs";

import { AppLayer, runStartupTasks, mainProgram } from "../src/main";
import { AppConfig, AppConfigLive } from "../src/config";
import { Db, DbLive, runMigrations } from "../src/db";
import { jobs } from "../src/db/schema";
import { JobRepository, JobRepositoryLive } from "../src/repositories/job";
import { StartupService, StartupServiceLive } from "../src/services/startup";
import {
  DockerService,
  type DockerServiceInterface,
} from "../src/services/docker";
import { JobStatus } from "../src/schemas/job";

/**
 * Create a mock DockerService that returns no orphaned containers.
 */
function createMockDockerService(): DockerServiceInterface {
  return {
    createContainer: () =>
      Effect.succeed({ id: "test-id", image: "test:latest", state: "created" as const }),
    startContainer: () => Effect.succeed(undefined),
    stopContainer: () => Effect.succeed(undefined),
    removeContainer: () => Effect.succeed(undefined),
    waitForContainer: () => Effect.succeed(0),
    getContainerLogs: () => Effect.succeed({ stdout: "", stderr: "" }),
    inspectContainer: () =>
      Effect.succeed({ id: "test-id", image: "test:latest", state: "exited" as const, exitCode: 0 }),
    listContainers: () => Effect.succeed([]), // No orphaned containers
    ping: () => Effect.succeed(true),
    runContainer: () =>
      Effect.succeed({ containerId: "test-id", exitCode: 0, stdout: "", stderr: "" }),
  };
}

describe("main.ts", () => {
  const TEST_DB_PATH = "./test-main.db";

  // Cleanup test database before/after tests
  beforeAll(() => {
    if (fs.existsSync(TEST_DB_PATH)) {
      fs.unlinkSync(TEST_DB_PATH);
    }
  });

  afterAll(() => {
    if (fs.existsSync(TEST_DB_PATH)) {
      fs.unlinkSync(TEST_DB_PATH);
    }
  });

  describe("Layer composition", () => {
    test("AppLayer provides all required services", async () => {
      // Create a test config layer
      const testConfigLayer = Layer.succeed(AppConfig, {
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

      // Create test layer with our test config
      const testDbLayer = DbLive.pipe(Layer.provide(testConfigLayer));
      const testDockerLayer = Layer.succeed(DockerService, createMockDockerService());
      const testJobRepoLayer = JobRepositoryLive.pipe(
        Layer.provide(testDbLayer)
      );
      const testStartupLayer = StartupServiceLive.pipe(
        Layer.provide(testJobRepoLayer),
        Layer.provide(testDockerLayer)
      );

      const testLayer = Layer.mergeAll(
        testConfigLayer,
        testDbLayer,
        testJobRepoLayer,
        testStartupLayer
      );

      // Run migrations first
      runMigrations(TEST_DB_PATH);

      // Test that we can access services through the layer
      const program = Effect.gen(function* () {
        const config = yield* AppConfig;
        const db = yield* Db;
        const jobRepo = yield* JobRepository;
        const startup = yield* StartupService;

        // Verify config is accessible
        expect(config.dbPath).toBe(TEST_DB_PATH);
        expect(config.port).toBe(3000);

        // Verify database is accessible
        expect(db).toBeDefined();

        // Verify job repository is accessible
        expect(jobRepo).toBeDefined();

        // Verify startup service is accessible
        expect(startup).toBeDefined();
        expect(typeof startup.recoverOrphanedJobs).toBe("function");
        expect(typeof startup.cleanupOrphanedContainers).toBe("function");

        return "success";
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );
      expect(result).toBe("success");
    });
  });

  describe("Startup tasks", () => {
    const TEST_STARTUP_DB = "./test-startup-tasks.db";

    beforeAll(() => {
      if (fs.existsSync(TEST_STARTUP_DB)) {
        fs.unlinkSync(TEST_STARTUP_DB);
      }
    });

    afterAll(() => {
      if (fs.existsSync(TEST_STARTUP_DB)) {
        fs.unlinkSync(TEST_STARTUP_DB);
      }
    });

    test("runStartupTasks runs migrations and recovers orphaned jobs", async () => {
      // Create test layers
      const testConfigLayer = Layer.succeed(AppConfig, {
        dbPath: TEST_STARTUP_DB,
        maxConcurrency: 5,
        jobTimeoutSeconds: 300,
        apiKeyHashRounds: 3,
        port: 3001,
        corsOrigins: "*",
        maxQueueDepth: 1000,
        maxResultSize: 10 * 1024 * 1024,
      resultRetentionDays: 7,
      });

      const testDbLayer = DbLive.pipe(Layer.provide(testConfigLayer));
      const testDockerLayer = Layer.succeed(DockerService, createMockDockerService());
      const testJobRepoLayer = JobRepositoryLive.pipe(
        Layer.provide(testDbLayer)
      );
      const testStartupLayer = StartupServiceLive.pipe(
        Layer.provide(testJobRepoLayer),
        Layer.provide(testDockerLayer)
      );

      const testLayer = Layer.mergeAll(
        testConfigLayer,
        testDbLayer,
        testJobRepoLayer,
        testStartupLayer
      );

      // Run startup tasks
      const result = await Effect.runPromise(
        runStartupTasks.pipe(Effect.provide(testLayer))
      );

      // Verify database was created (migrations ran)
      expect(fs.existsSync(TEST_STARTUP_DB)).toBe(true);

      // Verify we can query the database
      const sqlite = new Database(TEST_STARTUP_DB);
      const db = drizzle(sqlite);

      // Check that jobs table exists
      const tables = sqlite
        .query("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
        .all("jobs");
      expect(tables.length).toBe(1);

      sqlite.close();
    });

    test("orphaned RUNNING jobs are recovered on startup", async () => {
      const TEST_ORPHAN_DB = "./test-orphan-recovery.db";

      // Clean up first
      if (fs.existsSync(TEST_ORPHAN_DB)) {
        fs.unlinkSync(TEST_ORPHAN_DB);
      }

      // Run migrations to create tables
      runMigrations(TEST_ORPHAN_DB);

      // Insert an orphaned RUNNING job directly into the database
      const sqlite = new Database(TEST_ORPHAN_DB);
      const db = drizzle(sqlite);

      // Insert a test api_key first (foreign key constraint)
      sqlite.run(`
        INSERT INTO api_keys (id, key_hash, user_id, created_at, is_active, rate_limit)
        VALUES ('test-key-id', 'fake-hash', 'test-user', ${Date.now()}, 1, 60)
      `);

      // Insert an orphaned RUNNING job
      const orphanedJobId = "orphaned-job-123";
      sqlite.run(`
        INSERT INTO jobs (id, status, prompt, timeout_seconds, api_key_id, created_at)
        VALUES ('${orphanedJobId}', 'RUNNING', 'test prompt', 300, 'test-key-id', ${Date.now()})
      `);

      sqlite.close();

      // Create test layers
      const testConfigLayer = Layer.succeed(AppConfig, {
        dbPath: TEST_ORPHAN_DB,
        maxConcurrency: 5,
        jobTimeoutSeconds: 300,
        apiKeyHashRounds: 3,
        port: 3002,
        corsOrigins: "*",
        maxQueueDepth: 1000,
        maxResultSize: 10 * 1024 * 1024,
      resultRetentionDays: 7,
      });

      const testDbLayer = DbLive.pipe(Layer.provide(testConfigLayer));
      const testDockerLayer = Layer.succeed(DockerService, createMockDockerService());
      const testJobRepoLayer = JobRepositoryLive.pipe(
        Layer.provide(testDbLayer)
      );
      const testStartupLayer = StartupServiceLive.pipe(
        Layer.provide(testJobRepoLayer),
        Layer.provide(testDockerLayer)
      );

      const testLayer = Layer.mergeAll(
        testConfigLayer,
        testDbLayer,
        testJobRepoLayer,
        testStartupLayer
      );

      // Run startup tasks (should recover orphaned jobs)
      await Effect.runPromise(runStartupTasks.pipe(Effect.provide(testLayer)));

      // Verify the job was marked as FAILED
      const checkSqlite = new Database(TEST_ORPHAN_DB);
      const result = checkSqlite
        .query("SELECT status, error FROM jobs WHERE id = ?")
        .get(orphanedJobId) as { status: string; error: string } | null;

      expect(result).not.toBeNull();
      expect(result!.status).toBe("FAILED");
      expect(result!.error).toBe("Process terminated unexpectedly");

      checkSqlite.close();

      // Cleanup
      fs.unlinkSync(TEST_ORPHAN_DB);
    });
  });

  describe("npm start integration", () => {
    test("start script is defined in package.json", async () => {
      const packageJson = JSON.parse(
        fs.readFileSync("./package.json", "utf-8")
      );
      expect(packageJson.scripts.start).toBe("bun src/main.ts");
    });
  });
});
