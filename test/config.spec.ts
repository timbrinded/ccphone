import { describe, expect, it } from "bun:test";
import { ConfigError, Effect, Layer } from "effect";
import { AppConfig, AppConfigLive } from "../src/config";

describe("AppConfig", () => {
  it("fails when DB_PATH is not set", async () => {
    // Clear environment
    const originalDbPath = process.env.DB_PATH;
    delete process.env.DB_PATH;

    try {
      const program = Effect.gen(function* () {
        return yield* AppConfig;
      });

      const runnable = program.pipe(Effect.provide(AppConfigLive));
      const result = await Effect.runPromiseExit(runnable);

      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        const error = result.cause;
        // ConfigError is raised when required config is missing
        expect(error._tag).toBe("Fail");
      }
    } finally {
      // Restore environment
      if (originalDbPath !== undefined) {
        process.env.DB_PATH = originalDbPath;
      }
    }
  });

  it("loads successfully when DB_PATH is set", async () => {
    const originalDbPath = process.env.DB_PATH;
    process.env.DB_PATH = "./test.db";

    try {
      const program = Effect.gen(function* () {
        return yield* AppConfig;
      });

      const runnable = program.pipe(Effect.provide(AppConfigLive));
      const result = await Effect.runPromise(runnable);

      expect(result.dbPath).toBe("./test.db");
      // Verify defaults are applied
      expect(result.maxConcurrency).toBe(5);
      expect(result.jobTimeoutSeconds).toBe(300);
      expect(result.apiKeyHashRounds).toBe(3);
      expect(result.port).toBe(3000);
      expect(result.corsOrigins).toBe("*");
      expect(result.maxResultSize).toBe(10 * 1024 * 1024); // 10MB default
      expect(result.resultRetentionDays).toBe(7); // 7 days default
    } finally {
      // Restore environment
      if (originalDbPath !== undefined) {
        process.env.DB_PATH = originalDbPath;
      } else {
        delete process.env.DB_PATH;
      }
    }
  });

  it("allows overriding default values", async () => {
    const originalEnv = {
      DB_PATH: process.env.DB_PATH,
      MAX_CONCURRENCY: process.env.MAX_CONCURRENCY,
      JOB_TIMEOUT_SECONDS: process.env.JOB_TIMEOUT_SECONDS,
      API_KEY_HASH_ROUNDS: process.env.API_KEY_HASH_ROUNDS,
      PORT: process.env.PORT,
      CORS_ORIGINS: process.env.CORS_ORIGINS,
    };

    process.env.DB_PATH = "./custom.db";
    process.env.MAX_CONCURRENCY = "10";
    process.env.JOB_TIMEOUT_SECONDS = "600";
    process.env.API_KEY_HASH_ROUNDS = "5";
    process.env.PORT = "8080";
    process.env.CORS_ORIGINS = "https://example.com";

    try {
      const program = Effect.gen(function* () {
        return yield* AppConfig;
      });

      const runnable = program.pipe(Effect.provide(AppConfigLive));
      const result = await Effect.runPromise(runnable);

      expect(result.dbPath).toBe("./custom.db");
      expect(result.maxConcurrency).toBe(10);
      expect(result.jobTimeoutSeconds).toBe(600);
      expect(result.apiKeyHashRounds).toBe(5);
      expect(result.port).toBe(8080);
      expect(result.corsOrigins).toBe("https://example.com");
    } finally {
      // Restore environment
      for (const [key, value] of Object.entries(originalEnv)) {
        if (value !== undefined) {
          process.env[key] = value;
        } else {
          delete process.env[key];
        }
      }
    }
  });
});
