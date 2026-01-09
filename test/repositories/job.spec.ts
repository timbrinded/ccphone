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
import { eq } from "drizzle-orm";
import { Effect, Layer, Option } from "effect";
import * as schema from "../../src/db/schema";
import { apiKeys, jobs } from "../../src/db/schema";
import { Db, type DbClient } from "../../src/db/client";
import {
  JobRepository,
  JobRepositoryLive,
  type CreateJobInput,
} from "../../src/repositories/job";
import { JobStatus } from "../../src/schemas/job";
import { unlinkSync, existsSync } from "node:fs";

const TEST_DB_PATH = "./test-job-repo.db";

describe("JobRepository", () => {
  let sqlite: Database;
  let db: DbClient;
  let testLayer: Layer.Layer<JobRepository>;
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

    // Create a test layer that provides Db directly
    const TestDbLayer = Layer.succeed(Db, db);
    testLayer = JobRepositoryLive.pipe(Layer.provide(TestDbLayer));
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

  describe("create", () => {
    it("inserts job with status=QUEUED and returns the record", async () => {
      const input: CreateJobInput = {
        prompt: "Test prompt for job creation",
        timeoutSeconds: 300,
        apiKeyId: testApiKeyId,
      };

      const program = Effect.gen(function* () {
        const repo = yield* JobRepository;
        return yield* repo.create(input);
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(result.id).toBeDefined();
      expect(result.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      );
      expect(result.status).toBe(JobStatus.QUEUED);
      expect(result.prompt).toBe(input.prompt);
      expect(result.timeoutSeconds).toBe(input.timeoutSeconds);
      expect(result.apiKeyId).toBe(testApiKeyId);
      expect(result.createdAt).toBeGreaterThan(0);
      expect(result.startedAt).toBeNull();
      expect(result.completedAt).toBeNull();
      expect(result.error).toBeNull();
      expect(result.result).toBeNull();
    });

    it("stores callback_url when provided", async () => {
      const input: CreateJobInput = {
        prompt: "Test prompt with callback",
        timeoutSeconds: 120,
        callbackUrl: "https://example.com/webhook",
        apiKeyId: testApiKeyId,
      };

      const program = Effect.gen(function* () {
        const repo = yield* JobRepository;
        return yield* repo.create(input);
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(result.callbackUrl).toBe("https://example.com/webhook");
    });

    it("sets callback_url to null when not provided", async () => {
      const input: CreateJobInput = {
        prompt: "Test prompt without callback",
        timeoutSeconds: 60,
        apiKeyId: testApiKeyId,
      };

      const program = Effect.gen(function* () {
        const repo = yield* JobRepository;
        return yield* repo.create(input);
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(result.callbackUrl).toBeNull();
    });
  });

  describe("findById", () => {
    it("returns Option.some for existing job", async () => {
      const input: CreateJobInput = {
        prompt: "Test prompt for findById",
        timeoutSeconds: 300,
        apiKeyId: testApiKeyId,
      };

      const program = Effect.gen(function* () {
        const repo = yield* JobRepository;
        const created = yield* repo.create(input);
        return yield* repo.findById(created.id);
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(Option.isSome(result)).toBe(true);
      if (Option.isSome(result)) {
        expect(result.value.prompt).toBe(input.prompt);
      }
    });

    it("returns Option.none for non-existent job", async () => {
      const program = Effect.gen(function* () {
        const repo = yield* JobRepository;
        return yield* repo.findById("non-existent-uuid");
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(Option.isNone(result)).toBe(true);
    });
  });

  describe("listByApiKey", () => {
    it("returns jobs belonging to the API key", async () => {
      const program = Effect.gen(function* () {
        const repo = yield* JobRepository;

        // Create multiple jobs
        yield* repo.create({
          prompt: "Job 1",
          timeoutSeconds: 60,
          apiKeyId: testApiKeyId,
        });
        yield* repo.create({
          prompt: "Job 2",
          timeoutSeconds: 120,
          apiKeyId: testApiKeyId,
        });

        return yield* repo.listByApiKey(testApiKeyId);
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(result.length).toBe(2);
      expect(result.map((j) => j.prompt)).toContain("Job 1");
      expect(result.map((j) => j.prompt)).toContain("Job 2");
    });

    it("returns empty array for API key with no jobs", async () => {
      const program = Effect.gen(function* () {
        const repo = yield* JobRepository;
        return yield* repo.listByApiKey("other-api-key-id");
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(result.length).toBe(0);
    });
  });

  describe("claimNextQueued", () => {
    it("returns oldest QUEUED job and sets status=RUNNING", async () => {
      const program = Effect.gen(function* () {
        const repo = yield* JobRepository;

        // Create jobs in order (oldest first)
        const job1 = yield* repo.create({
          prompt: "First job",
          timeoutSeconds: 60,
          apiKeyId: testApiKeyId,
        });

        // Small delay to ensure different timestamps
        yield* Effect.sleep("10 millis");

        yield* repo.create({
          prompt: "Second job",
          timeoutSeconds: 60,
          apiKeyId: testApiKeyId,
        });

        const claimed = yield* repo.claimNextQueued();
        return { job1Id: job1.id, claimed };
      });

      const { job1Id, claimed } = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(Option.isSome(claimed)).toBe(true);
      if (Option.isSome(claimed)) {
        expect(claimed.value.id).toBe(job1Id);
        expect(claimed.value.status).toBe(JobStatus.RUNNING);
        expect(claimed.value.startedAt).not.toBeNull();
        expect(claimed.value.prompt).toBe("First job");
      }
    });

    it("returns Option.none when no queued jobs exist", async () => {
      const program = Effect.gen(function* () {
        const repo = yield* JobRepository;
        return yield* repo.claimNextQueued();
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(Option.isNone(result)).toBe(true);
    });

    it("does not claim already running jobs", async () => {
      const program = Effect.gen(function* () {
        const repo = yield* JobRepository;

        // Create and claim a job
        yield* repo.create({
          prompt: "Running job",
          timeoutSeconds: 60,
          apiKeyId: testApiKeyId,
        });

        const first = yield* repo.claimNextQueued();
        const second = yield* repo.claimNextQueued();

        return { first, second };
      });

      const { first, second } = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(Option.isSome(first)).toBe(true);
      expect(Option.isNone(second)).toBe(true);
    });
  });

  describe("updateStatus", () => {
    it("updates job status", async () => {
      const program = Effect.gen(function* () {
        const repo = yield* JobRepository;
        const created = yield* repo.create({
          prompt: "Test job",
          timeoutSeconds: 60,
          apiKeyId: testApiKeyId,
        });

        yield* repo.updateStatus(created.id, JobStatus.CANCELLED);
        return yield* repo.findById(created.id);
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(Option.isSome(result)).toBe(true);
      if (Option.isSome(result)) {
        expect(result.value.status).toBe(JobStatus.CANCELLED);
        expect(result.value.completedAt).not.toBeNull();
      }
    });

    it("sets completedAt for terminal status FAILED", async () => {
      const program = Effect.gen(function* () {
        const repo = yield* JobRepository;
        const created = yield* repo.create({
          prompt: "Test job",
          timeoutSeconds: 60,
          apiKeyId: testApiKeyId,
        });

        yield* repo.updateStatus(created.id, JobStatus.FAILED);
        return yield* repo.findById(created.id);
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(Option.isSome(result)).toBe(true);
      if (Option.isSome(result)) {
        expect(result.value.completedAt).not.toBeNull();
        expect(result.value.completedAt).toBeGreaterThan(0);
      }
    });

    it("sets completedAt for terminal status TIMED_OUT", async () => {
      const program = Effect.gen(function* () {
        const repo = yield* JobRepository;
        const created = yield* repo.create({
          prompt: "Test job",
          timeoutSeconds: 60,
          apiKeyId: testApiKeyId,
        });

        yield* repo.updateStatus(created.id, JobStatus.TIMED_OUT);
        return yield* repo.findById(created.id);
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(Option.isSome(result)).toBe(true);
      if (Option.isSome(result)) {
        expect(result.value.status).toBe(JobStatus.TIMED_OUT);
        expect(result.value.completedAt).not.toBeNull();
      }
    });

    it("does not set completedAt for non-terminal status RUNNING", async () => {
      const program = Effect.gen(function* () {
        const repo = yield* JobRepository;
        const created = yield* repo.create({
          prompt: "Test job",
          timeoutSeconds: 60,
          apiKeyId: testApiKeyId,
        });

        yield* repo.updateStatus(created.id, JobStatus.RUNNING);
        return yield* repo.findById(created.id);
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(Option.isSome(result)).toBe(true);
      if (Option.isSome(result)) {
        expect(result.value.status).toBe(JobStatus.RUNNING);
        expect(result.value.completedAt).toBeNull();
      }
    });
  });

  describe("setResult", () => {
    it("sets result, status=COMPLETED, and completedAt", async () => {
      const program = Effect.gen(function* () {
        const repo = yield* JobRepository;
        const created = yield* repo.create({
          prompt: "Test job",
          timeoutSeconds: 60,
          apiKeyId: testApiKeyId,
        });

        yield* repo.setResult(created.id, "Job completed successfully!");
        return yield* repo.findById(created.id);
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(Option.isSome(result)).toBe(true);
      if (Option.isSome(result)) {
        expect(result.value.result).toBe("Job completed successfully!");
        expect(result.value.status).toBe(JobStatus.COMPLETED);
        expect(result.value.completedAt).not.toBeNull();
      }
    });
  });

  describe("setError", () => {
    it("sets error, status=FAILED, and completedAt", async () => {
      const program = Effect.gen(function* () {
        const repo = yield* JobRepository;
        const created = yield* repo.create({
          prompt: "Test job",
          timeoutSeconds: 60,
          apiKeyId: testApiKeyId,
        });

        yield* repo.setError(created.id, "Job failed with an error");
        return yield* repo.findById(created.id);
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(Option.isSome(result)).toBe(true);
      if (Option.isSome(result)) {
        expect(result.value.error).toBe("Job failed with an error");
        expect(result.value.status).toBe(JobStatus.FAILED);
        expect(result.value.completedAt).not.toBeNull();
      }
    });
  });

  describe("findByStatus", () => {
    it("returns all jobs with the given status", async () => {
      const program = Effect.gen(function* () {
        const repo = yield* JobRepository;

        // Create multiple jobs with different statuses
        const job1 = yield* repo.create({
          prompt: "Queued job 1",
          timeoutSeconds: 60,
          apiKeyId: testApiKeyId,
        });

        const job2 = yield* repo.create({
          prompt: "Queued job 2",
          timeoutSeconds: 60,
          apiKeyId: testApiKeyId,
        });

        yield* repo.create({
          prompt: "Will be running",
          timeoutSeconds: 60,
          apiKeyId: testApiKeyId,
        });

        // Claim one job (makes it RUNNING)
        yield* repo.claimNextQueued();

        return {
          queued: yield* repo.findByStatus(JobStatus.QUEUED),
          running: yield* repo.findByStatus(JobStatus.RUNNING),
        };
      });

      const { queued, running } = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      // Two jobs remain QUEUED (one was claimed)
      expect(queued.length).toBe(2);
      expect(running.length).toBe(1);
    });

    it("returns empty array when no jobs have the status", async () => {
      const program = Effect.gen(function* () {
        const repo = yield* JobRepository;

        // Create a queued job
        yield* repo.create({
          prompt: "Queued job",
          timeoutSeconds: 60,
          apiKeyId: testApiKeyId,
        });

        return yield* repo.findByStatus(JobStatus.RUNNING);
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(result.length).toBe(0);
    });
  });

  describe("getQueueDepth", () => {
    it("returns 0 when no jobs exist", async () => {
      const program = Effect.gen(function* () {
        const repo = yield* JobRepository;
        return yield* repo.getQueueDepth();
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(result).toBe(0);
    });

    it("returns count of QUEUED jobs only", async () => {
      const program = Effect.gen(function* () {
        const repo = yield* JobRepository;

        // Create 3 queued jobs
        yield* repo.create({
          prompt: "Queued job 1",
          timeoutSeconds: 60,
          apiKeyId: testApiKeyId,
        });
        yield* repo.create({
          prompt: "Queued job 2",
          timeoutSeconds: 60,
          apiKeyId: testApiKeyId,
        });
        yield* repo.create({
          prompt: "Queued job 3",
          timeoutSeconds: 60,
          apiKeyId: testApiKeyId,
        });

        // Claim one job (makes it RUNNING)
        yield* repo.claimNextQueued();

        return yield* repo.getQueueDepth();
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      // Only 2 jobs should be QUEUED (one was claimed and is now RUNNING)
      expect(result).toBe(2);
    });

    it("does not count COMPLETED or FAILED jobs", async () => {
      const program = Effect.gen(function* () {
        const repo = yield* JobRepository;

        // Create 3 jobs
        const job1 = yield* repo.create({
          prompt: "Will complete",
          timeoutSeconds: 60,
          apiKeyId: testApiKeyId,
        });
        const job2 = yield* repo.create({
          prompt: "Will fail",
          timeoutSeconds: 60,
          apiKeyId: testApiKeyId,
        });
        yield* repo.create({
          prompt: "Stays queued",
          timeoutSeconds: 60,
          apiKeyId: testApiKeyId,
        });

        // Mark jobs as completed/failed
        yield* repo.setResult(job1.id, "Success!");
        yield* repo.setError(job2.id, "Failed!");

        return yield* repo.getQueueDepth();
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      // Only 1 job should be QUEUED
      expect(result).toBe(1);
    });
  });

  describe("clearExpiredResults", () => {
    it("clears results for jobs older than cutoff timestamp", async () => {
      const program = Effect.gen(function* () {
        const repo = yield* JobRepository;

        // Create a job
        const job = yield* repo.create({
          prompt: "Old job",
          timeoutSeconds: 60,
          apiKeyId: testApiKeyId,
        });

        // Complete the job with a result
        yield* repo.setResult(job.id, "This is the result");

        // Get the job to find its completedAt
        const completedJob = yield* repo.findById(job.id);
        if (Option.isNone(completedJob)) throw new Error("Job not found");

        // Use a cutoff timestamp in the future to ensure the job is "expired"
        const cutoffTimestamp = Date.now() + 1000;

        const clearedCount = yield* repo.clearExpiredResults(cutoffTimestamp);
        const afterCleanup = yield* repo.findById(job.id);

        return { clearedCount, afterCleanup };
      });

      const { clearedCount, afterCleanup } = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(clearedCount).toBe(1);
      expect(Option.isSome(afterCleanup)).toBe(true);
      if (Option.isSome(afterCleanup)) {
        expect(afterCleanup.value.result).toBeNull();
        // Status should remain unchanged
        expect(afterCleanup.value.status).toBe(JobStatus.COMPLETED);
      }
    });

    it("does not clear results for jobs newer than cutoff timestamp", async () => {
      const program = Effect.gen(function* () {
        const repo = yield* JobRepository;

        // Create and complete a job
        const job = yield* repo.create({
          prompt: "Recent job",
          timeoutSeconds: 60,
          apiKeyId: testApiKeyId,
        });
        yield* repo.setResult(job.id, "Recent result");

        // Use a cutoff timestamp in the past (e.g., 10 days ago)
        const cutoffTimestamp = Date.now() - 10 * 24 * 60 * 60 * 1000;

        const clearedCount = yield* repo.clearExpiredResults(cutoffTimestamp);
        const afterCleanup = yield* repo.findById(job.id);

        return { clearedCount, afterCleanup };
      });

      const { clearedCount, afterCleanup } = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(clearedCount).toBe(0);
      expect(Option.isSome(afterCleanup)).toBe(true);
      if (Option.isSome(afterCleanup)) {
        expect(afterCleanup.value.result).toBe("Recent result");
      }
    });

    it("only clears jobs with non-null results", async () => {
      const program = Effect.gen(function* () {
        const repo = yield* JobRepository;

        // Create a job that failed (has error but no result)
        const failedJob = yield* repo.create({
          prompt: "Failed job",
          timeoutSeconds: 60,
          apiKeyId: testApiKeyId,
        });
        yield* repo.setError(failedJob.id, "Error message");

        // Create a job with a result
        const successJob = yield* repo.create({
          prompt: "Success job",
          timeoutSeconds: 60,
          apiKeyId: testApiKeyId,
        });
        yield* repo.setResult(successJob.id, "Success result");

        // Use a cutoff in the future to include both jobs
        const cutoffTimestamp = Date.now() + 1000;
        const clearedCount = yield* repo.clearExpiredResults(cutoffTimestamp);

        return clearedCount;
      });

      const clearedCount = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      // Only the successful job had a result to clear
      expect(clearedCount).toBe(1);
    });

    it("returns 0 when no jobs have results to clear", async () => {
      const program = Effect.gen(function* () {
        const repo = yield* JobRepository;

        // Create a queued job (no result)
        yield* repo.create({
          prompt: "Queued job",
          timeoutSeconds: 60,
          apiKeyId: testApiKeyId,
        });

        const cutoffTimestamp = Date.now() + 1000;
        return yield* repo.clearExpiredResults(cutoffTimestamp);
      });

      const clearedCount = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(clearedCount).toBe(0);
    });
  });
});
