import { Context, Effect, Layer, Schedule, Duration } from "effect";
import { sql } from "drizzle-orm";
import { Db, type DbClient } from "../db/client";

/**
 * Error type for health check operations
 */
export class HealthCheckError {
  readonly _tag = "HealthCheckError";
  constructor(
    readonly component: string,
    readonly message: string,
    readonly cause?: unknown
  ) {}
}

/**
 * Health check result for individual components
 */
export interface ComponentHealth {
  readonly status: "healthy" | "unhealthy";
  readonly latencyMs: number;
  readonly error?: string;
}

/**
 * HealthService interface
 * Provides health checks for various system components
 */
export interface HealthServiceInterface {
  /**
   * Check database connection health by running SELECT 1.
   * Retries up to 3 times with exponential backoff on failure.
   * Returns health status with latency measurement.
   */
  readonly dbHealthCheck: () => Effect.Effect<ComponentHealth, never>;
}

/**
 * Service tag for dependency injection
 */
export class HealthService extends Context.Tag("HealthService")<
  HealthService,
  HealthServiceInterface
>() {}

/**
 * Health check configuration constants
 */
export const HEALTH_CHECK_DEFAULTS = {
  /** Number of retry attempts before failing */
  maxRetries: 3,
  /** Base delay between retries in milliseconds (doubles each retry) */
  retryBaseDelayMs: 100,
} as const;

/**
 * Execute a health check query against the database
 * Returns the time taken in milliseconds
 */
const runDbHealthQuery = (db: DbClient) =>
  Effect.try({
    try: () => {
      const start = performance.now();
      // Execute SELECT 1 to verify database connectivity
      // Use Drizzle's sql template literal for raw SQL
      db.run(sql`SELECT 1`);
      return performance.now() - start;
    },
    catch: (error) =>
      new HealthCheckError(
        "database",
        error instanceof Error ? error.message : "Unknown database error",
        error
      ),
  });

/**
 * Live implementation of HealthService
 */
export const HealthServiceLive = Layer.effect(
  HealthService,
  Effect.gen(function* () {
    const db = yield* Db;

    return {
      dbHealthCheck: () => {
        const start = performance.now();

        // Retry with exponential backoff: 100ms, 200ms, 400ms
        const retryPolicy = Schedule.exponential(
          Duration.millis(HEALTH_CHECK_DEFAULTS.retryBaseDelayMs)
        ).pipe(
          Schedule.intersect(
            Schedule.recurs(HEALTH_CHECK_DEFAULTS.maxRetries - 1)
          )
        );

        return runDbHealthQuery(db).pipe(
          Effect.retry(retryPolicy),
          Effect.map(
            (queryLatencyMs): ComponentHealth => ({
              status: "healthy",
              latencyMs: Math.round(queryLatencyMs * 100) / 100,
            })
          ),
          Effect.catchAll(
            (error: HealthCheckError): Effect.Effect<ComponentHealth, never> =>
              Effect.succeed({
                status: "unhealthy",
                latencyMs: Math.round((performance.now() - start) * 100) / 100,
                error: error.message,
              })
          )
        );
      },
    };
  })
);
