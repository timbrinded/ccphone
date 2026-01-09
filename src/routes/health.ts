import { HttpRouter, HttpServerResponse } from "@effect/platform";
import { Effect } from "effect";
import { HealthService, type ComponentHealth } from "../services/health";
import { JobRepository } from "../repositories/job";

/**
 * Health endpoint response format
 */
export interface HealthResponse {
  readonly status: "healthy" | "unhealthy";
  readonly timestamp: string;
  readonly components: {
    readonly database: ComponentHealth;
    readonly docker: ComponentHealth;
    readonly queue: QueueHealth;
  };
}

/**
 * Queue health status
 */
export interface QueueHealth {
  readonly status: "healthy" | "unhealthy";
  readonly depth: number;
  readonly latencyMs: number;
  readonly error?: string;
}

/**
 * Determine overall health status from component health checks
 * Returns "unhealthy" if any component is unhealthy
 */
const determineOverallStatus = (
  database: ComponentHealth,
  docker: ComponentHealth,
  queue: QueueHealth
): "healthy" | "unhealthy" => {
  if (
    database.status === "unhealthy" ||
    docker.status === "unhealthy" ||
    queue.status === "unhealthy"
  ) {
    return "unhealthy";
  }
  return "healthy";
};

/**
 * Check queue health by getting queue depth
 * Never throws - returns health status with error captured
 */
const checkQueueHealth = Effect.gen(function* () {
  const jobRepo = yield* JobRepository;
  const start = performance.now();

  return yield* jobRepo.getQueueDepth().pipe(
    Effect.map(
      (depth): QueueHealth => ({
        status: "healthy",
        depth,
        latencyMs: Math.round((performance.now() - start) * 100) / 100,
      })
    ),
    Effect.catchAll(
      (error): Effect.Effect<QueueHealth, never> =>
        Effect.succeed({
          status: "unhealthy",
          depth: -1,
          latencyMs: Math.round((performance.now() - start) * 100) / 100,
          error: error.message,
        })
    )
  );
});

/**
 * Comprehensive health check handler
 * Returns component status for database, docker, and queue
 * Returns 200 if all healthy, 503 if any component is unhealthy
 */
const healthHandler = Effect.gen(function* () {
  const healthService = yield* HealthService;

  // Run all health checks in parallel for better performance
  const [database, docker, queue] = yield* Effect.all([
    healthService.dbHealthCheck(),
    healthService.dockerHealthCheck(),
    checkQueueHealth,
  ]);

  const overallStatus = determineOverallStatus(database, docker, queue);

  const response: HealthResponse = {
    status: overallStatus,
    timestamp: new Date().toISOString(),
    components: {
      database,
      docker,
      queue,
    },
  };

  // Return 503 if unhealthy, 200 if healthy
  const statusCode = overallStatus === "healthy" ? 200 : 503;

  return yield* HttpServerResponse.json(response, {
    status: statusCode,
    headers: { "Content-Type": "application/json" },
  });
});

/**
 * Health router with comprehensive component status
 */
export const healthRouter = HttpRouter.empty.pipe(
  HttpRouter.get("/health", healthHandler)
);
