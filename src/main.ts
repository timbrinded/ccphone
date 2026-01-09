/**
 * CCPhone Main Application Entry Point
 *
 * This is the main entry point for the CCPhone application.
 * It composes all layers and starts the HTTP server with proper initialization.
 *
 * Layer composition order:
 * ConfigLayer → DbLayer → RepositoryLayer → ServiceLayer → HttpLayer
 */

import { BunRuntime } from "@effect/platform-bun";
import { Effect, Layer, Fiber } from "effect";

// Config
import { AppConfig, AppConfigLive } from "./config";

// Database
import { Db, DbLive, runMigrations } from "./db";

// Repositories
import {
  ApiKeyRepository,
  ApiKeyRepositoryLive,
  JobRepository,
  JobRepositoryLive,
} from "./repositories";

// Services
import {
  ConcurrencySemaphore,
  ConcurrencySemaphoreLive,
  CryptoService,
  CryptoServiceLive,
  DockerService,
  DockerServiceLive,
  JobProcessor,
  JobProcessorLive,
  RateLimiter,
  RateLimiterLive,
  RunningJobRegistry,
  RunningJobRegistryLive,
  ShutdownService,
  ShutdownServiceLive,
  StartupService,
  StartupServiceLive,
  WebhookService,
  WebhookServiceLive,
} from "./services";

// Middleware
import {
  AuthMiddleware,
  AuthMiddlewareLive,
  RateLimitMiddleware,
  RateLimitMiddlewareLive,
} from "./middleware";

// HTTP Server
import { ServerLive, makeServerLayer, appRouter } from "./server";

/**
 * Layer 1: Configuration
 * Base layer that reads from environment variables
 */
const ConfigLayer = AppConfigLive;

/**
 * Layer 2: Database
 * Depends on ConfigLayer for DB_PATH
 */
const DatabaseLayer = DbLive.pipe(Layer.provide(ConfigLayer));

/**
 * Layer 3: Repositories
 * Depends on DatabaseLayer for database client
 */
const ApiKeyRepoLayer = ApiKeyRepositoryLive.pipe(Layer.provide(DatabaseLayer));
const JobRepoLayer = JobRepositoryLive.pipe(Layer.provide(DatabaseLayer));
const RepositoriesLayer = Layer.merge(ApiKeyRepoLayer, JobRepoLayer);

/**
 * Layer 4: Services
 * Various services with different dependencies
 */

// Crypto service depends on config for hash rounds
const CryptoLayer = CryptoServiceLive.pipe(Layer.provide(ConfigLayer));

// Rate limiter has no dependencies
const RateLimiterLayer = RateLimiterLive;

// Docker service has no dependencies
const DockerLayer = DockerServiceLive;

// Running job registry has no dependencies
const RegistryLayer = RunningJobRegistryLive;

// Webhook service has no dependencies
const WebhookLayer = WebhookServiceLive;

// Startup service depends on job repository and docker service
const StartupLayer = StartupServiceLive.pipe(
  Layer.provide(JobRepoLayer),
  Layer.provide(DockerLayer)
);

// Shutdown service depends on running job registry
const ShutdownLayer = ShutdownServiceLive.pipe(Layer.provide(RegistryLayer));

// Concurrency semaphore depends on config
const SemaphoreLayer = ConcurrencySemaphoreLive.pipe(Layer.provide(ConfigLayer));

// Job processor depends on config, job repo, semaphore, docker, registry, webhook
const JobProcessorLayer = JobProcessorLive.pipe(
  Layer.provide(ConfigLayer),
  Layer.provide(JobRepoLayer),
  Layer.provide(SemaphoreLayer),
  Layer.provide(DockerLayer),
  Layer.provide(RegistryLayer),
  Layer.provide(WebhookLayer)
);

/**
 * Layer 5: Middleware
 * Auth middleware depends on repositories and crypto
 */
const AuthLayer = AuthMiddlewareLive.pipe(
  Layer.provide(ApiKeyRepoLayer),
  Layer.provide(CryptoLayer)
);

const RateLimitLayer = RateLimitMiddlewareLive.pipe(
  Layer.provide(RateLimiterLayer)
);

