import { describe, expect, it, beforeAll, afterAll, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { Effect, Layer, Exit, Option } from "effect";
import * as schema from "../../src/db/schema";
import { apiKeys, jobs } from "../../src/db/schema";
import { Db, type DbClient } from "../../src/db/client";
import {
  ApiKeyRepository,
  ApiKeyRepositoryLive,
} from "../../src/repositories/api-key";
import {
  JobRepository,
  JobRepositoryLive,
} from "../../src/repositories/job";
import { CryptoService, CryptoServiceLive } from "../../src/services/crypto";
import {
  RateLimiter,
  RateLimiterLive,
} from "../../src/services/rate-limiter";
import {
  AuthMiddleware,
  AuthMiddlewareLive,
  AuthContext,
  AuthError,
} from "../../src/middleware/auth";
import {
  RateLimitMiddleware,
  RateLimitMiddlewareLive,
  RateLimitError,
} from "../../src/middleware/rate-limit";
import { AppConfig } from "../../src/config";
import { decodeApiKeySync } from "../../src/schemas/api-key";
import { JobStatus } from "../../src/schemas/job";
import {
  decodeJobInputSync,
  JOB_INPUT_LIMITS,
} from "../../src/schemas/job-input";
import {
  JobNotFoundError,
  JobForbiddenError,
  JobNotCompletedError,
  InvalidQueryParamError,
  JobCannotCancelError,
  QueueFullError,
  LIST_JOBS_LIMITS,
} from "../../src/routes/jobs";
import {
  RunningJobRegistry,
  RunningJobRegistryLive,
} from "../../src/services/running-job-registry";
import {
  DockerService,
  DockerServiceLive,
} from "../../src/services/docker";
import { unlinkSync, existsSync } from "node:fs";

const TEST_DB_PATH = "./test-jobs-routes.db";

/**
 * Tests for the POST /api/v1/jobs endpoint logic
 * Tests the handler directly without HTTP server overhead
 */
describe("POST /api/v1/jobs", () => {
  let sqlite: Database;
  let db: DbClient;
  let testLayer: Layer.Layer<
    AuthMiddleware | RateLimitMiddleware | JobRepository
  >;
  let testApiKey: string;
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

    // Build all layers
    const repoLayer = ApiKeyRepositoryLive.pipe(Layer.provide(TestDbLayer));
    const jobRepoLayer = JobRepositoryLive.pipe(Layer.provide(TestDbLayer));
    const cryptoLayer = CryptoServiceLive.pipe(Layer.provide(TestConfigLayer));
    const authLayer = AuthMiddlewareLive.pipe(
      Layer.provide(repoLayer),
      Layer.provide(cryptoLayer)
    );
    const rateLimiterLayer = RateLimiterLive;
    const rateLimitMiddlewareLayer = RateLimitMiddlewareLive.pipe(
      Layer.provide(rateLimiterLayer)
    );

    // Create a test API key
    testApiKey = "testkey12345678901234567890abcdef";
    const hashProgram = Effect.gen(function* () {
      const cryptoSvc = yield* CryptoService;
      const validApiKey = decodeApiKeySync(testApiKey);
      return yield* cryptoSvc.hashApiKey(validApiKey);
    });

    const hash = await Effect.runPromise(
      hashProgram.pipe(Effect.provide(cryptoLayer))
    );

    testApiKeyId = crypto.randomUUID();
    await db.insert(apiKeys).values({
      id: testApiKeyId,
      keyHash: hash,
      userId: "test-user",
      createdAt: new Date(),
      lastUsedAt: null,
      rateLimit: 60,
      isActive: true,
    });

    // Compose test layer
    testLayer = Layer.mergeAll(
      authLayer,
      rateLimitMiddlewareLayer,
      jobRepoLayer
    );
  });

  afterAll(() => {
    sqlite.close();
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

  beforeEach(async () => {
    // Clear jobs table before each test
    await db.delete(jobs);
  });

  /**
   * Simulate the authentication and job creation flow
   */
  const submitJob = (
    authHeader: string | null,
    body: { prompt: string; timeout_seconds?: number; callback_url?: string }
  ) =>
    Effect.gen(function* () {
      const authMiddleware = yield* AuthMiddleware;
      const rateLimitMiddleware = yield* RateLimitMiddleware;
      const jobRepo = yield* JobRepository;

      // Step 1: Authenticate
      const authCtx = yield* authMiddleware.authenticate(authHeader);

      // Step 2: Rate limit check
      yield* rateLimitMiddleware.checkRateLimit(
        authCtx.apiKeyRecord.id,
        authCtx.apiKeyRecord.rateLimit
      );

      // Step 3: Validate input
      const validatedInput = decodeJobInputSync(body);

      // Step 4: Create job
      const job = yield* jobRepo.create({
        prompt: validatedInput.prompt,
        timeoutSeconds: validatedInput.timeout_seconds ?? 300,
        callbackUrl: validatedInput.callback_url ?? null,
        apiKeyId: authCtx.apiKeyRecord.id,
      });

      return { id: job.id, status: job.status };
    });

  it("returns 202 with job ID for valid POST", async () => {
    const result = await Effect.runPromise(
      submitJob(`Bearer ${testApiKey}`, { prompt: "Hello, world!" }).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(result.id).toBeDefined();
    expect(result.status).toBe(JobStatus.QUEUED);
  });

  it("returns 400 Bad Request for invalid prompt (too long)", async () => {
    const veryLongPrompt = "a".repeat(JOB_INPUT_LIMITS.MAX_PROMPT_LENGTH + 1);

    // Schema validation should throw for invalid input
    expect(() =>
      decodeJobInputSync({ prompt: veryLongPrompt })
    ).toThrow();
  });

  it("returns 401 Unauthorized without authentication", async () => {
    const exit = await Effect.runPromiseExit(
      submitJob(null, { prompt: "Hello" }).pipe(Effect.provide(testLayer))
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

  it("returns 400 Bad Request for invalid timeout (below minimum)", async () => {
    // Schema validation should throw for timeout below minimum
    expect(() =>
      decodeJobInputSync({ prompt: "Hello", timeout_seconds: 5 })
    ).toThrow();
  });

  it("returns 400 Bad Request for http:// callback_url (must be https)", async () => {
    // Schema validation should throw for http:// URL
    expect(() =>
      decodeJobInputSync({
        prompt: "Hello",
        callback_url: "http://example.com/callback",
      })
    ).toThrow();
  });

  it("stores job in database with QUEUED status", async () => {
    const result = await Effect.runPromise(
      submitJob(`Bearer ${testApiKey}`, {
        prompt: "Test prompt for storage",
      }).pipe(Effect.provide(testLayer))
    );

    // Verify job is in database
    const storedJobs = await db.select().from(jobs);
    expect(storedJobs).toHaveLength(1);
    expect(storedJobs[0]!.id).toBe(result.id);
    expect(storedJobs[0]!.status).toBe(JobStatus.QUEUED);
    expect(storedJobs[0]!.prompt).toBe("Test prompt for storage");
    expect(storedJobs[0]!.apiKeyId).toBe(testApiKeyId);
  });

  it("stores job with callback_url when provided", async () => {
    const callbackUrl = "https://example.com/webhook";

    const result = await Effect.runPromise(
      submitJob(`Bearer ${testApiKey}`, {
        prompt: "Test with callback",
        callback_url: callbackUrl,
      }).pipe(Effect.provide(testLayer))
    );

    // Verify callback URL is stored
    const storedJobs = await db.select().from(jobs);
    expect(storedJobs).toHaveLength(1);
    expect(storedJobs[0]!.callbackUrl).toBe(callbackUrl);
  });

  it("stores job with custom timeout_seconds when provided", async () => {
    const result = await Effect.runPromise(
      submitJob(`Bearer ${testApiKey}`, {
        prompt: "Test with timeout",
        timeout_seconds: 120,
      }).pipe(Effect.provide(testLayer))
    );

    // Verify timeout is stored
    const storedJobs = await db.select().from(jobs);
    expect(storedJobs).toHaveLength(1);
    expect(storedJobs[0]!.timeoutSeconds).toBe(120);
  });

  it("stores job with default timeout when not provided", async () => {
    const result = await Effect.runPromise(
      submitJob(`Bearer ${testApiKey}`, {
        prompt: "Test default timeout",
      }).pipe(Effect.provide(testLayer))
    );

    // Verify default timeout (300) is stored
    const storedJobs = await db.select().from(jobs);
    expect(storedJobs).toHaveLength(1);
    expect(storedJobs[0]!.timeoutSeconds).toBe(300);
  });

  it("validates empty prompt returns error", async () => {
    // Schema validation should throw for empty prompt
    expect(() =>
      decodeJobInputSync({ prompt: "" })
    ).toThrow();
  });

  it("validates timeout above maximum returns error", async () => {
    // Schema validation should throw for timeout above maximum
    expect(() =>
      decodeJobInputSync({
        prompt: "Hello",
        timeout_seconds: JOB_INPUT_LIMITS.MAX_TIMEOUT_SECONDS + 1,
      })
    ).toThrow();
  });

  it("accepts valid HTTPS callback URL with query params", async () => {
    const callbackUrl = "https://example.com/webhook?token=abc123&ref=test";

    const result = await Effect.runPromise(
      submitJob(`Bearer ${testApiKey}`, {
        prompt: "Test with query params",
        callback_url: callbackUrl,
      }).pipe(Effect.provide(testLayer))
    );

    const storedJobs = await db.select().from(jobs);
    expect(storedJobs[0]!.callbackUrl).toBe(callbackUrl);
  });

  it("accepts valid HTTPS callback URL with port", async () => {
    const callbackUrl = "https://example.com:8443/webhook";

    const result = await Effect.runPromise(
      submitJob(`Bearer ${testApiKey}`, {
        prompt: "Test with port",
        callback_url: callbackUrl,
      }).pipe(Effect.provide(testLayer))
    );

    const storedJobs = await db.select().from(jobs);
    expect(storedJobs[0]!.callbackUrl).toBe(callbackUrl);
  });
});

/**
 * Tests for the GET /api/v1/jobs/:id endpoint logic
 * Tests the handler directly without HTTP server overhead
 */
describe("GET /api/v1/jobs/:id", () => {
  let sqlite: Database;
  let db: DbClient;
  let testLayer: Layer.Layer<
    AuthMiddleware | RateLimitMiddleware | JobRepository
  >;
  let testApiKey: string;
  let testApiKeyId: string;
  let secondApiKey: string;
  let secondApiKeyId: string;

  beforeAll(async () => {
    // Clean up any existing test database
    const testDbPath = "./test-jobs-get-routes.db";
    if (existsSync(testDbPath)) {
      unlinkSync(testDbPath);
    }
    if (existsSync(`${testDbPath}-wal`)) {
      unlinkSync(`${testDbPath}-wal`);
    }
    if (existsSync(`${testDbPath}-shm`)) {
      unlinkSync(`${testDbPath}-shm`);
    }

    // Create fresh database and run migrations
    sqlite = new Database(testDbPath, { create: true });
    db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: "./src/db/migrations" });

    // Create test layers
    const TestDbLayer = Layer.succeed(Db, db);
    const TestConfigLayer = Layer.succeed(AppConfig, {
      dbPath: testDbPath,
      maxConcurrency: 5,
      jobTimeoutSeconds: 300,
      apiKeyHashRounds: 3,
      port: 3000,
      corsOrigins: "*",
      maxQueueDepth: 1000,
      maxResultSize: 10 * 1024 * 1024,
      resultRetentionDays: 7,
    });

    // Build all layers
    const repoLayer = ApiKeyRepositoryLive.pipe(Layer.provide(TestDbLayer));
    const jobRepoLayer = JobRepositoryLive.pipe(Layer.provide(TestDbLayer));
    const cryptoLayer = CryptoServiceLive.pipe(Layer.provide(TestConfigLayer));
    const authLayer = AuthMiddlewareLive.pipe(
      Layer.provide(repoLayer),
      Layer.provide(cryptoLayer)
    );
    const rateLimiterLayer = RateLimiterLive;
    const rateLimitMiddlewareLayer = RateLimitMiddlewareLive.pipe(
      Layer.provide(rateLimiterLayer)
    );

    // Create first test API key
    testApiKey = "testkey12345678901234567890abcdef";
    const hashProgram = Effect.gen(function* () {
      const cryptoSvc = yield* CryptoService;
      const validApiKey = decodeApiKeySync(testApiKey);
      return yield* cryptoSvc.hashApiKey(validApiKey);
    });

    const hash = await Effect.runPromise(
      hashProgram.pipe(Effect.provide(cryptoLayer))
    );

    testApiKeyId = crypto.randomUUID();
    await db.insert(apiKeys).values({
      id: testApiKeyId,
      keyHash: hash,
      userId: "test-user",
      createdAt: new Date(),
      lastUsedAt: null,
      rateLimit: 60,
      isActive: true,
    });

    // Create second test API key for forbidden tests
    secondApiKey = "secondkey234567890123456789abcdef";
    const hash2 = await Effect.runPromise(
      Effect.gen(function* () {
        const cryptoSvc = yield* CryptoService;
        const validApiKey = decodeApiKeySync(secondApiKey);
        return yield* cryptoSvc.hashApiKey(validApiKey);
      }).pipe(Effect.provide(cryptoLayer))
    );

    secondApiKeyId = crypto.randomUUID();
    await db.insert(apiKeys).values({
      id: secondApiKeyId,
      keyHash: hash2,
      userId: "test-user-2",
      createdAt: new Date(),
      lastUsedAt: null,
      rateLimit: 60,
      isActive: true,
    });

    // Compose test layer
    testLayer = Layer.mergeAll(
      authLayer,
      rateLimitMiddlewareLayer,
      jobRepoLayer
    );
  });

  afterAll(() => {
    sqlite.close();
    const testDbPath = "./test-jobs-get-routes.db";
    if (existsSync(testDbPath)) {
      unlinkSync(testDbPath);
    }
    if (existsSync(`${testDbPath}-wal`)) {
      unlinkSync(`${testDbPath}-wal`);
    }
    if (existsSync(`${testDbPath}-shm`)) {
      unlinkSync(`${testDbPath}-shm`);
    }
  });

  beforeEach(async () => {
    // Clear jobs table before each test
    await db.delete(jobs);
  });

  /**
   * Simulate the authentication and get job status flow
   */
  const getJobStatus = (authHeader: string | null, jobId: string) =>
    Effect.gen(function* () {
      const authMiddleware = yield* AuthMiddleware;
      const rateLimitMiddleware = yield* RateLimitMiddleware;
      const jobRepo = yield* JobRepository;

      // Step 1: Authenticate
      const authCtx = yield* authMiddleware.authenticate(authHeader);

      // Step 2: Rate limit check
      yield* rateLimitMiddleware.checkRateLimit(
        authCtx.apiKeyRecord.id,
        authCtx.apiKeyRecord.rateLimit
      );

      // Step 3: Find job
      const maybeJob = yield* jobRepo.findById(jobId);

      // Step 4: Check existence
      if (Option.isNone(maybeJob)) {
        return yield* Effect.fail(new JobNotFoundError(jobId));
      }

      const job = maybeJob.value;

      // Step 5: Check ownership
      if (job.apiKeyId !== authCtx.apiKeyRecord.id) {
        return yield* Effect.fail(new JobForbiddenError(jobId));
      }

      return {
        id: job.id,
        status: job.status,
        created_at: job.createdAt,
        started_at: job.startedAt,
        completed_at: job.completedAt,
        error: job.error,
      };
    });

  /**
   * Helper to create a job for testing
   */
  const createJob = (apiKeyId: string, status: string = JobStatus.QUEUED) => {
    const jobId = crypto.randomUUID();
    const now = Date.now();
    return db
      .insert(jobs)
      .values({
        id: jobId,
        status,
        prompt: "Test prompt",
        timeoutSeconds: 300,
        callbackUrl: null,
        apiKeyId,
        createdAt: now,
        startedAt: status === JobStatus.RUNNING ? now : null,
        completedAt:
          status === JobStatus.COMPLETED || status === JobStatus.FAILED
            ? now
            : null,
        error: status === JobStatus.FAILED ? "Test error" : null,
        result: status === JobStatus.COMPLETED ? "Test result" : null,
      })
      .returning()
      .then((rows) => rows[0]!);
  };

  it("returns 200 with job status for existing job", async () => {
    const job = await createJob(testApiKeyId);

    const result = await Effect.runPromise(
      getJobStatus(`Bearer ${testApiKey}`, job.id).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(result.id).toBe(job.id);
    expect(result.status).toBe(JobStatus.QUEUED);
    expect(result.created_at).toBe(job.createdAt);
    expect(result.started_at).toBeNull();
    expect(result.completed_at).toBeNull();
    expect(result.error).toBeNull();
  });

  it("returns 404 Not Found for non-existent job", async () => {
    const fakeJobId = crypto.randomUUID();

    const exit = await Effect.runPromiseExit(
      getJobStatus(`Bearer ${testApiKey}`, fakeJobId).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = exit.cause;
      expect(error._tag).toBe("Fail");
      if (error._tag === "Fail") {
        expect(error.error).toBeInstanceOf(JobNotFoundError);
        expect((error.error as JobNotFoundError).jobId).toBe(fakeJobId);
      }
    }
  });

  it("returns 403 Forbidden for job belonging to different API key", async () => {
    // Create job owned by second API key
    const job = await createJob(secondApiKeyId);

    // Try to access with first API key
    const exit = await Effect.runPromiseExit(
      getJobStatus(`Bearer ${testApiKey}`, job.id).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = exit.cause;
      expect(error._tag).toBe("Fail");
      if (error._tag === "Fail") {
        expect(error.error).toBeInstanceOf(JobForbiddenError);
        expect((error.error as JobForbiddenError).jobId).toBe(job.id);
      }
    }
  });

  it("returns 401 Unauthorized without authentication", async () => {
    const job = await createJob(testApiKeyId);

    const exit = await Effect.runPromiseExit(
      getJobStatus(null, job.id).pipe(Effect.provide(testLayer))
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

  it("returns timestamps for RUNNING job", async () => {
    const job = await createJob(testApiKeyId, JobStatus.RUNNING);

    const result = await Effect.runPromise(
      getJobStatus(`Bearer ${testApiKey}`, job.id).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(result.id).toBe(job.id);
    expect(result.status).toBe(JobStatus.RUNNING);
    expect(result.started_at).not.toBeNull();
    expect(result.completed_at).toBeNull();
    expect(result.error).toBeNull();
  });

  it("returns error field for FAILED job", async () => {
    const job = await createJob(testApiKeyId, JobStatus.FAILED);

    const result = await Effect.runPromise(
      getJobStatus(`Bearer ${testApiKey}`, job.id).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(result.id).toBe(job.id);
    expect(result.status).toBe(JobStatus.FAILED);
    expect(result.completed_at).not.toBeNull();
    expect(result.error).toBe("Test error");
  });

  it("returns timestamps for COMPLETED job", async () => {
    const job = await createJob(testApiKeyId, JobStatus.COMPLETED);

    const result = await Effect.runPromise(
      getJobStatus(`Bearer ${testApiKey}`, job.id).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(result.id).toBe(job.id);
    expect(result.status).toBe(JobStatus.COMPLETED);
    expect(result.completed_at).not.toBeNull();
    expect(result.error).toBeNull();
  });
});

/**
 * Tests for the GET /api/v1/jobs/:id/result endpoint logic
 * Tests the handler directly without HTTP server overhead
 */
describe("GET /api/v1/jobs/:id/result", () => {
  let sqlite: Database;
  let db: DbClient;
  let testLayer: Layer.Layer<
    AuthMiddleware | RateLimitMiddleware | JobRepository
  >;
  let testApiKey: string;
  let testApiKeyId: string;
  let secondApiKey: string;
  let secondApiKeyId: string;

  beforeAll(async () => {
    // Clean up any existing test database
    const testDbPath = "./test-jobs-result-routes.db";
    if (existsSync(testDbPath)) {
      unlinkSync(testDbPath);
    }
    if (existsSync(`${testDbPath}-wal`)) {
      unlinkSync(`${testDbPath}-wal`);
    }
    if (existsSync(`${testDbPath}-shm`)) {
      unlinkSync(`${testDbPath}-shm`);
    }

    // Create fresh database and run migrations
    sqlite = new Database(testDbPath, { create: true });
    db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: "./src/db/migrations" });

    // Create test layers
    const TestDbLayer = Layer.succeed(Db, db);
    const TestConfigLayer = Layer.succeed(AppConfig, {
      dbPath: testDbPath,
      maxConcurrency: 5,
      jobTimeoutSeconds: 300,
      apiKeyHashRounds: 3,
      port: 3000,
      corsOrigins: "*",
      maxQueueDepth: 1000,
      maxResultSize: 10 * 1024 * 1024,
      resultRetentionDays: 7,
    });

    // Build all layers
    const repoLayer = ApiKeyRepositoryLive.pipe(Layer.provide(TestDbLayer));
    const jobRepoLayer = JobRepositoryLive.pipe(Layer.provide(TestDbLayer));
    const cryptoLayer = CryptoServiceLive.pipe(Layer.provide(TestConfigLayer));
    const authLayer = AuthMiddlewareLive.pipe(
      Layer.provide(repoLayer),
      Layer.provide(cryptoLayer)
    );
    const rateLimiterLayer = RateLimiterLive;
    const rateLimitMiddlewareLayer = RateLimitMiddlewareLive.pipe(
      Layer.provide(rateLimiterLayer)
    );

    // Create first test API key
    testApiKey = "testkey12345678901234567890abcdef";
    const hashProgram = Effect.gen(function* () {
      const cryptoSvc = yield* CryptoService;
      const validApiKey = decodeApiKeySync(testApiKey);
      return yield* cryptoSvc.hashApiKey(validApiKey);
    });

    const hash = await Effect.runPromise(
      hashProgram.pipe(Effect.provide(cryptoLayer))
    );

    testApiKeyId = crypto.randomUUID();
    await db.insert(apiKeys).values({
      id: testApiKeyId,
      keyHash: hash,
      userId: "test-user",
      createdAt: new Date(),
      lastUsedAt: null,
      rateLimit: 60,
      isActive: true,
    });

    // Create second test API key for forbidden tests
    secondApiKey = "secondkey234567890123456789abcdef";
    const hash2 = await Effect.runPromise(
      Effect.gen(function* () {
        const cryptoSvc = yield* CryptoService;
        const validApiKey = decodeApiKeySync(secondApiKey);
        return yield* cryptoSvc.hashApiKey(validApiKey);
      }).pipe(Effect.provide(cryptoLayer))
    );

    secondApiKeyId = crypto.randomUUID();
    await db.insert(apiKeys).values({
      id: secondApiKeyId,
      keyHash: hash2,
      userId: "test-user-2",
      createdAt: new Date(),
      lastUsedAt: null,
      rateLimit: 60,
      isActive: true,
    });

    // Compose test layer
    testLayer = Layer.mergeAll(
      authLayer,
      rateLimitMiddlewareLayer,
      jobRepoLayer
    );
  });

  afterAll(() => {
    sqlite.close();
    const testDbPath = "./test-jobs-result-routes.db";
    if (existsSync(testDbPath)) {
      unlinkSync(testDbPath);
    }
    if (existsSync(`${testDbPath}-wal`)) {
      unlinkSync(`${testDbPath}-wal`);
    }
    if (existsSync(`${testDbPath}-shm`)) {
      unlinkSync(`${testDbPath}-shm`);
    }
  });

  beforeEach(async () => {
    // Clear jobs table before each test
    await db.delete(jobs);
  });

  /**
   * Simulate the authentication and get job result flow
   */
  const getJobResult = (authHeader: string | null, jobId: string) =>
    Effect.gen(function* () {
      const authMiddleware = yield* AuthMiddleware;
      const rateLimitMiddleware = yield* RateLimitMiddleware;
      const jobRepo = yield* JobRepository;

      // Step 1: Authenticate
      const authCtx = yield* authMiddleware.authenticate(authHeader);

      // Step 2: Rate limit check
      yield* rateLimitMiddleware.checkRateLimit(
        authCtx.apiKeyRecord.id,
        authCtx.apiKeyRecord.rateLimit
      );

      // Step 3: Find job
      const maybeJob = yield* jobRepo.findById(jobId);

      // Step 4: Check existence
      if (Option.isNone(maybeJob)) {
        return yield* Effect.fail(new JobNotFoundError(jobId));
      }

      const job = maybeJob.value;

      // Step 5: Check ownership
      if (job.apiKeyId !== authCtx.apiKeyRecord.id) {
        return yield* Effect.fail(new JobForbiddenError(jobId));
      }

      // Step 6: Check if job is completed
      if (job.status !== JobStatus.COMPLETED) {
        return yield* Effect.fail(new JobNotCompletedError(jobId, job.status));
      }

      return {
        id: job.id,
        status: job.status,
        result: job.result!,
      };
    });

  /**
   * Helper to create a job for testing
   */
  const createJob = (
    apiKeyId: string,
    status: string = JobStatus.QUEUED,
    result: string | null = null
  ) => {
    const jobId = crypto.randomUUID();
    const now = Date.now();
    return db
      .insert(jobs)
      .values({
        id: jobId,
        status,
        prompt: "Test prompt",
        timeoutSeconds: 300,
        callbackUrl: null,
        apiKeyId,
        createdAt: now,
        startedAt: status === JobStatus.RUNNING ? now : null,
        completedAt:
          status === JobStatus.COMPLETED || status === JobStatus.FAILED
            ? now
            : null,
        error: status === JobStatus.FAILED ? "Test error" : null,
        result: result ?? (status === JobStatus.COMPLETED ? "Test result" : null),
      })
      .returning()
      .then((rows) => rows[0]!);
  };

  it("returns 200 with result for COMPLETED job", async () => {
    const job = await createJob(testApiKeyId, JobStatus.COMPLETED, '{"output": "Hello World"}');

    const result = await Effect.runPromise(
      getJobResult(`Bearer ${testApiKey}`, job.id).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(result.id).toBe(job.id);
    expect(result.status).toBe(JobStatus.COMPLETED);
    expect(result.result).toBe('{"output": "Hello World"}');
  });

  it("returns 400 for RUNNING job", async () => {
    const job = await createJob(testApiKeyId, JobStatus.RUNNING);

    const exit = await Effect.runPromiseExit(
      getJobResult(`Bearer ${testApiKey}`, job.id).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = exit.cause;
      expect(error._tag).toBe("Fail");
      if (error._tag === "Fail") {
        expect(error.error).toBeInstanceOf(JobNotCompletedError);
        expect((error.error as JobNotCompletedError).status).toBe(JobStatus.RUNNING);
      }
    }
  });

  it("returns 400 for FAILED job with error message", async () => {
    const job = await createJob(testApiKeyId, JobStatus.FAILED);

    const exit = await Effect.runPromiseExit(
      getJobResult(`Bearer ${testApiKey}`, job.id).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = exit.cause;
      expect(error._tag).toBe("Fail");
      if (error._tag === "Fail") {
        expect(error.error).toBeInstanceOf(JobNotCompletedError);
        const err = error.error as JobNotCompletedError;
        expect(err.status).toBe(JobStatus.FAILED);
        expect(err.message).toContain("Job failed");
      }
    }
  });

  it("returns 400 for QUEUED job", async () => {
    const job = await createJob(testApiKeyId, JobStatus.QUEUED);

    const exit = await Effect.runPromiseExit(
      getJobResult(`Bearer ${testApiKey}`, job.id).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = exit.cause;
      expect(error._tag).toBe("Fail");
      if (error._tag === "Fail") {
        expect(error.error).toBeInstanceOf(JobNotCompletedError);
        expect((error.error as JobNotCompletedError).status).toBe(JobStatus.QUEUED);
      }
    }
  });

  it("returns 400 for TIMED_OUT job", async () => {
    const jobId = crypto.randomUUID();
    const now = Date.now();
    await db.insert(jobs).values({
      id: jobId,
      status: JobStatus.TIMED_OUT,
      prompt: "Test prompt",
      timeoutSeconds: 300,
      callbackUrl: null,
      apiKeyId: testApiKeyId,
      createdAt: now,
      startedAt: now,
      completedAt: now,
      error: "Execution timed out",
      result: null,
    });

    const exit = await Effect.runPromiseExit(
      getJobResult(`Bearer ${testApiKey}`, jobId).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = exit.cause;
      expect(error._tag).toBe("Fail");
      if (error._tag === "Fail") {
        expect(error.error).toBeInstanceOf(JobNotCompletedError);
        const err = error.error as JobNotCompletedError;
        expect(err.status).toBe(JobStatus.TIMED_OUT);
        expect(err.message).toContain("Job timed out");
      }
    }
  });

  it("returns 400 for CANCELLED job", async () => {
    const jobId = crypto.randomUUID();
    const now = Date.now();
    await db.insert(jobs).values({
      id: jobId,
      status: JobStatus.CANCELLED,
      prompt: "Test prompt",
      timeoutSeconds: 300,
      callbackUrl: null,
      apiKeyId: testApiKeyId,
      createdAt: now,
      startedAt: null,
      completedAt: now,
      error: null,
      result: null,
    });

    const exit = await Effect.runPromiseExit(
      getJobResult(`Bearer ${testApiKey}`, jobId).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = exit.cause;
      expect(error._tag).toBe("Fail");
      if (error._tag === "Fail") {
        expect(error.error).toBeInstanceOf(JobNotCompletedError);
        const err = error.error as JobNotCompletedError;
        expect(err.status).toBe(JobStatus.CANCELLED);
        expect(err.message).toContain("Job was cancelled");
      }
    }
  });

  it("returns 404 for non-existent job", async () => {
    const fakeJobId = crypto.randomUUID();

    const exit = await Effect.runPromiseExit(
      getJobResult(`Bearer ${testApiKey}`, fakeJobId).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = exit.cause;
      expect(error._tag).toBe("Fail");
      if (error._tag === "Fail") {
        expect(error.error).toBeInstanceOf(JobNotFoundError);
      }
    }
  });

  it("returns 403 for job belonging to different API key", async () => {
    const job = await createJob(secondApiKeyId, JobStatus.COMPLETED);

    const exit = await Effect.runPromiseExit(
      getJobResult(`Bearer ${testApiKey}`, job.id).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = exit.cause;
      expect(error._tag).toBe("Fail");
      if (error._tag === "Fail") {
        expect(error.error).toBeInstanceOf(JobForbiddenError);
      }
    }
  });

  it("returns 401 without authentication", async () => {
    const job = await createJob(testApiKeyId, JobStatus.COMPLETED);

    const exit = await Effect.runPromiseExit(
      getJobResult(null, job.id).pipe(Effect.provide(testLayer))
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
});

/**
 * Tests for the GET /api/v1/jobs endpoint logic
 * Tests the handler directly without HTTP server overhead
 */
describe("GET /api/v1/jobs", () => {
  let sqlite: Database;
  let db: DbClient;
  let testLayer: Layer.Layer<
    AuthMiddleware | RateLimitMiddleware | JobRepository
  >;
  let testApiKey: string;
  let testApiKeyId: string;
  let secondApiKey: string;
  let secondApiKeyId: string;

  beforeAll(async () => {
    // Clean up any existing test database
    const testDbPath = "./test-jobs-list-routes.db";
    if (existsSync(testDbPath)) {
      unlinkSync(testDbPath);
    }
    if (existsSync(`${testDbPath}-wal`)) {
      unlinkSync(`${testDbPath}-wal`);
    }
    if (existsSync(`${testDbPath}-shm`)) {
      unlinkSync(`${testDbPath}-shm`);
    }

    // Create fresh database and run migrations
    sqlite = new Database(testDbPath, { create: true });
    db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: "./src/db/migrations" });

    // Create test layers
    const TestDbLayer = Layer.succeed(Db, db);
    const TestConfigLayer = Layer.succeed(AppConfig, {
      dbPath: testDbPath,
      maxConcurrency: 5,
      jobTimeoutSeconds: 300,
      apiKeyHashRounds: 3,
      port: 3000,
      corsOrigins: "*",
      maxQueueDepth: 1000,
      maxResultSize: 10 * 1024 * 1024,
      resultRetentionDays: 7,
    });

    // Build all layers
    const repoLayer = ApiKeyRepositoryLive.pipe(Layer.provide(TestDbLayer));
    const jobRepoLayer = JobRepositoryLive.pipe(Layer.provide(TestDbLayer));
    const cryptoLayer = CryptoServiceLive.pipe(Layer.provide(TestConfigLayer));
    const authLayer = AuthMiddlewareLive.pipe(
      Layer.provide(repoLayer),
      Layer.provide(cryptoLayer)
    );
    const rateLimiterLayer = RateLimiterLive;
    const rateLimitMiddlewareLayer = RateLimitMiddlewareLive.pipe(
      Layer.provide(rateLimiterLayer)
    );

    // Create first test API key
    testApiKey = "testkey12345678901234567890abcdef";
    const hashProgram = Effect.gen(function* () {
      const cryptoSvc = yield* CryptoService;
      const validApiKey = decodeApiKeySync(testApiKey);
      return yield* cryptoSvc.hashApiKey(validApiKey);
    });

    const hash = await Effect.runPromise(
      hashProgram.pipe(Effect.provide(cryptoLayer))
    );

    testApiKeyId = crypto.randomUUID();
    await db.insert(apiKeys).values({
      id: testApiKeyId,
      keyHash: hash,
      userId: "test-user",
      createdAt: new Date(),
      lastUsedAt: null,
      rateLimit: 60,
      isActive: true,
    });

    // Create second test API key
    secondApiKey = "secondkey234567890123456789abcdef";
    const hash2 = await Effect.runPromise(
      Effect.gen(function* () {
        const cryptoSvc = yield* CryptoService;
        const validApiKey = decodeApiKeySync(secondApiKey);
        return yield* cryptoSvc.hashApiKey(validApiKey);
      }).pipe(Effect.provide(cryptoLayer))
    );

    secondApiKeyId = crypto.randomUUID();
    await db.insert(apiKeys).values({
      id: secondApiKeyId,
      keyHash: hash2,
      userId: "test-user-2",
      createdAt: new Date(),
      lastUsedAt: null,
      rateLimit: 60,
      isActive: true,
    });

    // Compose test layer
    testLayer = Layer.mergeAll(
      authLayer,
      rateLimitMiddlewareLayer,
      jobRepoLayer
    );
  });

  afterAll(() => {
    sqlite.close();
    const testDbPath = "./test-jobs-list-routes.db";
    if (existsSync(testDbPath)) {
      unlinkSync(testDbPath);
    }
    if (existsSync(`${testDbPath}-wal`)) {
      unlinkSync(`${testDbPath}-wal`);
    }
    if (existsSync(`${testDbPath}-shm`)) {
      unlinkSync(`${testDbPath}-shm`);
    }
  });

  beforeEach(async () => {
    // Clear jobs table before each test
    await db.delete(jobs);
  });

  /**
   * Simulate the list jobs flow
   */
  const listJobs = (
    authHeader: string | null,
    params: { status?: string; cursor?: string; limit?: number }
  ) =>
    Effect.gen(function* () {
      const authMiddleware = yield* AuthMiddleware;
      const rateLimitMiddleware = yield* RateLimitMiddleware;
      const jobRepo = yield* JobRepository;

      // Step 1: Authenticate
      const authCtx = yield* authMiddleware.authenticate(authHeader);

      // Step 2: Rate limit check
      yield* rateLimitMiddleware.checkRateLimit(
        authCtx.apiKeyRecord.id,
        authCtx.apiKeyRecord.rateLimit
      );

      // Step 3: Validate status if provided
      const validStatuses = new Set([
        JobStatus.QUEUED,
        JobStatus.RUNNING,
        JobStatus.COMPLETED,
        JobStatus.FAILED,
        JobStatus.CANCELLED,
        JobStatus.TIMED_OUT,
      ]);

      let status: (typeof JobStatus)[keyof typeof JobStatus] | undefined;
      if (params.status !== undefined) {
        if (!validStatuses.has(params.status as any)) {
          return yield* Effect.fail(
            new InvalidQueryParamError(
              `Invalid status. Must be one of: ${Array.from(validStatuses).join(", ")}`
            )
          );
        }
        status = params.status as (typeof JobStatus)[keyof typeof JobStatus];
      }

      // Step 4: Validate limit
      let limit = params.limit ?? LIST_JOBS_LIMITS.DEFAULT_LIMIT;
      if (limit < 1) {
        return yield* Effect.fail(
          new InvalidQueryParamError("limit must be a positive integer")
        );
      }
      limit = Math.min(limit, LIST_JOBS_LIMITS.MAX_LIMIT);

      // Step 5: Get jobs
      const result = yield* jobRepo.listByApiKeyPaginated({
        apiKeyId: authCtx.apiKeyRecord.id,
        status,
        cursor: params.cursor,
        limit,
      });

      return {
        jobs: result.jobs.map((job) => ({
          id: job.id,
          status: job.status,
          created_at: job.createdAt,
          started_at: job.startedAt,
          completed_at: job.completedAt,
        })),
        next_cursor: result.nextCursor,
      };
    });

  /**
   * Helper to create a job for testing with specific created_at timestamp
   */
  const createJob = (
    apiKeyId: string,
    status: string = JobStatus.QUEUED,
    createdAtOffset: number = 0
  ) => {
    const jobId = crypto.randomUUID();
    const now = Date.now() + createdAtOffset;
    return db
      .insert(jobs)
      .values({
        id: jobId,
        status,
        prompt: "Test prompt",
        timeoutSeconds: 300,
        callbackUrl: null,
        apiKeyId,
        createdAt: now,
        startedAt: status === JobStatus.RUNNING ? now : null,
        completedAt:
          status === JobStatus.COMPLETED || status === JobStatus.FAILED
            ? now
            : null,
        error: status === JobStatus.FAILED ? "Test error" : null,
        result: status === JobStatus.COMPLETED ? "Test result" : null,
      })
      .returning()
      .then((rows) => rows[0]!);
  };

  it("returns paginated list of jobs", async () => {
    // Create 3 jobs with different timestamps
    await createJob(testApiKeyId, JobStatus.QUEUED, -3000);
    await createJob(testApiKeyId, JobStatus.RUNNING, -2000);
    await createJob(testApiKeyId, JobStatus.COMPLETED, -1000);

    const result = await Effect.runPromise(
      listJobs(`Bearer ${testApiKey}`, {}).pipe(Effect.provide(testLayer))
    );

    expect(result.jobs).toHaveLength(3);
    expect(result.next_cursor).toBeNull();
    // Jobs should be ordered newest first
    expect(result.jobs[0]!.status).toBe(JobStatus.COMPLETED);
    expect(result.jobs[1]!.status).toBe(JobStatus.RUNNING);
    expect(result.jobs[2]!.status).toBe(JobStatus.QUEUED);
  });

  it("filters jobs by status", async () => {
    await createJob(testApiKeyId, JobStatus.QUEUED);
    await createJob(testApiKeyId, JobStatus.COMPLETED);
    await createJob(testApiKeyId, JobStatus.COMPLETED);

    const result = await Effect.runPromise(
      listJobs(`Bearer ${testApiKey}`, { status: JobStatus.COMPLETED }).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(result.jobs).toHaveLength(2);
    expect(result.jobs.every((j) => j.status === JobStatus.COMPLETED)).toBe(true);
  });

  it("returns next page using cursor", async () => {
    // Create 5 jobs with different timestamps
    for (let i = 0; i < 5; i++) {
      await createJob(testApiKeyId, JobStatus.QUEUED, -i * 1000);
    }

    // Get first page with limit 2
    const page1 = await Effect.runPromise(
      listJobs(`Bearer ${testApiKey}`, { limit: 2 }).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(page1.jobs).toHaveLength(2);
    expect(page1.next_cursor).not.toBeNull();

    // Get second page using cursor
    const page2 = await Effect.runPromise(
      listJobs(`Bearer ${testApiKey}`, { limit: 2, cursor: page1.next_cursor! }).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(page2.jobs).toHaveLength(2);
    expect(page2.next_cursor).not.toBeNull();

    // Get third page
    const page3 = await Effect.runPromise(
      listJobs(`Bearer ${testApiKey}`, { limit: 2, cursor: page2.next_cursor! }).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(page3.jobs).toHaveLength(1);
    expect(page3.next_cursor).toBeNull();

    // Verify all jobs are unique
    const allJobIds = [
      ...page1.jobs.map((j) => j.id),
      ...page2.jobs.map((j) => j.id),
      ...page3.jobs.map((j) => j.id),
    ];
    expect(new Set(allJobIds).size).toBe(5);
  });

  it("respects max limit", async () => {
    // Create more jobs than max limit
    for (let i = 0; i < LIST_JOBS_LIMITS.MAX_LIMIT + 10; i++) {
      await createJob(testApiKeyId, JobStatus.QUEUED, -i * 100);
    }

    const result = await Effect.runPromise(
      listJobs(`Bearer ${testApiKey}`, { limit: 200 }).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(result.jobs.length).toBe(LIST_JOBS_LIMITS.MAX_LIMIT);
    expect(result.next_cursor).not.toBeNull();
  });

  it("uses default limit when not specified", async () => {
    // Create more jobs than default limit
    for (let i = 0; i < LIST_JOBS_LIMITS.DEFAULT_LIMIT + 5; i++) {
      await createJob(testApiKeyId, JobStatus.QUEUED, -i * 100);
    }

    const result = await Effect.runPromise(
      listJobs(`Bearer ${testApiKey}`, {}).pipe(Effect.provide(testLayer))
    );

    expect(result.jobs.length).toBe(LIST_JOBS_LIMITS.DEFAULT_LIMIT);
    expect(result.next_cursor).not.toBeNull();
  });

  it("returns empty list for API key with no jobs", async () => {
    const result = await Effect.runPromise(
      listJobs(`Bearer ${testApiKey}`, {}).pipe(Effect.provide(testLayer))
    );

    expect(result.jobs).toHaveLength(0);
    expect(result.next_cursor).toBeNull();
  });

  it("only returns jobs belonging to authenticated API key", async () => {
    // Create jobs for both API keys
    await createJob(testApiKeyId, JobStatus.QUEUED);
    await createJob(secondApiKeyId, JobStatus.QUEUED);
    await createJob(testApiKeyId, JobStatus.COMPLETED);

    const result = await Effect.runPromise(
      listJobs(`Bearer ${testApiKey}`, {}).pipe(Effect.provide(testLayer))
    );

    expect(result.jobs).toHaveLength(2);
    // All returned jobs belong to first API key (we can't check apiKeyId in response,
    // but we know the handler filters by authenticated key)
  });

  it("returns 400 for invalid status", async () => {
    const exit = await Effect.runPromiseExit(
      listJobs(`Bearer ${testApiKey}`, { status: "INVALID" }).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = exit.cause;
      expect(error._tag).toBe("Fail");
      if (error._tag === "Fail") {
        expect(error.error).toBeInstanceOf(InvalidQueryParamError);
        expect((error.error as InvalidQueryParamError).message).toContain("Invalid status");
      }
    }
  });

  it("returns 400 for invalid limit", async () => {
    const exit = await Effect.runPromiseExit(
      listJobs(`Bearer ${testApiKey}`, { limit: 0 }).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = exit.cause;
      expect(error._tag).toBe("Fail");
      if (error._tag === "Fail") {
        expect(error.error).toBeInstanceOf(InvalidQueryParamError);
      }
    }
  });

  it("returns 401 without authentication", async () => {
    const exit = await Effect.runPromiseExit(
      listJobs(null, {}).pipe(Effect.provide(testLayer))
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

  it("combines status filter with pagination", async () => {
    // Create mixed jobs
    await createJob(testApiKeyId, JobStatus.COMPLETED, -5000);
    await createJob(testApiKeyId, JobStatus.QUEUED, -4000);
    await createJob(testApiKeyId, JobStatus.COMPLETED, -3000);
    await createJob(testApiKeyId, JobStatus.QUEUED, -2000);
    await createJob(testApiKeyId, JobStatus.COMPLETED, -1000);

    // Get first page of COMPLETED jobs
    const page1 = await Effect.runPromise(
      listJobs(`Bearer ${testApiKey}`, {
        status: JobStatus.COMPLETED,
        limit: 2,
      }).pipe(Effect.provide(testLayer))
    );

    expect(page1.jobs).toHaveLength(2);
    expect(page1.jobs.every((j) => j.status === JobStatus.COMPLETED)).toBe(true);
    expect(page1.next_cursor).not.toBeNull();

    // Get second page
    const page2 = await Effect.runPromise(
      listJobs(`Bearer ${testApiKey}`, {
        status: JobStatus.COMPLETED,
        limit: 2,
        cursor: page1.next_cursor!,
      }).pipe(Effect.provide(testLayer))
    );

    expect(page2.jobs).toHaveLength(1);
    expect(page2.jobs[0]!.status).toBe(JobStatus.COMPLETED);
    expect(page2.next_cursor).toBeNull();
  });
});

/**
 * Tests for the DELETE /api/v1/jobs/:id endpoint logic
 * Tests the handler directly without HTTP server overhead
 */
describe("DELETE /api/v1/jobs/:id", () => {
  let sqlite: Database;
  let db: DbClient;
  let testLayer: Layer.Layer<
    AuthMiddleware | RateLimitMiddleware | JobRepository | RunningJobRegistry | DockerService
  >;
  let testApiKey: string;
  let testApiKeyId: string;
  let secondApiKey: string;
  let secondApiKeyId: string;

  beforeAll(async () => {
    // Clean up any existing test database
    const testDbPath = "./test-jobs-delete-routes.db";
    if (existsSync(testDbPath)) {
      unlinkSync(testDbPath);
    }
    if (existsSync(`${testDbPath}-wal`)) {
      unlinkSync(`${testDbPath}-wal`);
    }
    if (existsSync(`${testDbPath}-shm`)) {
      unlinkSync(`${testDbPath}-shm`);
    }

    // Create fresh database and run migrations
    sqlite = new Database(testDbPath, { create: true });
    db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: "./src/db/migrations" });

    // Create test layers
    const TestDbLayer = Layer.succeed(Db, db);
    const TestConfigLayer = Layer.succeed(AppConfig, {
      dbPath: testDbPath,
      maxConcurrency: 5,
      jobTimeoutSeconds: 300,
      apiKeyHashRounds: 3,
      port: 3000,
      corsOrigins: "*",
      maxQueueDepth: 1000,
      maxResultSize: 10 * 1024 * 1024,
      resultRetentionDays: 7,
    });

    // Build all layers
    const repoLayer = ApiKeyRepositoryLive.pipe(Layer.provide(TestDbLayer));
    const jobRepoLayer = JobRepositoryLive.pipe(Layer.provide(TestDbLayer));
    const cryptoLayer = CryptoServiceLive.pipe(Layer.provide(TestConfigLayer));
    const authLayer = AuthMiddlewareLive.pipe(
      Layer.provide(repoLayer),
      Layer.provide(cryptoLayer)
    );
    const rateLimiterLayer = RateLimiterLive;
    const rateLimitMiddlewareLayer = RateLimitMiddlewareLive.pipe(
      Layer.provide(rateLimiterLayer)
    );

    // Create first test API key
    testApiKey = "testkey12345678901234567890abcdef";
    const hashProgram = Effect.gen(function* () {
      const cryptoSvc = yield* CryptoService;
      const validApiKey = decodeApiKeySync(testApiKey);
      return yield* cryptoSvc.hashApiKey(validApiKey);
    });

    const hash = await Effect.runPromise(
      hashProgram.pipe(Effect.provide(cryptoLayer))
    );

    testApiKeyId = crypto.randomUUID();
    await db.insert(apiKeys).values({
      id: testApiKeyId,
      keyHash: hash,
      userId: "test-user",
      createdAt: new Date(),
      lastUsedAt: null,
      rateLimit: 60,
      isActive: true,
    });

    // Create second test API key for forbidden tests
    secondApiKey = "secondkey234567890123456789abcdef";
    const hash2 = await Effect.runPromise(
      Effect.gen(function* () {
        const cryptoSvc = yield* CryptoService;
        const validApiKey = decodeApiKeySync(secondApiKey);
        return yield* cryptoSvc.hashApiKey(validApiKey);
      }).pipe(Effect.provide(cryptoLayer))
    );

    secondApiKeyId = crypto.randomUUID();
    await db.insert(apiKeys).values({
      id: secondApiKeyId,
      keyHash: hash2,
      userId: "test-user-2",
      createdAt: new Date(),
      lastUsedAt: null,
      rateLimit: 60,
      isActive: true,
    });

    // Compose test layer
    testLayer = Layer.mergeAll(
      authLayer,
      rateLimitMiddlewareLayer,
      jobRepoLayer,
      RunningJobRegistryLive,
      DockerServiceLive
    );
  });

  afterAll(() => {
    sqlite.close();
    const testDbPath = "./test-jobs-delete-routes.db";
    if (existsSync(testDbPath)) {
      unlinkSync(testDbPath);
    }
    if (existsSync(`${testDbPath}-wal`)) {
      unlinkSync(`${testDbPath}-wal`);
    }
    if (existsSync(`${testDbPath}-shm`)) {
      unlinkSync(`${testDbPath}-shm`);
    }
  });

  beforeEach(async () => {
    // Clear jobs table before each test
    await db.delete(jobs);
  });

  /**
   * Simulate the cancel job flow
   */
  const cancelJob = (authHeader: string | null, jobId: string) =>
    Effect.gen(function* () {
      const authMiddleware = yield* AuthMiddleware;
      const rateLimitMiddleware = yield* RateLimitMiddleware;
      const jobRepo = yield* JobRepository;
      const registry = yield* RunningJobRegistry;

      // Step 1: Authenticate
      const authCtx = yield* authMiddleware.authenticate(authHeader);

      // Step 2: Rate limit check
      yield* rateLimitMiddleware.checkRateLimit(
        authCtx.apiKeyRecord.id,
        authCtx.apiKeyRecord.rateLimit
      );

      // Step 3: Find job
      const maybeJob = yield* jobRepo.findById(jobId);

      // Step 4: Check existence
      if (Option.isNone(maybeJob)) {
        return yield* Effect.fail(new JobNotFoundError(jobId));
      }

      const job = maybeJob.value;

      // Step 5: Check ownership
      if (job.apiKeyId !== authCtx.apiKeyRecord.id) {
        return yield* Effect.fail(new JobForbiddenError(jobId));
      }

      // Step 6: Check if job is in a terminal state (cannot cancel)
      const isTerminal =
        job.status === JobStatus.COMPLETED ||
        job.status === JobStatus.FAILED ||
        job.status === JobStatus.CANCELLED ||
        job.status === JobStatus.TIMED_OUT;

      if (isTerminal) {
        return yield* Effect.fail(new JobCannotCancelError(jobId, job.status));
      }

      // Step 7: Handle RUNNING jobs - try to stop container
      if (job.status === JobStatus.RUNNING) {
        const maybeContainerId = yield* registry.getContainerId(jobId);
        if (Option.isSome(maybeContainerId)) {
          // In tests, we don't actually stop containers - just unregister
          yield* registry.unregister(jobId);
        }
      }

      // Step 8: Update status to CANCELLED
      yield* jobRepo.updateStatus(jobId, JobStatus.CANCELLED);

      return {
        id: jobId,
        status: JobStatus.CANCELLED,
      };
    });

  /**
   * Helper to create a job for testing
   */
  const createJob = (apiKeyId: string, status: string = JobStatus.QUEUED) => {
    const jobId = crypto.randomUUID();
    const now = Date.now();
    return db
      .insert(jobs)
      .values({
        id: jobId,
        status,
        prompt: "Test prompt",
        timeoutSeconds: 300,
        callbackUrl: null,
        apiKeyId,
        createdAt: now,
        startedAt: status === JobStatus.RUNNING ? now : null,
        completedAt:
          status === JobStatus.COMPLETED || status === JobStatus.FAILED
            ? now
            : null,
        error: status === JobStatus.FAILED ? "Test error" : null,
        result: status === JobStatus.COMPLETED ? "Test result" : null,
      })
      .returning()
      .then((rows) => rows[0]!);
  };

  it("cancels QUEUED job and returns CANCELLED status", async () => {
    const job = await createJob(testApiKeyId, JobStatus.QUEUED);

    const result = await Effect.runPromise(
      cancelJob(`Bearer ${testApiKey}`, job.id).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(result.id).toBe(job.id);
    expect(result.status).toBe(JobStatus.CANCELLED);

    // Verify the database was updated
    const storedJobs = await db.select().from(jobs);
    expect(storedJobs[0]!.status).toBe(JobStatus.CANCELLED);
    expect(storedJobs[0]!.completedAt).not.toBeNull();
  });

  it("returns 400 for COMPLETED job (cannot cancel)", async () => {
    const job = await createJob(testApiKeyId, JobStatus.COMPLETED);

    const exit = await Effect.runPromiseExit(
      cancelJob(`Bearer ${testApiKey}`, job.id).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = exit.cause;
      expect(error._tag).toBe("Fail");
      if (error._tag === "Fail") {
        expect(error.error).toBeInstanceOf(JobCannotCancelError);
        const err = error.error as JobCannotCancelError;
        expect(err.status).toBe(JobStatus.COMPLETED);
        expect(err.message).toContain("Cannot cancel");
      }
    }
  });

  it("returns 400 for FAILED job (cannot cancel)", async () => {
    const job = await createJob(testApiKeyId, JobStatus.FAILED);

    const exit = await Effect.runPromiseExit(
      cancelJob(`Bearer ${testApiKey}`, job.id).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = exit.cause;
      expect(error._tag).toBe("Fail");
      if (error._tag === "Fail") {
        expect(error.error).toBeInstanceOf(JobCannotCancelError);
        expect((error.error as JobCannotCancelError).status).toBe(JobStatus.FAILED);
      }
    }
  });

  it("returns 400 for already CANCELLED job", async () => {
    const jobId = crypto.randomUUID();
    const now = Date.now();
    await db.insert(jobs).values({
      id: jobId,
      status: JobStatus.CANCELLED,
      prompt: "Test prompt",
      timeoutSeconds: 300,
      callbackUrl: null,
      apiKeyId: testApiKeyId,
      createdAt: now,
      startedAt: null,
      completedAt: now,
      error: null,
      result: null,
    });

    const exit = await Effect.runPromiseExit(
      cancelJob(`Bearer ${testApiKey}`, jobId).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = exit.cause;
      expect(error._tag).toBe("Fail");
      if (error._tag === "Fail") {
        expect(error.error).toBeInstanceOf(JobCannotCancelError);
        expect((error.error as JobCannotCancelError).status).toBe(JobStatus.CANCELLED);
      }
    }
  });

  it("returns 400 for TIMED_OUT job (cannot cancel)", async () => {
    const jobId = crypto.randomUUID();
    const now = Date.now();
    await db.insert(jobs).values({
      id: jobId,
      status: JobStatus.TIMED_OUT,
      prompt: "Test prompt",
      timeoutSeconds: 300,
      callbackUrl: null,
      apiKeyId: testApiKeyId,
      createdAt: now,
      startedAt: now,
      completedAt: now,
      error: "Execution timed out",
      result: null,
    });

    const exit = await Effect.runPromiseExit(
      cancelJob(`Bearer ${testApiKey}`, jobId).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = exit.cause;
      expect(error._tag).toBe("Fail");
      if (error._tag === "Fail") {
        expect(error.error).toBeInstanceOf(JobCannotCancelError);
        expect((error.error as JobCannotCancelError).status).toBe(JobStatus.TIMED_OUT);
      }
    }
  });

  it("cancels RUNNING job and unregisters from registry", async () => {
    const job = await createJob(testApiKeyId, JobStatus.RUNNING);

    // Register the job in the running job registry (simulating JobProcessor)
    const registerProgram = Effect.gen(function* () {
      const registry = yield* RunningJobRegistry;
      yield* registry.register(job.id, "test-container-id");
    });
    await Effect.runPromise(registerProgram.pipe(Effect.provide(testLayer)));

    // Cancel the job
    const result = await Effect.runPromise(
      cancelJob(`Bearer ${testApiKey}`, job.id).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(result.id).toBe(job.id);
    expect(result.status).toBe(JobStatus.CANCELLED);

    // Verify the database was updated
    const storedJobs = await db.select().from(jobs);
    expect(storedJobs[0]!.status).toBe(JobStatus.CANCELLED);

    // Verify the job was unregistered from the registry
    const checkRegistry = Effect.gen(function* () {
      const registry = yield* RunningJobRegistry;
      return yield* registry.getContainerId(job.id);
    });
    const containerId = await Effect.runPromise(
      checkRegistry.pipe(Effect.provide(testLayer))
    );
    expect(Option.isNone(containerId)).toBe(true);
  });

  it("returns 404 for non-existent job", async () => {
    const fakeJobId = crypto.randomUUID();

    const exit = await Effect.runPromiseExit(
      cancelJob(`Bearer ${testApiKey}`, fakeJobId).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = exit.cause;
      expect(error._tag).toBe("Fail");
      if (error._tag === "Fail") {
        expect(error.error).toBeInstanceOf(JobNotFoundError);
      }
    }
  });

  it("returns 403 for job belonging to different API key", async () => {
    const job = await createJob(secondApiKeyId, JobStatus.QUEUED);

    const exit = await Effect.runPromiseExit(
      cancelJob(`Bearer ${testApiKey}`, job.id).pipe(
        Effect.provide(testLayer)
      )
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = exit.cause;
      expect(error._tag).toBe("Fail");
      if (error._tag === "Fail") {
        expect(error.error).toBeInstanceOf(JobForbiddenError);
      }
    }
  });

  it("returns 401 without authentication", async () => {
    const job = await createJob(testApiKeyId, JobStatus.QUEUED);

    const exit = await Effect.runPromiseExit(
      cancelJob(null, job.id).pipe(Effect.provide(testLayer))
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
});

/**
 * Tests for queue depth monitoring and backpressure
 */
describe("Queue depth and backpressure", () => {
  let sqlite: Database;
  let db: DbClient;
  let testLayer: Layer.Layer<
    AuthMiddleware | RateLimitMiddleware | JobRepository | AppConfig
  >;
  let testApiKey: string;
  let testApiKeyId: string;

  // Use a small max queue depth for testing
  const MAX_QUEUE_DEPTH_FOR_TEST = 3;
  const testDbPath = "./test-jobs-backpressure.db";

  beforeAll(async () => {
    // Clean up any existing test database
    if (existsSync(testDbPath)) {
      unlinkSync(testDbPath);
    }
    if (existsSync(`${testDbPath}-wal`)) {
      unlinkSync(`${testDbPath}-wal`);
    }
    if (existsSync(`${testDbPath}-shm`)) {
      unlinkSync(`${testDbPath}-shm`);
    }

    // Create fresh database and run migrations
    sqlite = new Database(testDbPath, { create: true });
    db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: "./src/db/migrations" });

    // Create test layers with LOW max queue depth
    const TestDbLayer = Layer.succeed(Db, db);
    const TestConfigLayer = Layer.succeed(AppConfig, {
      dbPath: testDbPath,
      maxConcurrency: 5,
      jobTimeoutSeconds: 300,
      apiKeyHashRounds: 3,
      port: 3000,
      corsOrigins: "*",
      maxQueueDepth: MAX_QUEUE_DEPTH_FOR_TEST,
      maxResultSize: 10 * 1024 * 1024,
      resultRetentionDays: 7,
    });

    // Build all layers
    const repoLayer = ApiKeyRepositoryLive.pipe(Layer.provide(TestDbLayer));
    const jobRepoLayer = JobRepositoryLive.pipe(Layer.provide(TestDbLayer));
    const cryptoLayer = CryptoServiceLive.pipe(Layer.provide(TestConfigLayer));
    const authLayer = AuthMiddlewareLive.pipe(
      Layer.provide(repoLayer),
      Layer.provide(cryptoLayer)
    );
    const rateLimiterLayer = RateLimiterLive;
    const rateLimitMiddlewareLayer = RateLimitMiddlewareLive.pipe(
      Layer.provide(rateLimiterLayer)
    );

    // Create test API key
    testApiKey = "testkey12345678901234567890abcdef";
    const hashProgram = Effect.gen(function* () {
      const cryptoSvc = yield* CryptoService;
      const validApiKey = decodeApiKeySync(testApiKey);
      return yield* cryptoSvc.hashApiKey(validApiKey);
    });

    const hash = await Effect.runPromise(
      hashProgram.pipe(Effect.provide(cryptoLayer))
    );

    testApiKeyId = crypto.randomUUID();
    await db.insert(apiKeys).values({
      id: testApiKeyId,
      keyHash: hash,
      userId: "test-user",
      createdAt: new Date(),
      lastUsedAt: null,
      rateLimit: 60,
      isActive: true,
    });

    // Compose test layer (include AppConfig for backpressure tests)
    testLayer = Layer.mergeAll(
      authLayer,
      rateLimitMiddlewareLayer,
      jobRepoLayer,
      TestConfigLayer
    );
  });

  afterAll(() => {
    sqlite.close();
    if (existsSync(testDbPath)) {
      unlinkSync(testDbPath);
    }
    if (existsSync(`${testDbPath}-wal`)) {
      unlinkSync(`${testDbPath}-wal`);
    }
    if (existsSync(`${testDbPath}-shm`)) {
      unlinkSync(`${testDbPath}-shm`);
    }
  });

  beforeEach(async () => {
    // Clear jobs table before each test
    await db.delete(jobs);
  });

  /**
   * Simulate the job submission with backpressure check
   */
  const submitJobWithBackpressure = (
    authHeader: string | null,
    body: { prompt: string; timeout_seconds?: number; callback_url?: string }
  ) =>
    Effect.gen(function* () {
      const authMiddleware = yield* AuthMiddleware;
      const rateLimitMiddleware = yield* RateLimitMiddleware;
      const jobRepo = yield* JobRepository;
      const config = yield* AppConfig;

      // Step 1: Authenticate
      const authCtx = yield* authMiddleware.authenticate(authHeader);

      // Step 2: Rate limit check
      yield* rateLimitMiddleware.checkRateLimit(
        authCtx.apiKeyRecord.id,
        authCtx.apiKeyRecord.rateLimit
      );

      // Step 3: Check queue depth for backpressure
      const queueDepth = yield* jobRepo.getQueueDepth();
      if (queueDepth >= config.maxQueueDepth) {
        return yield* Effect.fail(new QueueFullError(queueDepth, config.maxQueueDepth));
      }

      // Step 4: Validate input
      const validatedInput = decodeJobInputSync(body);

      // Step 5: Create job
      const job = yield* jobRepo.create({
        prompt: validatedInput.prompt,
        timeoutSeconds: validatedInput.timeout_seconds ?? 300,
        callbackUrl: validatedInput.callback_url ?? null,
        apiKeyId: authCtx.apiKeyRecord.id,
      });

      return { id: job.id, status: job.status };
    });

  it("accepts jobs when queue is below max depth", async () => {
    // Submit MAX_QUEUE_DEPTH_FOR_TEST jobs - all should succeed
    for (let i = 0; i < MAX_QUEUE_DEPTH_FOR_TEST; i++) {
      const result = await Effect.runPromise(
        submitJobWithBackpressure(`Bearer ${testApiKey}`, {
          prompt: `Job ${i + 1}`,
        }).pipe(Effect.provide(testLayer))
      );

      expect(result.id).toBeDefined();
      expect(result.status).toBe(JobStatus.QUEUED);
    }

    // Verify all jobs are in the database
    const storedJobs = await db.select().from(jobs);
    expect(storedJobs).toHaveLength(MAX_QUEUE_DEPTH_FOR_TEST);
  });

  it("returns QueueFullError (503) when queue is at max depth", async () => {
    // Fill the queue to max capacity
    for (let i = 0; i < MAX_QUEUE_DEPTH_FOR_TEST; i++) {
      await Effect.runPromise(
        submitJobWithBackpressure(`Bearer ${testApiKey}`, {
          prompt: `Job ${i + 1}`,
        }).pipe(Effect.provide(testLayer))
      );
    }

    // Attempt to submit one more job - should fail with QueueFullError
    const exit = await Effect.runPromiseExit(
      submitJobWithBackpressure(`Bearer ${testApiKey}`, {
        prompt: "One job too many",
      }).pipe(Effect.provide(testLayer))
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = exit.cause;
      expect(error._tag).toBe("Fail");
      if (error._tag === "Fail") {
        expect(error.error).toBeInstanceOf(QueueFullError);
        const queueFullError = error.error as QueueFullError;
        expect(queueFullError.currentDepth).toBe(MAX_QUEUE_DEPTH_FOR_TEST);
        expect(queueFullError.maxDepth).toBe(MAX_QUEUE_DEPTH_FOR_TEST);
      }
    }
  });

  it("accepts new jobs after queue depth decreases (jobs complete)", async () => {
    // Fill the queue
    const firstJob = await Effect.runPromise(
      submitJobWithBackpressure(`Bearer ${testApiKey}`, {
        prompt: "First job",
      }).pipe(Effect.provide(testLayer))
    );

    for (let i = 1; i < MAX_QUEUE_DEPTH_FOR_TEST; i++) {
      await Effect.runPromise(
        submitJobWithBackpressure(`Bearer ${testApiKey}`, {
          prompt: `Job ${i + 1}`,
        }).pipe(Effect.provide(testLayer))
      );
    }

    // Queue is now full - next job should fail
    let exit = await Effect.runPromiseExit(
      submitJobWithBackpressure(`Bearer ${testApiKey}`, {
        prompt: "Should fail",
      }).pipe(Effect.provide(testLayer))
    );
    expect(Exit.isFailure(exit)).toBe(true);

    // Complete the first job (simulate processing)
    const jobRepo = Effect.runSync(Effect.provide(JobRepository, testLayer));
    await Effect.runPromise(
      Effect.gen(function* () {
        const repo = yield* JobRepository;
        yield* repo.setResult(firstJob.id, "Completed!");
      }).pipe(Effect.provide(testLayer))
    );

    // Now submitting a new job should succeed
    const newJob = await Effect.runPromise(
      submitJobWithBackpressure(`Bearer ${testApiKey}`, {
        prompt: "New job after completion",
      }).pipe(Effect.provide(testLayer))
    );

    expect(newJob.id).toBeDefined();
    expect(newJob.status).toBe(JobStatus.QUEUED);
  });

  it("QueueFullError message contains current and max depth", async () => {
    // Fill the queue
    for (let i = 0; i < MAX_QUEUE_DEPTH_FOR_TEST; i++) {
      await Effect.runPromise(
        submitJobWithBackpressure(`Bearer ${testApiKey}`, {
          prompt: `Job ${i + 1}`,
        }).pipe(Effect.provide(testLayer))
      );
    }

    // Attempt to submit one more
    const exit = await Effect.runPromiseExit(
      submitJobWithBackpressure(`Bearer ${testApiKey}`, {
        prompt: "One too many",
      }).pipe(Effect.provide(testLayer))
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = exit.cause;
      if (error._tag === "Fail") {
        const queueFullError = error.error as QueueFullError;
        expect(queueFullError.message).toContain(
          `${MAX_QUEUE_DEPTH_FOR_TEST}/${MAX_QUEUE_DEPTH_FOR_TEST}`
        );
        expect(queueFullError.message).toContain("Please try again later");
      }
    }
  });
});
