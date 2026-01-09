import { Context, Effect, Layer, Schedule, Duration } from "effect";
import { sql } from "drizzle-orm";
import { Db, type DbClient } from "../db/client";
import { DockerService, type DockerServiceInterface } from "./docker";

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

  /**
   * Check Docker daemon connectivity by pinging the Docker API.
   * Retries up to 3 times with exponential backoff on failure.
   * Returns health status with latency measurement.
   */
  readonly dockerHealthCheck: () => Effect.Effect<ComponentHealth, never>;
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
 * Execute a health check ping against the Docker daemon
 * Returns the time taken in milliseconds
 */
const runDockerHealthPing = (docker: DockerServiceInterface) =>
  Effect.gen(function* () {
    const start = performance.now();
    const isHealthy = yield* docker.ping();
    if (!isHealthy) {
      return yield* Effect.fail(
        new HealthCheckError("docker", "Docker daemon ping returned false")
      );
    }
    return performance.now() - start;
  }).pipe(
    Effect.catchAll((error) =>
      Effect.fail(
        error instanceof HealthCheckError
          ? error
          : new HealthCheckError(
              "docker",
              error instanceof Error
                ? error.message
                : "Failed to connect to Docker daemon",
              error
            )
      )
    )
  );

/**
 * Live implementation of HealthService
 */
export const HealthServiceLive = Layer.effect(
  HealthService,
  Effect.gen(function* () {
    const db = yield* Db;
    const docker = yield* DockerService;

    // Shared retry policy for all health checks
    const retryPolicy = Schedule.exponential(
      Duration.millis(HEALTH_CHECK_DEFAULTS.retryBaseDelayMs)
    ).pipe(
      Schedule.intersect(
        Schedule.recurs(HEALTH_CHECK_DEFAULTS.maxRetries - 1)
      )
    );

    return {
      dbHealthCheck: () => {
        const start = performance.now();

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

      dockerHealthCheck: () => {
        const start = performance.now();

        return runDockerHealthPing(docker).pipe(
          Effect.retry(retryPolicy),
          Effect.map(
            (pingLatencyMs): ComponentHealth => ({
              status: "healthy",
              latencyMs: Math.round(pingLatencyMs * 100) / 100,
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
