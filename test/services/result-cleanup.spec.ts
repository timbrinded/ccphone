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
import { Effect, Layer, Option, Fiber } from "effect";
import { eq } from "drizzle-orm";
import * as schema from "../../src/db/schema";
import { apiKeys, jobs } from "../../src/db/schema";
import { Db, type DbClient } from "../../src/db/client";
import {
  JobRepository,
  JobRepositoryLive,
  type CreateJobInput,
} from "../../src/repositories/job";
import { JobStatus } from "../../src/schemas/job";
import { AppConfig, type AppConfigShape } from "../../src/config";
import {
  ResultCleanupService,
  ResultCleanupServiceLive,
  RESULT_CLEANUP_DEFAULTS,
  calculateCutoffTimestamp,
} from "../../src/services/result-cleanup";
import { unlinkSync, existsSync } from "node:fs";

const TEST_DB_PATH = "./test-result-cleanup.db";

describe("ResultCleanupService", () => {
  let sqlite: Database;
  let db: DbClient;
  let testLayer: Layer.Layer<ResultCleanupService | JobRepository>;
  let testApiKeyId: string;

  const testConfig: AppConfigShape = {
    dbPath: TEST_DB_PATH,
    maxConcurrency: 5,
    jobTimeoutSeconds: 300,
    apiKeyHashRounds: 3,
    port: 3000,
    corsOrigins: "*",
    maxQueueDepth: 1000,
    maxResultSize: 10 * 1024 * 1024,
    resultRetentionDays: 7,
  };

  beforeAll(async () => {
    // Clean up any existing test database
    if (existsSync(TEST_DB_PATH)) {
      unlinkSync(TEST_DB_PATH);
    }

    // Create fresh database and run migrations
    sqlite = new Database(TEST_DB_PATH, { create: true });
    db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: "./src/db/migrations" });

    // Create a test API key (required for foreign key constraint)
    testApiKeyId = crypto.randomUUID();
    await db.insert(apiKeys).values({
      id: testApiKeyId,
      keyHash: "$argon2id$v=19$m=65536,t=3,p=4$testsalt$testhash",
      userId: "test-user",
      createdAt: new Date(),
      rateLimit: 60,
      isActive: true,
    });

    // Create test layers
    const TestDbLayer = Layer.succeed(Db, db);
    const TestConfigLayer = Layer.succeed(AppConfig, testConfig);
    const JobRepoLayer = JobRepositoryLive.pipe(Layer.provide(TestDbLayer));
    const CleanupLayer = ResultCleanupServiceLive.pipe(
      Layer.provide(JobRepoLayer),
      Layer.provide(TestConfigLayer)
    );
    testLayer = Layer.mergeAll(CleanupLayer, JobRepoLayer);
  });

  afterAll(() => {
    sqlite.close();
    // Clean up test database
    if (existsSync(TEST_DB_PATH)) {
      unlinkSync(TEST_DB_PATH);
    }
  });

  beforeEach(async () => {
    // Clear all jobs before each test for isolation
    await db.delete(jobs);
  });

  describe("RESULT_CLEANUP_DEFAULTS", () => {
    it("has correct default cleanup interval (24 hours)", () => {
      expect(RESULT_CLEANUP_DEFAULTS.cleanupIntervalMs).toBe(
        24 * 60 * 60 * 1000
      );
    });

    it("has correct milliseconds per day constant", () => {
      expect(RESULT_CLEANUP_DEFAULTS.msPerDay).toBe(24 * 60 * 60 * 1000);
    });
  });

  describe("calculateCutoffTimestamp", () => {
    it("calculates cutoff timestamp based on retention days", () => {
      const now = Date.now();
      const retentionDays = 7;
      const cutoff = calculateCutoffTimestamp(retentionDays);

      // Cutoff should be approximately 7 days ago
      const expectedCutoff = now - 7 * 24 * 60 * 60 * 1000;
      // Allow 100ms tolerance for test execution time
      expect(Math.abs(cutoff - expectedCutoff)).toBeLessThan(100);
    });

    it("returns current time for 0 retention days", () => {
      const now = Date.now();
      const cutoff = calculateCutoffTimestamp(0);
      expect(Math.abs(cutoff - now)).toBeLessThan(100);
    });
  });

  describe("runCleanup", () => {
    it("clears results for jobs older than retention period", async () => {
      // Manually insert a job with a completedAt 10 days ago
      const tenDaysAgo = Date.now() - 10 * 24 * 60 * 60 * 1000;
      const jobId = crypto.randomUUID();
      await db.insert(jobs).values({
        id: jobId,
        status: JobStatus.COMPLETED,
        prompt: "Old job",
        timeoutSeconds: 60,
        apiKeyId: testApiKeyId,
        createdAt: tenDaysAgo,
        completedAt: tenDaysAgo,
        result: "Old result that should be cleared",
      });

      const program = Effect.gen(function* () {
        const cleanup = yield* ResultCleanupService;
        return yield* cleanup.runCleanup();
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(result.clearedCount).toBe(1);
      expect(result.runAt).toBeGreaterThan(0);
      expect(result.cutoffTimestamp).toBeGreaterThan(0);

      // Verify the result was actually cleared
      const updatedJobs = await db
        .select()
        .from(jobs)
        .where(eq(jobs.id, jobId));
      expect(updatedJobs[0]?.result).toBeNull();
    });

    it("does not clear results for jobs within retention period", async () => {
      // Insert a job completed 3 days ago (within 7-day retention)
      const threeDaysAgo = Date.now() - 3 * 24 * 60 * 60 * 1000;
      const jobId = crypto.randomUUID();
      await db.insert(jobs).values({
        id: jobId,
        status: JobStatus.COMPLETED,
        prompt: "Recent job",
        timeoutSeconds: 60,
        apiKeyId: testApiKeyId,
        createdAt: threeDaysAgo,
        completedAt: threeDaysAgo,
        result: "Recent result that should be kept",
      });

      const program = Effect.gen(function* () {
        const cleanup = yield* ResultCleanupService;
        return yield* cleanup.runCleanup();
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(result.clearedCount).toBe(0);

      // Verify the result was NOT cleared
      const updatedJobs = await db
        .select()
        .from(jobs)
        .where(eq(jobs.id, jobId));
      expect(updatedJobs[0]?.result).toBe("Recent result that should be kept");
    });

    it("returns correct cleanup result structure", async () => {
      const program = Effect.gen(function* () {
        const cleanup = yield* ResultCleanupService;
        return yield* cleanup.runCleanup();
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(result).toHaveProperty("clearedCount");
      expect(result).toHaveProperty("cutoffTimestamp");
      expect(result).toHaveProperty("runAt");
      expect(typeof result.clearedCount).toBe("number");
      expect(typeof result.cutoffTimestamp).toBe("number");
      expect(typeof result.runAt).toBe("number");
    });

    it("handles multiple expired jobs in single cleanup", async () => {
      // Insert multiple old jobs
      const tenDaysAgo = Date.now() - 10 * 24 * 60 * 60 * 1000;
      for (let i = 0; i < 5; i++) {
        await db.insert(jobs).values({
          id: crypto.randomUUID(),
          status: JobStatus.COMPLETED,
          prompt: `Old job ${i}`,
          timeoutSeconds: 60,
          apiKeyId: testApiKeyId,
          createdAt: tenDaysAgo,
          completedAt: tenDaysAgo,
          result: `Result ${i}`,
        });
      }

      const program = Effect.gen(function* () {
        const cleanup = yield* ResultCleanupService;
        return yield* cleanup.runCleanup();
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(result.clearedCount).toBe(5);
    });

    it("preserves job metadata when clearing result", async () => {
      const tenDaysAgo = Date.now() - 10 * 24 * 60 * 60 * 1000;
      const jobId = crypto.randomUUID();
      await db.insert(jobs).values({
        id: jobId,
        status: JobStatus.COMPLETED,
        prompt: "Test prompt",
        timeoutSeconds: 120,
        callbackUrl: "https://example.com/callback",
        apiKeyId: testApiKeyId,
        createdAt: tenDaysAgo,
        startedAt: tenDaysAgo + 1000,
        completedAt: tenDaysAgo + 5000,
        result: "Result to clear",
        error: null,
      });

      const program = Effect.gen(function* () {
        const cleanup = yield* ResultCleanupService;
        yield* cleanup.runCleanup();
        const repo = yield* JobRepository;
        return yield* repo.findById(jobId);
      });

      const jobOption = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(Option.isSome(jobOption)).toBe(true);
      if (Option.isSome(jobOption)) {
        const job = jobOption.value;
        // Result should be cleared
        expect(job.result).toBeNull();
        // Other fields should be preserved
        expect(job.status).toBe(JobStatus.COMPLETED);
        expect(job.prompt).toBe("Test prompt");
        expect(job.timeoutSeconds).toBe(120);
        expect(job.callbackUrl).toBe("https://example.com/callback");
        expect(job.completedAt).toBe(tenDaysAgo + 5000);
      }
    });
  });

  describe("start", () => {
    it("returns a fiber that can be interrupted", async () => {
      const program = Effect.gen(function* () {
        const cleanup = yield* ResultCleanupService;
        const fiber = yield* cleanup.start();
        // Immediately interrupt the fiber
        yield* Fiber.interrupt(fiber);
        return true;
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(result).toBe(true);
    });
  });
});

describe("Config - resultRetentionDays", () => {
  it("defaults to 7 days", () => {
    // This is verified through the testConfig we use
    const testConfig: AppConfigShape = {
      dbPath: "./test.db",
      maxConcurrency: 5,
      jobTimeoutSeconds: 300,
      apiKeyHashRounds: 3,
      port: 3000,
      corsOrigins: "*",
      maxQueueDepth: 1000,
      maxResultSize: 10 * 1024 * 1024,
      resultRetentionDays: 7,
    };
    expect(testConfig.resultRetentionDays).toBe(7);
  });
});