/**
 * Complete application layer combining all dependencies
 */
const AppLayer = Layer.mergeAll(
  ConfigLayer,
  DatabaseLayer,
  RepositoriesLayer,
  CryptoLayer,
  RateLimiterLayer,
  DockerLayer,
  RegistryLayer,
  WebhookLayer,
  SemaphoreLayer,
  JobProcessorLayer,
  StartupLayer,
  ShutdownLayer,
  AuthLayer,
  RateLimitLayer
);

/**
 * Startup tasks to run before the HTTP server starts
 */
const runStartupTasks = Effect.gen(function* () {
  const config = yield* AppConfig;
  const startup = yield* StartupService;

  console.log("=== CCPhone Starting ===");
  console.log(`Database: ${config.dbPath}`);
  console.log(`Port: ${config.port}`);
  console.log(`Max Concurrency: ${config.maxConcurrency}`);
  console.log(`Job Timeout: ${config.jobTimeoutSeconds}s`);

  // Run database migrations
  console.log("\n[Startup] Running database migrations...");
  yield* Effect.sync(() => runMigrations(config.dbPath));
  console.log("[Startup] Migrations complete");

  // Recover orphaned RUNNING jobs from previous crash
  console.log("[Startup] Checking for orphaned jobs...");
  const recoveredCount = yield* startup.recoverOrphanedJobs();
  if (recoveredCount > 0) {
    console.log(`[Startup] Recovered ${recoveredCount} orphaned job(s)`);
  } else {
    console.log("[Startup] No orphaned jobs found");
  }

  // Clean up orphaned Docker containers from previous crash
  console.log("[Startup] Checking for orphaned containers...");
  const containerCleanup = yield* startup.cleanupOrphanedContainers();
  if (containerCleanup.removed > 0) {
    console.log(
      `[Startup] Cleaned up ${containerCleanup.removed} orphaned container(s)` +
        (containerCleanup.stopped > 0
          ? ` (${containerCleanup.stopped} were running)`
          : "")
    );
  } else {
    console.log("[Startup] No orphaned containers found");
  }

  console.log("[Startup] Initialization complete\n");
});

/**
 * Main application program
 * Runs startup tasks, then starts the HTTP server with graceful shutdown
 */
const mainProgram = Effect.gen(function* () {
  // Run startup tasks first
  yield* runStartupTasks;

  // Get config and services
  const config = yield* AppConfig;
  const shutdownService = yield* ShutdownService;
  const jobProcessor = yield* JobProcessor;

  // Start HTTP server
  console.log(`[Server] Starting on http://localhost:${config.port}`);
  console.log(`[Server] CORS origins: ${config.corsOrigins}`);
  console.log("[Server] Press Ctrl+C to stop\n");

  // Fork the server layer to run concurrently with signal handling
  // Layer.launch is called here at the "end of the world" (entry point)
  const serverFiber = yield* Effect.fork(
    Layer.launch(makeServerLayer({
      port: config.port,
      corsOrigins: config.corsOrigins,
    }))
  );

  // Start the job processor to poll and execute queued jobs
  console.log("[JobProcessor] Starting...");
  const jobProcessorFiber = yield* jobProcessor.start();

  // Register signal handlers and wait for shutdown
  yield* shutdownService.registerSignalHandlers();

  // After shutdown completes, stop job processor and server
  console.log("[JobProcessor] Stopping...");
  yield* jobProcessor.stop(jobProcessorFiber);
  yield* Fiber.interrupt(serverFiber);
});

/**
 * Full application with all layers provided
 */
const app = mainProgram.pipe(Effect.provide(AppLayer));

/**
 * Export for programmatic use and testing
 */
export { AppLayer, runStartupTasks, mainProgram };

/**
 * Main entry point - run if this file is executed directly
 */
if (import.meta.main) {
  BunRuntime.runMain(
    app.pipe(
      Effect.catchAllCause((cause) =>
        Effect.sync(() => {
          console.error("\n[Fatal] Application error:");
          console.error(cause);
          process.exit(1);
        })
      )
    ) as Effect.Effect<void, never, never>
  );
}
