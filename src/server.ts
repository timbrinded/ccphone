import {
  HttpMiddleware,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "@effect/platform";
import { BunHttpServer, BunRuntime } from "@effect/platform-bun";
import { Effect, Layer, pipe } from "effect";
import { AppConfig, AppConfigLive } from "./config";
import { Db, DbLive } from "./db/client";
import { ApiKeyRepository, ApiKeyRepositoryLive } from "./repositories/api-key";
import { JobRepository, JobRepositoryLive } from "./repositories/job";
import { CryptoService, CryptoServiceLive } from "./services/crypto";
import { RateLimiter, RateLimiterLive } from "./services/rate-limiter";
import { AuthMiddleware, AuthMiddlewareLive } from "./middleware/auth";
import {
  RateLimitMiddleware,
  RateLimitMiddlewareLive,
} from "./middleware/rate-limit";
import { DockerService, DockerServiceLive } from "./services/docker";
import {
  RunningJobRegistry,
  RunningJobRegistryLive,
} from "./services/running-job-registry";
import {
  ShutdownService,
  ShutdownServiceLive,
} from "./services/shutdown";
import { HealthService, HealthServiceLive } from "./services/health";
import { jobsRouter } from "./routes/jobs";
import { healthRouter } from "./routes/health";
import { metricsRouter } from "./routes/metrics";
import { MetricsService, MetricsServiceLive } from "./services/metrics";


/**
 * Shutdown middleware factory
 * Returns 503 Service Unavailable for non-health endpoints during shutdown
 * Note: The middleware adds ShutdownService as a dependency to the router
 */
const createShutdownMiddleware = <E, R>(
  httpApp: HttpRouter.HttpRouter<E, R>
) =>
  pipe(
    httpApp,
    HttpRouter.use((handler) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const shutdownService = yield* ShutdownService;
        const isShuttingDown = yield* shutdownService.isShuttingDown();

        // Allow health check to pass through during shutdown
        // This lets load balancers detect shutdown state
        const url = new URL(request.url, "http://localhost");
        if (isShuttingDown && url.pathname !== "/health") {
          return yield* HttpServerResponse.json(
            { error: "Server is shutting down" },
            {
              status: 503,
              headers: { "Retry-After": "30" },
            }
          );
        }

        return yield* handler;
      })
    )
  );

/**
 * CORS middleware factory
 * Creates a middleware that adds CORS headers based on allowed origins
 */
const createCorsMiddleware = (corsOrigins: string) => {
  // Parse comma-separated origins
  const allowedOrigins = corsOrigins
    .split(",")
    .map((o) => o.trim())
    .filter((o) => o.length > 0);

  const allowAll = allowedOrigins.includes("*");

  return <E, R>(
    httpApp: HttpRouter.HttpRouter<E, R>
  ): HttpRouter.HttpRouter<E, R> =>
    pipe(
      httpApp,
      HttpRouter.use((handler) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const origin = request.headers["origin"] ?? "";

          // Check if request is an OPTIONS preflight
          if (request.method === "OPTIONS") {
            const responseHeaders: Record<string, string> = {
              "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
              "Access-Control-Allow-Headers":
                "Content-Type, Authorization, X-Requested-With",
              "Access-Control-Max-Age": "86400",
            };

            if (allowAll) {
              responseHeaders["Access-Control-Allow-Origin"] = "*";
            } else if (allowedOrigins.includes(origin)) {
              responseHeaders["Access-Control-Allow-Origin"] = origin;
              responseHeaders["Vary"] = "Origin";
            }

            return yield* HttpServerResponse.empty({
              status: 204,
              headers: responseHeaders,
            });
          }

          // Process actual request
          const response = yield* handler;

          // Add CORS headers to response
          const corsHeaders: Record<string, string> = {};
          if (allowAll) {
            corsHeaders["Access-Control-Allow-Origin"] = "*";
          } else if (allowedOrigins.includes(origin)) {
            corsHeaders["Access-Control-Allow-Origin"] = origin;
            corsHeaders["Vary"] = "Origin";
          }

          // Clone response with added headers if origin is allowed
          if (Object.keys(corsHeaders).length > 0) {
            return HttpServerResponse.setHeaders(response, corsHeaders);
          }

          return response;
        })
      )
    );
};

/**
 * Combined application router
 * Merges all route handlers into a single router
 */
const appRouter = HttpRouter.empty.pipe(
  HttpRouter.mount("/", jobsRouter),
  HttpRouter.mount("/", healthRouter),
  HttpRouter.mount("/", metricsRouter)
);

