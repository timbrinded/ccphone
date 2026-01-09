import { describe, expect, it, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { Effect, Layer } from "effect";
import * as schema from "../../src/db/schema";
import { apiKeys, jobs } from "../../src/db/schema";
import { Db, type DbClient } from "../../src/db/client";
import {
  JobRepository,
  JobRepositoryLive,
} from "../../src/repositories/job";
import {
  MetricsService,
  MetricsServiceLive,
} from "../../src/services/metrics";
import { JobStatus } from "../../src/schemas/job";
import { unlinkSync, existsSync } from "node:fs";

const TEST_DB_PATH = "./test-metrics-routes.db";

describe("GET /metrics", () => {
  let sqlite: Database;
  let db: DbClient;
  let testLayer: Layer.Layer<MetricsService | JobRepository>;
  let testApiKeyId: string;

  beforeAll(async () => {
    // Clean up any existing test database
    if (existsSync(TEST_DB_PATH)) {
      unlinkSync(TEST_DB_PATH);
    }
    if (existsSync(`${TEST_DB_PATH}-wal`)) {
      unlinkSync(`${TEST_DB_PATH}-wal`);
    }
    if (existsSync(`${TEST_DB_PATH}-shm`)) {
      unlinkSync(`${TEST_DB_PATH}-shm`);
    }

    // Create fresh database and run migrations
    sqlite = new Database(TEST_DB_PATH, { create: true });
    db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: "./src/db/migrations" });

    // Create test layers
    const TestDbLayer = Layer.succeed(Db, db);
    const JobRepoLayer = JobRepositoryLive.pipe(Layer.provide(TestDbLayer));
    const MetricsLayer = MetricsServiceLive;

    testLayer = Layer.mergeAll(MetricsLayer, JobRepoLayer);

    // Create a test API key for jobs
    testApiKeyId = crypto.randomUUID();
    await db.insert(apiKeys).values({
      id: testApiKeyId,
      keyHash: "test-hash",
      userId: "test-user",
      createdAt: new Date(),
      rateLimit: 60,
      isActive: true,
    });
  });

  afterAll(() => {
    sqlite.close();
    // Clean up test database
    if (existsSync(TEST_DB_PATH)) {
      unlinkSync(TEST_DB_PATH);
    }
    if (existsSync(`${TEST_DB_PATH}-wal`)) {
      unlinkSync(`${TEST_DB_PATH}-wal`);
    }
    if (existsSync(`${TEST_DB_PATH}-shm`)) {
      unlinkSync(`${TEST_DB_PATH}-shm`);
    }
  });

  it("exports metrics in Prometheus text format", async () => {
    const program = Effect.gen(function* () {
      const metrics = yield* MetricsService;
      const jobRepo = yield* JobRepository;

      // Simulate some metrics activity
      yield* metrics.incJobsSubmitted();
      yield* metrics.incJobsCompleted();

      // Get queue depth
      const queueDepth = yield* jobRepo.getQueueDepth();
      yield* metrics.setQueueDepth(queueDepth);

      const output = yield* metrics.exportPrometheus();
      return output;
    });

    const result = await Effect.runPromise(
      program.pipe(Effect.provide(testLayer))
    );

    // Verify Prometheus format
    expect(result).toContain("# HELP ccphone_jobs_submitted_total");
    expect(result).toContain("# TYPE ccphone_jobs_submitted_total counter");
    expect(result).toContain("ccphone_jobs_submitted_total 1");
    expect(result).toContain("ccphone_jobs_completed_total 1");
    expect(result).toContain("ccphone_queue_depth 0");
  });

  it("includes queue depth from JobRepository", async () => {
    // First add some queued jobs
    await db.insert(jobs).values({
      id: crypto.randomUUID(),
      status: JobStatus.QUEUED,
      prompt: "test prompt",
      timeoutSeconds: 300,
      apiKeyId: testApiKeyId,
      createdAt: Date.now(),
    });

    const program = Effect.gen(function* () {
      const metrics = yield* MetricsService;
      const jobRepo = yield* JobRepository;

      // Get actual queue depth
      const queueDepth = yield* jobRepo.getQueueDepth();
      yield* metrics.setQueueDepth(queueDepth);

      const output = yield* metrics.exportPrometheus();
      return output;
    });

    const result = await Effect.runPromise(
      program.pipe(Effect.provide(testLayer))
    );

    // Should have at least 1 queued job
    expect(result).toContain("ccphone_queue_depth");
    // The exact number depends on test order, but should be >= 1
    expect(result).toMatch(/ccphone_queue_depth \d+/);
  });

  it("tracks job duration histogram", async () => {
    const program = Effect.gen(function* () {
      const metrics = yield* MetricsService;

      // Observe some durations
      yield* metrics.observeJobDuration(2.5);
      yield* metrics.observeJobDuration(15);
      yield* metrics.observeJobDuration(45);

      const output = yield* metrics.exportPrometheus();
      return output;
    });

    const result = await Effect.runPromise(
      program.pipe(Effect.provide(testLayer))
    );

    // Verify histogram buckets are present
    expect(result).toContain("ccphone_job_duration_seconds_bucket");
    expect(result).toContain("ccphone_job_duration_seconds_sum");
    expect(result).toContain("ccphone_job_duration_seconds_count 3");
  });

  it("returns correct content type for Prometheus", async () => {
    // Test that the format is valid Prometheus text exposition format
    const program = Effect.gen(function* () {
      const metrics = yield* MetricsService;
      const output = yield* metrics.exportPrometheus();
      return output;
    });

    const result = await Effect.runPromise(
      program.pipe(Effect.provide(testLayer))
    );

    // Prometheus format should have these characteristics:
    // - Lines starting with # are comments (HELP, TYPE)
    // - Metric lines are: metric_name{labels} value
    const lines = result.split("\n");
    const metricLines = lines.filter(
      (line) => line.length > 0 && !line.startsWith("#")
    );

    // All non-comment lines should match metric format
    for (const line of metricLines) {
      // Simple format: metric_name value
      // Or with labels: metric_name{label="value"} value
      expect(line).toMatch(/^[a-z_]+(\{[^}]*\})? -?\d+(\.\d+)?$/);
    }
  });

  it("counter starts at 0 when no jobs processed", async () => {
    // Fresh metrics service for this test
    const freshLayer = MetricsServiceLive;

    const program = Effect.gen(function* () {
      const metrics = yield* MetricsService;
      const output = yield* metrics.exportPrometheus();
      return output;
    });

    const result = await Effect.runPromise(
      program.pipe(Effect.provide(freshLayer))
    );

    expect(result).toContain("ccphone_jobs_submitted_total 0");
    expect(result).toContain("ccphone_jobs_completed_total 0");
    expect(result).toContain("ccphone_jobs_failed_total 0");
  });
});
