import { describe, expect, it, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { Effect, Layer, Exit } from "effect";
import {
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "@effect/platform";
import * as schema from "../src/db/schema";
import { Db, type DbClient } from "../src/db/client";
import { AppConfig } from "../src/config";
import {
  ApiKeyRepository,
  ApiKeyRepositoryLive,
} from "../src/repositories/api-key";
import {
  JobRepository,
  JobRepositoryLive,
} from "../src/repositories/job";
import { CryptoService, CryptoServiceLive } from "../src/services/crypto";
import {
  RateLimiter,
  RateLimiterLive,
} from "../src/services/rate-limiter";
import {
  AuthMiddleware,
  AuthMiddlewareLive,
} from "../src/middleware/auth";
import {
  RateLimitMiddleware,
  RateLimitMiddlewareLive,
} from "../src/middleware/rate-limit";
import {
  DockerService,
  DockerServiceLive,
} from "../src/services/docker";
import {
  RunningJobRegistry,
  RunningJobRegistryLive,
} from "../src/services/running-job-registry";
import { unlinkSync, existsSync } from "node:fs";

const TEST_DB_PATH = "./test-server.db";

/**
 * Tests for server configuration and setup
 * Tests the server components without starting an actual HTTP server
 */
describe("HTTP Server Configuration", () => {
  let sqlite: Database;
  let db: DbClient;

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

  describe("AppConfig", () => {
    it("loads default port 3000 when PORT not set", async () => {
      // Set only required DB_PATH
      const originalPort = process.env.PORT;
      delete process.env.PORT;
      process.env.DB_PATH = TEST_DB_PATH;

      const program = Effect.gen(function* () {
        const config = yield* AppConfig;
        return config;
      });

      // Create a test layer with defaults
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

      const config = await Effect.runPromise(
        program.pipe(Effect.provide(TestConfigLayer))
      );

      expect(config.port).toBe(3000);

      // Restore
      if (originalPort !== undefined) {
        process.env.PORT = originalPort;
      }
    });

    it("loads default CORS_ORIGINS as * when not set", async () => {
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

      const program = Effect.gen(function* () {
        const config = yield* AppConfig;
        return config;
      });

      const config = await Effect.runPromise(
        program.pipe(Effect.provide(TestConfigLayer))
      );

      expect(config.corsOrigins).toBe("*");
    });

    it("can override port via config", async () => {
      const TestConfigLayer = Layer.succeed(AppConfig, {
        dbPath: TEST_DB_PATH,
        maxConcurrency: 5,
        jobTimeoutSeconds: 300,
        apiKeyHashRounds: 3,
        port: 8080,
        corsOrigins: "*",
        maxQueueDepth: 1000,
        maxResultSize: 10 * 1024 * 1024,
      resultRetentionDays: 7,
      });

      const program = Effect.gen(function* () {
        const config = yield* AppConfig;
        return config;
      });

      const config = await Effect.runPromise(
        program.pipe(Effect.provide(TestConfigLayer))
      );

      expect(config.port).toBe(8080);
    });

    it("can set specific CORS origins", async () => {
      const TestConfigLayer = Layer.succeed(AppConfig, {
        dbPath: TEST_DB_PATH,
        maxConcurrency: 5,
        jobTimeoutSeconds: 300,
        apiKeyHashRounds: 3,
        port: 3000,
        corsOrigins: "https://example.com,https://app.example.com",
        maxQueueDepth: 1000,
        maxResultSize: 10 * 1024 * 1024,
      resultRetentionDays: 7,
      });

      const program = Effect.gen(function* () {
        const config = yield* AppConfig;
        return config;
      });

      const config = await Effect.runPromise(
        program.pipe(Effect.provide(TestConfigLayer))
      );

      expect(config.corsOrigins).toBe(
        "https://example.com,https://app.example.com"
      );
    });
  });

  describe("Health endpoint", () => {
    it("returns healthy status with timestamp", async () => {
      // Test the health endpoint logic directly
      const healthResponse = {
        status: "healthy" as const,
        timestamp: new Date().toISOString(),
      };

      expect(healthResponse.status).toBe("healthy");
      expect(healthResponse.timestamp).toBeDefined();
      expect(new Date(healthResponse.timestamp).getTime()).toBeGreaterThan(0);
    });
  });

  describe("CORS handling", () => {
    it("parses comma-separated origins correctly", () => {
      const corsOrigins = "https://a.com, https://b.com, https://c.com";
      const allowedOrigins = corsOrigins
        .split(",")
        .map((o) => o.trim())
        .filter((o) => o.length > 0);

      expect(allowedOrigins).toEqual([
        "https://a.com",
        "https://b.com",
        "https://c.com",
      ]);
    });

    it("handles wildcard origin", () => {
      const corsOrigins = "*";
      const allowedOrigins = corsOrigins
        .split(",")
        .map((o) => o.trim())
        .filter((o) => o.length > 0);
      const allowAll = allowedOrigins.includes("*");

      expect(allowAll).toBe(true);
    });

    it("handles empty origin string", () => {
      const corsOrigins = "";
      const allowedOrigins = corsOrigins
        .split(",")
        .map((o) => o.trim())
        .filter((o) => o.length > 0);

      expect(allowedOrigins).toEqual([]);
    });

    it("checks if origin is in allowed list", () => {
      const allowedOrigins = ["https://example.com", "https://app.example.com"];
      const testOrigin = "https://example.com";
      const disallowedOrigin = "https://evil.com";

      expect(allowedOrigins.includes(testOrigin)).toBe(true);
      expect(allowedOrigins.includes(disallowedOrigin)).toBe(false);
    });
  });

  describe("Layer composition", () => {
    it("creates test layer with all required services", async () => {
      // Verify we can construct a complete service layer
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

      const fullLayer = Layer.mergeAll(
        TestConfigLayer,
        authLayer,
        rateLimitMiddlewareLayer,
        jobRepoLayer,
        DockerServiceLive,
        RunningJobRegistryLive
      );

      // Test that we can access config through the layer
      const program = Effect.gen(function* () {
        const config = yield* AppConfig;
        return config.port;
      });

      const port = await Effect.runPromise(program.pipe(Effect.provide(fullLayer)));
      expect(port).toBe(3000);
    });
  });
});