/**
 * Layer composition for all services needed by the HTTP handlers
 */

// Config layer - base for everything
const ConfigLayer = AppConfigLive;

// Database layer - depends on config
const DatabaseLayer = DbLive.pipe(Layer.provide(ConfigLayer));

// Crypto service - depends on config
const CryptoLayer = CryptoServiceLive.pipe(Layer.provide(ConfigLayer));

// Rate limiter - no dependencies
const RateLimiterLayer = RateLimiterLive;

// API Key Repository - depends on database
const ApiKeyRepoLayer = ApiKeyRepositoryLive.pipe(Layer.provide(DatabaseLayer));

// Job Repository - depends on database
const JobRepoLayer = JobRepositoryLive.pipe(Layer.provide(DatabaseLayer));

// Auth middleware - depends on repository and crypto
const AuthLayer = AuthMiddlewareLive.pipe(
  Layer.provide(ApiKeyRepoLayer),
  Layer.provide(CryptoLayer)
);

// Rate limit middleware - depends on rate limiter
const RateLimitLayer = RateLimitMiddlewareLive.pipe(
  Layer.provide(RateLimiterLayer)
);

// Docker service - no dependencies
const DockerLayer = DockerServiceLive;

// Running job registry - no dependencies
const RegistryLayer = RunningJobRegistryLive;

// Shutdown service - depends on running job registry
const ShutdownLayer = ShutdownServiceLive.pipe(Layer.provide(RegistryLayer));

// Health service - depends on database and docker
const HealthLayer = HealthServiceLive.pipe(
  Layer.provide(DatabaseLayer),
  Layer.provide(DockerLayer)
);

// Metrics service - no dependencies
const MetricsLayer = MetricsServiceLive;

/**
 * All services needed by the HTTP handlers
 */
const ServicesLayer = Layer.mergeAll(
  ConfigLayer,
  AuthLayer,
  RateLimitLayer,
  JobRepoLayer,
  DockerLayer,
  RegistryLayer,
  ShutdownLayer,
  HealthLayer,
  MetricsLayer
);

/**
 * Create the HTTP layer for the server
 * Returns a Layer that can be composed with services and launched at the entry point
 *
 * Following Effect-TS idiom: Layer.launch should only be called once at the "end of the world"
 */
const makeHttpLayer = (config: {
  port: number;
  corsOrigins: string;
}) => {
  const corsMiddleware = createCorsMiddleware(config.corsOrigins);

  // Apply middlewares to router (shutdown first, then CORS)
  const routerWithMiddleware = pipe(
    appRouter,
    createShutdownMiddleware,
    corsMiddleware
  );

  // Create the HTTP application with logging
  const app = pipe(routerWithMiddleware, HttpMiddleware.logger);

  // Return Layer (not Effect) - let caller compose and launch
  return pipe(
    app,
    HttpServer.serve(HttpMiddleware.logger),
    Layer.provide(BunHttpServer.layer({ port: config.port }))
  );
};

/**
 * Create the full server layer with all services provided
 * This is the primary export for use by main.ts
 */
const makeServerLayer = (config: {
  port: number;
  corsOrigins: string;
}) =>
  makeHttpLayer(config).pipe(Layer.provide(ServicesLayer));

/**
 * Main server effect - starts the HTTP server (for standalone server.ts execution)
 */
const serverProgram = Effect.gen(function* () {
  const config = yield* AppConfig;

  console.log(`Starting CCPhone server on port ${config.port}...`);
  console.log(`CORS origins: ${config.corsOrigins}`);
  console.log(`Database path: ${config.dbPath}`);

  yield* Layer.launch(makeServerLayer({
    port: config.port,
    corsOrigins: config.corsOrigins,
  }));
});

/**
 * Full application effect with all dependencies (for standalone execution)
 */
export const ServerLive = serverProgram.pipe(Effect.provide(ConfigLayer));

/**
 * Export for programmatic use
 */
export { ServicesLayer, appRouter, makeServerLayer, makeHttpLayer };

/**
 * Main entry point - run if this file is executed directly
 */
if (import.meta.main) {
  BunRuntime.runMain(
    ServerLive.pipe(
      Effect.catchAllCause((cause) =>
        Effect.sync(() => {
          console.error("Server error:", cause);
          process.exit(1);
        })
      )
    ) as Effect.Effect<void, never, never>
  );
}
