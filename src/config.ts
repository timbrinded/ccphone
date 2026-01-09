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

// Combined configuration
const appConfigSchema = Config.all({
  dbPath: DB_PATH,
  maxConcurrency: MAX_CONCURRENCY,
  jobTimeoutSeconds: JOB_TIMEOUT_SECONDS,
  apiKeyHashRounds: API_KEY_HASH_ROUNDS,
});

// Type for the configuration
export type AppConfigShape = {
  readonly dbPath: string;
  readonly maxConcurrency: number;
  readonly jobTimeoutSeconds: number;
  readonly apiKeyHashRounds: number;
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
