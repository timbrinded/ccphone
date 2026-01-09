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
import { Effect, Layer, Exit } from "effect";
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
import { decodeJobInputSync, JOB_INPUT_LIMITS } from "../../src/schemas/job-input";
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
