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
import { Effect, Layer, Option, Duration, Fiber, Ref } from "effect";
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
  ConcurrencySemaphore,
  ConcurrencySemaphoreLive,
} from "../../src/services/semaphore";
import {
  DockerService,
  type DockerServiceInterface,
  type ContainerInfo,
} from "../../src/services/docker";
import {
  RunningJobRegistry,
  RunningJobRegistryLive,
} from "../../src/services/running-job-registry";
import {
  WebhookService,
  WebhookServiceLive,
  type WebhookDeliveryResult,
} from "../../src/services/webhook";
import {
  JobProcessor,
  JobProcessorLive,
  JOB_PROCESSOR_DEFAULTS,
} from "../../src/services/job-processor";
import { unlinkSync, existsSync } from "node:fs";

const TEST_DB_PATH = "./test-job-processor.db";

describe("JobProcessor", () => {
  let sqlite: Database;
  let db: DbClient;
  let testApiKeyId: string;

  // Test configuration
  const testConfig: AppConfigShape = {
    dbPath: TEST_DB_PATH,
    maxConcurrency: 2,
    jobTimeoutSeconds: 300,
    apiKeyHashRounds: 3,
    port: 3000,
    corsOrigins: "*",
    maxQueueDepth: 1000,
    maxResultSize: 10 * 1024 * 1024,
      resultRetentionDays: 7,
  };

  // Tracking for mock docker service
  let mockContainerCounter = 0;
  let createdContainers: Map<string, { cmd: string[]; started: boolean; exitCode: number }>;
  let mockExecutionTime: number;
  let mockExitCode: number;
  let mockStdout: string;
  let mockStderr: string;

  // Tracking for mock webhook service
  let webhookCalls: Array<{ jobId: string; status: string }>;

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
  });

  afterAll(() => {
    sqlite.close();
    if (existsSync(TEST_DB_PATH)) {
      unlinkSync(TEST_DB_PATH);
    }
  });

  beforeEach(async () => {
    // Clear all jobs before each test
    await db.delete(jobs);

    // Reset mock state
    mockContainerCounter = 0;
    createdContainers = new Map();
    mockExecutionTime = 100; // Default: 100ms execution
    mockExitCode = 0; // Default: success
    mockStdout = '{"result": "test output"}';
    mockStderr = "";
    webhookCalls = [];
  });

  // Create mock Docker service for testing
  const createMockDockerService = (): DockerServiceInterface => ({
    createContainer: (config) =>
      Effect.gen(function* () {
        const id = `mock-container-${++mockContainerCounter}`;
        createdContainers.set(id, {
          cmd: config.cmd as string[],
          started: false,
          exitCode: mockExitCode,
        });
        return {
          id,
          image: config.image,
          state: "created" as const,
        };
      }),

    startContainer: (containerId) =>
      Effect.gen(function* () {
        const container = createdContainers.get(containerId);
        if (container) {
          container.started = true;
        }
      }),

    stopContainer: (_containerId, _timeout) => Effect.void,

    removeContainer: (_containerId) => Effect.void,

    waitForContainer: (containerId) =>
      Effect.gen(function* () {
        // Simulate execution time
        yield* Effect.sleep(Duration.millis(mockExecutionTime));
        const container = createdContainers.get(containerId);
        return container?.exitCode ?? 0;
      }),

    getContainerLogs: (_containerId) =>
      Effect.succeed({
        stdout: mockStdout,
        stderr: mockStderr,
      }),

    inspectContainer: (containerId) =>
      Effect.succeed({
        id: containerId,
        image: JOB_PROCESSOR_DEFAULTS.claudeCodeImage,
        state: "exited" as const,
        exitCode: mockExitCode,
      }),

    listContainers: (_labelFilter) => Effect.succeed([]),

    ping: () => Effect.succeed(true),

    runContainer: (config) =>
      Effect.gen(function* () {
        const id = `mock-container-${++mockContainerCounter}`;
        createdContainers.set(id, {
          cmd: config.cmd as string[],
          started: true,
          exitCode: mockExitCode,
        });
        // Simulate execution time
        yield* Effect.sleep(Duration.millis(mockExecutionTime));
        return {
          containerId: id,
          exitCode: mockExitCode,
          stdout: mockStdout,
          stderr: mockStderr,
        };
      }),
  });

  // Create mock webhook service for testing
  const createMockWebhookService = (): WebhookService["Type"] => ({
    notifyJobCompletion: (job) =>
      Effect.gen(function* () {
        webhookCalls.push({ jobId: job.id, status: job.status });
        return {
          delivered: true,
          attempts: 1,
        } as WebhookDeliveryResult;
      }),
  });

  // Helper to create test layer
  const createTestLayer = () => {
    const TestConfigLayer = Layer.succeed(AppConfig, testConfig);
    const TestDbLayer = Layer.succeed(Db, db);
    const TestDockerLayer = Layer.succeed(DockerService, createMockDockerService());
    const TestWebhookLayer = Layer.succeed(WebhookService, createMockWebhookService());

    const RepoLayer = JobRepositoryLive.pipe(Layer.provide(TestDbLayer));
    const SemaphoreLayer = ConcurrencySemaphoreLive.pipe(
      Layer.provide(TestConfigLayer)
    );

    return JobProcessorLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          TestConfigLayer,
          RepoLayer,
          SemaphoreLayer,
          TestDockerLayer,
          RunningJobRegistryLive,
          TestWebhookLayer
        )
      )
    );
  };

  // Helper to create a job
  const createJob = (overrides: Partial<CreateJobInput> = {}) => {
    const input: CreateJobInput = {
      prompt: "Test prompt",
      timeoutSeconds: 30,
      apiKeyId: testApiKeyId,
      ...overrides,
    };
    return db.insert(jobs).values({
      id: crypto.randomUUID(),
      status: JobStatus.QUEUED,
      prompt: input.prompt,
      timeoutSeconds: input.timeoutSeconds,
      callbackUrl: input.callbackUrl ?? null,
      apiKeyId: input.apiKeyId,
      createdAt: Date.now(),
      startedAt: null,
      completedAt: null,
      error: null,
      result: null,
    }).returning();
  };

  describe("executeJob", () => {
    it("executes job and sets result on success", async () => {
      mockExitCode = 0;
      mockStdout = '{"output": "Hello, world!"}';

      const [job] = await createJob({ prompt: "Say hello" });
      // Manually set to RUNNING (as if claimNextQueued was called)
      await db.update(jobs).set({ status: JobStatus.RUNNING, startedAt: Date.now() });
      const updatedJob = await db.select().from(jobs).where(eq(jobs.id, job!.id));

      const testLayer = createTestLayer();

      const program = Effect.gen(function* () {
        const processor = yield* JobProcessor;
        yield* processor.executeJob(updatedJob[0]!);
      });

      await Effect.runPromise(program.pipe(Effect.provide(testLayer)));

      // Verify job was completed
      const finalJob = await db.select().from(jobs).where(eq(jobs.id, job!.id));
      expect(finalJob[0]!.status).toBe(JobStatus.COMPLETED);
      expect(finalJob[0]!.result).toBe('{"output": "Hello, world!"}');
      expect(finalJob[0]!.completedAt).not.toBeNull();
    });

    it("executes job and sets error on failure", async () => {
      mockExitCode = 1;
      mockStdout = "";
      mockStderr = "Error: Something went wrong";

      const [job] = await createJob({ prompt: "Fail please" });
      await db.update(jobs).set({ status: JobStatus.RUNNING, startedAt: Date.now() });
      const updatedJob = await db.select().from(jobs).where(eq(jobs.id, job!.id));

      const testLayer = createTestLayer();

      const program = Effect.gen(function* () {
        const processor = yield* JobProcessor;
        yield* processor.executeJob(updatedJob[0]!);
      });

      await Effect.runPromise(program.pipe(Effect.provide(testLayer)));

      // Verify job was failed
      const finalJob = await db.select().from(jobs).where(eq(jobs.id, job!.id));
      expect(finalJob[0]!.status).toBe(JobStatus.FAILED);
      expect(finalJob[0]!.error).toBe("Error: Something went wrong");
    });

    it("sends webhook notification on completion", async () => {
      mockExitCode = 0;
      mockStdout = '{"result": "done"}';

      const [job] = await createJob({
        prompt: "Test webhook",
        callbackUrl: "https://example.com/webhook",
      });
      await db.update(jobs).set({ status: JobStatus.RUNNING, startedAt: Date.now() });
      const updatedJob = await db.select().from(jobs).where(eq(jobs.id, job!.id));

      const testLayer = createTestLayer();

      const program = Effect.gen(function* () {
        const processor = yield* JobProcessor;
        yield* processor.executeJob(updatedJob[0]!);
      });

      await Effect.runPromise(program.pipe(Effect.provide(testLayer)));

      // Verify webhook was called
      expect(webhookCalls.length).toBe(1);
      expect(webhookCalls[0]!.jobId).toBe(job!.id);
      expect(webhookCalls[0]!.status).toBe(JobStatus.COMPLETED);
    });

    it("handles timeout and sets TIMED_OUT status", async () => {
      // Set execution time longer than job timeout
      mockExecutionTime = 3000; // 3 seconds

      const [job] = await createJob({
        prompt: "Slow job",
        timeoutSeconds: 1, // 1 second timeout
      });
      await db.update(jobs).set({ status: JobStatus.RUNNING, startedAt: Date.now() });
      const updatedJob = await db.select().from(jobs).where(eq(jobs.id, job!.id));

      const testLayer = createTestLayer();

      const program = Effect.gen(function* () {
        const processor = yield* JobProcessor;
        yield* processor.executeJob(updatedJob[0]!);
      });

      await Effect.runPromise(program.pipe(Effect.provide(testLayer)));

      // Verify job was timed out
      const finalJob = await db.select().from(jobs).where(eq(jobs.id, job!.id));
      expect(finalJob[0]!.status).toBe(JobStatus.TIMED_OUT);
      expect(finalJob[0]!.error).toContain("exceeded timeout");
    });
  });

  describe("start/stop", () => {
    it("starts processor and processes queued jobs", async () => {
      mockExitCode = 0;
      mockStdout = '{"result": "processed"}';
      mockExecutionTime = 50;

      // Create a queued job
      const [job] = await createJob({ prompt: "Process me" });

      const testLayer = createTestLayer();

      const program = Effect.gen(function* () {
        const processor = yield* JobProcessor;

        // Start the processor
        const fiber = yield* processor.start();

        // Wait for job to be processed
        yield* Effect.sleep(Duration.millis(500));

        // Stop the processor
        yield* processor.stop(fiber);

        return job!.id;
      });

      const jobId = await Effect.runPromise(program.pipe(Effect.provide(testLayer)));

      // Verify job was processed
      const finalJob = await db.select().from(jobs).where(eq(jobs.id, jobId));
      expect(finalJob[0]!.status).toBe(JobStatus.COMPLETED);
      expect(finalJob[0]!.result).toBe('{"result": "processed"}');
    });

    it("respects concurrency limits", async () => {
      mockExitCode = 0;
      mockExecutionTime = 200; // Slow enough to see concurrency
      mockStdout = '{"result": "done"}';

      // Track concurrent executions
      let maxConcurrent = 0;
      let currentConcurrent = 0;

      // Override mock to track concurrency
      const originalWait = createMockDockerService().waitForContainer;
      const concurrencyTrackingService = {
        ...createMockDockerService(),
        waitForContainer: (containerId: string) =>
          Effect.gen(function* () {
            currentConcurrent++;
            if (currentConcurrent > maxConcurrent) {
              maxConcurrent = currentConcurrent;
            }
            yield* Effect.sleep(Duration.millis(mockExecutionTime));
            currentConcurrent--;
            return mockExitCode;
          }),
      };

      const TestConfigLayer = Layer.succeed(AppConfig, testConfig);
      const TestDbLayer = Layer.succeed(Db, db);
      const TestDockerLayer = Layer.succeed(DockerService, concurrencyTrackingService);
      const TestWebhookLayer = Layer.succeed(WebhookService, createMockWebhookService());

      const RepoLayer = JobRepositoryLive.pipe(Layer.provide(TestDbLayer));
      const SemaphoreLayer = ConcurrencySemaphoreLive.pipe(
        Layer.provide(TestConfigLayer)
      );

      const testLayer = JobProcessorLive.pipe(
        Layer.provide(
          Layer.mergeAll(
            TestConfigLayer,
            RepoLayer,
            SemaphoreLayer,
            TestDockerLayer,
            RunningJobRegistryLive,
            TestWebhookLayer
          )
        )
      );

      // Create 5 jobs
      for (let i = 0; i < 5; i++) {
        await createJob({ prompt: `Job ${i}` });
      }

      const program = Effect.gen(function* () {
        const processor = yield* JobProcessor;
        const fiber = yield* processor.start();

        // Wait for all jobs to complete
        yield* Effect.sleep(Duration.millis(2000));

        yield* processor.stop(fiber);
      });

      await Effect.runPromise(program.pipe(Effect.provide(testLayer)));

      // Max concurrent should not exceed testConfig.maxConcurrency (2)
      expect(maxConcurrent).toBeLessThanOrEqual(testConfig.maxConcurrency);
    });
  });

  describe("configuration", () => {
    it("exports default configuration values", () => {
      expect(JOB_PROCESSOR_DEFAULTS.pollingIntervalMs).toBe(1000);
      expect(JOB_PROCESSOR_DEFAULTS.claudeCodeImage).toBe("ccphone-claude-code:latest");
    });
  });

  describe("running job registry integration", () => {
    it("unregisters job from registry after completion", async () => {
      mockExitCode = 0;
      mockExecutionTime = 50;
      mockStdout = '{"result": "done"}';

      const [job] = await createJob({ prompt: "Untrack me" });
      await db.update(jobs).set({ status: JobStatus.RUNNING, startedAt: Date.now() });
      const updatedJob = await db.select().from(jobs).where(eq(jobs.id, job!.id));

      // Create test layer that provides RunningJobRegistry
      const TestConfigLayer = Layer.succeed(AppConfig, testConfig);
      const TestDbLayer = Layer.succeed(Db, db);
      const TestDockerLayer = Layer.succeed(DockerService, createMockDockerService());
      const TestWebhookLayer = Layer.succeed(WebhookService, createMockWebhookService());

      const RepoLayer = JobRepositoryLive.pipe(Layer.provide(TestDbLayer));
      const SemaphoreLayer = ConcurrencySemaphoreLive.pipe(
        Layer.provide(TestConfigLayer)
      );

      const testLayer = Layer.mergeAll(
        JobProcessorLive.pipe(
          Layer.provide(
            Layer.mergeAll(
              TestConfigLayer,
              RepoLayer,
              SemaphoreLayer,
              TestDockerLayer,
              RunningJobRegistryLive,
              TestWebhookLayer
            )
          )
        ),
        RunningJobRegistryLive
      );

      const program = Effect.gen(function* () {
        const processor = yield* JobProcessor;
        const registry = yield* RunningJobRegistry;

        yield* processor.executeJob(updatedJob[0]!);

        // Check registry after execution
        const containerOpt = yield* registry.getContainerId(job!.id);
        return Option.isNone(containerOpt);
      });

      const wasUnregistered = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(wasUnregistered).toBe(true);
    });
  });
});
