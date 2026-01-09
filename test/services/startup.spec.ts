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
import { Effect, Layer, Option } from "effect";
import * as schema from "../../src/db/schema";
import { apiKeys, jobs } from "../../src/db/schema";
import { Db, type DbClient } from "../../src/db/client";
import {
  JobRepository,
  JobRepositoryLive,
} from "../../src/repositories/job";
import { StartupService, StartupServiceLive } from "../../src/services/startup";
import { JobStatus } from "../../src/schemas/job";
import { unlinkSync, existsSync } from "node:fs";

const TEST_DB_PATH = "./test-startup-service.db";

describe("StartupService", () => {
  let sqlite: Database;
  let db: DbClient;
  let testLayer: Layer.Layer<StartupService | JobRepository>;
  let testApiKeyId: string;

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

    // Create a test layer that provides all dependencies
    const TestDbLayer = Layer.succeed(Db, db);
    const TestJobRepoLayer = JobRepositoryLive.pipe(Layer.provide(TestDbLayer));
    const TestStartupLayer = StartupServiceLive.pipe(Layer.provide(TestJobRepoLayer));

    testLayer = Layer.merge(TestJobRepoLayer, TestStartupLayer);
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

  describe("recoverOrphanedJobs", () => {
    it("marks RUNNING jobs as FAILED with appropriate error message", async () => {
      const program = Effect.gen(function* () {
        const jobRepo = yield* JobRepository;
        const startup = yield* StartupService;

        // Create a job and set it to RUNNING (simulating a job that was running when process terminated)
        const job = yield* jobRepo.create({
          prompt: "Test running job",
          timeoutSeconds: 300,
          apiKeyId: testApiKeyId,
        });

        // Manually update to RUNNING to simulate interrupted job
        yield* jobRepo.updateStatus(job.id, JobStatus.RUNNING);

        // Run startup recovery
        const recoveredCount = yield* startup.recoverOrphanedJobs();

        // Verify the job is now FAILED
        const recovered = yield* jobRepo.findById(job.id);

        return { recoveredCount, recovered };
      });

      const { recoveredCount, recovered } = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(recoveredCount).toBe(1);
      expect(Option.isSome(recovered)).toBe(true);
      if (Option.isSome(recovered)) {
        expect(recovered.value.status).toBe(JobStatus.FAILED);
        expect(recovered.value.error).toBe("Process terminated unexpectedly");
        expect(recovered.value.completedAt).not.toBeNull();
      }
    });

    it("does not modify QUEUED jobs", async () => {
      const program = Effect.gen(function* () {
        const jobRepo = yield* JobRepository;
        const startup = yield* StartupService;

        // Create a QUEUED job
        const job = yield* jobRepo.create({
          prompt: "Test queued job",
          timeoutSeconds: 300,
          apiKeyId: testApiKeyId,
        });

        // Run startup recovery
        const recoveredCount = yield* startup.recoverOrphanedJobs();

        // Verify the job is still QUEUED
        const unchanged = yield* jobRepo.findById(job.id);

        return { recoveredCount, unchanged, originalId: job.id };
      });

      const { recoveredCount, unchanged } = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(recoveredCount).toBe(0);
      expect(Option.isSome(unchanged)).toBe(true);
      if (Option.isSome(unchanged)) {
        expect(unchanged.value.status).toBe(JobStatus.QUEUED);
        expect(unchanged.value.error).toBeNull();
      }
    });

    it("recovers multiple RUNNING jobs", async () => {
      const program = Effect.gen(function* () {
        const jobRepo = yield* JobRepository;
        const startup = yield* StartupService;

        // Create multiple jobs and set them to RUNNING
        const job1 = yield* jobRepo.create({
          prompt: "Running job 1",
          timeoutSeconds: 300,
          apiKeyId: testApiKeyId,
        });
        const job2 = yield* jobRepo.create({
          prompt: "Running job 2",
          timeoutSeconds: 300,
          apiKeyId: testApiKeyId,
        });
        const job3 = yield* jobRepo.create({
          prompt: "Queued job (should stay)",
          timeoutSeconds: 300,
          apiKeyId: testApiKeyId,
        });

        // Set only job1 and job2 to RUNNING
        yield* jobRepo.updateStatus(job1.id, JobStatus.RUNNING);
        yield* jobRepo.updateStatus(job2.id, JobStatus.RUNNING);

        // Run startup recovery
        const recoveredCount = yield* startup.recoverOrphanedJobs();

        // Check all jobs
        const recovered1 = yield* jobRepo.findById(job1.id);
        const recovered2 = yield* jobRepo.findById(job2.id);
        const unchanged = yield* jobRepo.findById(job3.id);

        return { recoveredCount, recovered1, recovered2, unchanged };
      });

      const { recoveredCount, recovered1, recovered2, unchanged } =
        await Effect.runPromise(program.pipe(Effect.provide(testLayer)));

      expect(recoveredCount).toBe(2);

      // Both running jobs should be FAILED
      expect(Option.isSome(recovered1)).toBe(true);
      expect(Option.isSome(recovered2)).toBe(true);
      if (Option.isSome(recovered1)) {
        expect(recovered1.value.status).toBe(JobStatus.FAILED);
        expect(recovered1.value.error).toBe("Process terminated unexpectedly");
      }
      if (Option.isSome(recovered2)) {
        expect(recovered2.value.status).toBe(JobStatus.FAILED);
        expect(recovered2.value.error).toBe("Process terminated unexpectedly");
      }

      // QUEUED job should be unchanged
      expect(Option.isSome(unchanged)).toBe(true);
      if (Option.isSome(unchanged)) {
        expect(unchanged.value.status).toBe(JobStatus.QUEUED);
        expect(unchanged.value.error).toBeNull();
      }
    });

    it("returns 0 when no RUNNING jobs exist", async () => {
      const program = Effect.gen(function* () {
        const startup = yield* StartupService;

        // No jobs created, should return 0
        const recoveredCount = yield* startup.recoverOrphanedJobs();

        return recoveredCount;
      });

      const count = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(count).toBe(0);
    });

    it("does not modify COMPLETED or FAILED jobs", async () => {
      const program = Effect.gen(function* () {
        const jobRepo = yield* JobRepository;
        const startup = yield* StartupService;

        // Create jobs with terminal states
        const completedJob = yield* jobRepo.create({
          prompt: "Completed job",
          timeoutSeconds: 300,
          apiKeyId: testApiKeyId,
        });
        const failedJob = yield* jobRepo.create({
          prompt: "Failed job",
          timeoutSeconds: 300,
          apiKeyId: testApiKeyId,
        });

        // Set terminal states
        yield* jobRepo.setResult(completedJob.id, "Success!");
        yield* jobRepo.setError(failedJob.id, "Original error");

        // Run startup recovery
        const recoveredCount = yield* startup.recoverOrphanedJobs();

        // Check jobs are unchanged
        const completedResult = yield* jobRepo.findById(completedJob.id);
        const failedResult = yield* jobRepo.findById(failedJob.id);

        return { recoveredCount, completedResult, failedResult };
      });

      const { recoveredCount, completedResult, failedResult } =
        await Effect.runPromise(program.pipe(Effect.provide(testLayer)));

      expect(recoveredCount).toBe(0);

      expect(Option.isSome(completedResult)).toBe(true);
      if (Option.isSome(completedResult)) {
        expect(completedResult.value.status).toBe(JobStatus.COMPLETED);
        expect(completedResult.value.result).toBe("Success!");
      }

      expect(Option.isSome(failedResult)).toBe(true);
      if (Option.isSome(failedResult)) {
        expect(failedResult.value.status).toBe(JobStatus.FAILED);
        expect(failedResult.value.error).toBe("Original error"); // Not overwritten
      }
    });
  });
});
