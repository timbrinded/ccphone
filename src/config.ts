import { Config, ConfigError, Context, Effect, Layer } from "effect";

/**
 * Application configuration schema using Effect.Config
 * All configuration is sourced from environment variables
 */

// Configuration values
const DB_PATH = Config.string("DB_PATH");
const MAX_CONCURRENCY = Config.integer("MAX_CONCURRENCY").pipe(
  Config.withDefault(5)
);
const JOB_TIMEOUT_SECONDS = Config.integer("JOB_TIMEOUT_SECONDS").pipe(
  Config.withDefault(300)
);
const API_KEY_HASH_ROUNDS = Config.integer("API_KEY_HASH_ROUNDS").pipe(
  Config.withDefault(3)
);
const PORT = Config.integer("PORT").pipe(Config.withDefault(3000));
const CORS_ORIGINS = Config.string("CORS_ORIGINS").pipe(
  Config.withDefault("*")
);
const MAX_QUEUE_DEPTH = Config.integer("MAX_QUEUE_DEPTH").pipe(
  Config.withDefault(1000)
);
const MAX_RESULT_SIZE = Config.integer("MAX_RESULT_SIZE").pipe(
  Config.withDefault(10 * 1024 * 1024) // 10MB default
);
const RESULT_RETENTION_DAYS = Config.integer("RESULT_RETENTION_DAYS").pipe(
  Config.withDefault(7)
);

// Combined configuration
const appConfigSchema = Config.all({
  dbPath: DB_PATH,
  maxConcurrency: MAX_CONCURRENCY,
  jobTimeoutSeconds: JOB_TIMEOUT_SECONDS,
  apiKeyHashRounds: API_KEY_HASH_ROUNDS,
  port: PORT,
  corsOrigins: CORS_ORIGINS,
  maxQueueDepth: MAX_QUEUE_DEPTH,
  maxResultSize: MAX_RESULT_SIZE,
  resultRetentionDays: RESULT_RETENTION_DAYS,
});

// Type for the configuration
export type AppConfigShape = {
  readonly dbPath: string;
  readonly maxConcurrency: number;
  readonly jobTimeoutSeconds: number;
  readonly apiKeyHashRounds: number;
  readonly port: number;
  readonly corsOrigins: string;
  readonly maxQueueDepth: number;
  readonly maxResultSize: number;
  readonly resultRetentionDays: number;
};

// Service tag for dependency injection
export class AppConfig extends Context.Tag("AppConfig")<
  AppConfig,
  AppConfigShape
>() {}

// Layer that loads configuration from environment
export const AppConfigLive = Layer.effect(
  AppConfig,
  Effect.gen(function* () {
    const config = yield* appConfigSchema;
    return config;
  })
);

// Re-export ConfigError for consumers who need to handle config failures
export { ConfigError };
