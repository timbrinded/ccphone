import { Context, Effect, Layer, Ref, Deferred, Duration, Schedule } from "effect";
import { RunningJobRegistry } from "./running-job-registry";

/**
 * ShutdownService provides graceful shutdown capabilities for the application.
 *
 * On SIGTERM/SIGINT:
 * 1. Sets shutting down flag to reject new requests (503)
 * 2. Waits for running jobs to complete (with configurable timeout)
 * 3. Signals completion via a Deferred
 *
 * The HTTP middleware should check `isShuttingDown()` and return 503 during shutdown.
 */

/**
 * Configuration for shutdown behavior
 */
export interface ShutdownConfig {
  /** Maximum time to wait for running jobs to drain (in seconds) */
  readonly drainTimeoutSeconds: number;
}

/**
 * Default shutdown configuration
 */
export const SHUTDOWN_DEFAULTS: ShutdownConfig = {
  drainTimeoutSeconds: 30,
};

/**
 * ShutdownService interface
 */
export interface ShutdownServiceInterface {
  /**
   * Register signal handlers for SIGTERM and SIGINT.
   * Should be called once during application startup.
   * Returns an Effect that completes when shutdown signal is received and draining is done.
   */
  readonly registerSignalHandlers: () => Effect.Effect<void>;

  /**
   * Check if the application is currently shutting down.
   * HTTP handlers should return 503 when this returns true.
   */
  readonly isShuttingDown: () => Effect.Effect<boolean>;

  /**
   * Wait for shutdown to complete (for testing or programmatic shutdown).
   * Blocks until the shutdown signal is received and all jobs are drained.
   */
  readonly awaitShutdown: () => Effect.Effect<void>;

  /**
   * Manually trigger shutdown (for testing).
   * Initiates the shutdown sequence without requiring a signal.
   */
  readonly initiateShutdown: () => Effect.Effect<void>;

  /**
   * Get the number of currently running jobs.
   * Useful for monitoring shutdown progress.
   */
  readonly getRunningJobCount: () => Effect.Effect<number>;
}

/**
 * Service tag for dependency injection
 */
export class ShutdownService extends Context.Tag("ShutdownService")<
  ShutdownService,
  ShutdownServiceInterface
>() {}

/**
 * Live implementation of ShutdownService
 */
export const makeShutdownServiceLive = (config: ShutdownConfig = SHUTDOWN_DEFAULTS) =>
  Layer.effect(
    ShutdownService,
    Effect.gen(function* () {
      const registry = yield* RunningJobRegistry;

      // State: whether shutdown has been initiated
      const shuttingDown = yield* Ref.make(false);

      // Deferred that completes when shutdown is fully complete
      const shutdownComplete = yield* Deferred.make<void>();

      /**
       * Wait for all running jobs to complete or timeout
       */
      const drainRunningJobs = Effect.gen(function* () {
        const startTime = Date.now();
        const timeoutMs = config.drainTimeoutSeconds * 1000;

        // Poll for running jobs with exponential backoff
        const schedule = Schedule.exponential(Duration.millis(100), 2).pipe(
          Schedule.union(Schedule.spaced(Duration.seconds(1)))
        );

        const checkComplete = Effect.gen(function* () {
          const running = yield* registry.getAllRunning();
          const elapsed = Date.now() - startTime;

          if (running.length === 0) {
            console.log("[Shutdown] All jobs drained successfully");
            return true;
          }

          if (elapsed >= timeoutMs) {
            console.log(
              `[Shutdown] Drain timeout reached with ${running.length} jobs still running`
            );
            return true; // Timeout - proceed with shutdown anyway
          }

          console.log(
            `[Shutdown] Waiting for ${running.length} running job(s) to complete...`
          );
          return false;
        });

        // Retry until complete or timeout
        yield* checkComplete.pipe(
          Effect.repeat(
            schedule.pipe(
              Schedule.whileInput((complete: boolean) => !complete),
              Schedule.upTo(Duration.millis(timeoutMs))
            )
          ),
          Effect.catchAll(() => Effect.void) // Ignore schedule completion
        );
      });

      /**
       * Handle the shutdown sequence
       */
      const handleShutdown = Effect.gen(function* () {
        // Check if already shutting down
        const alreadyShuttingDown = yield* Ref.getAndSet(shuttingDown, true);
        if (alreadyShuttingDown) {
          console.log("[Shutdown] Already shutting down, ignoring duplicate signal");
          return;
        }

        console.log("\n[Shutdown] Graceful shutdown initiated...");
        console.log("[Shutdown] No longer accepting new requests");

        // Wait for running jobs to drain
        yield* drainRunningJobs;

        // Signal shutdown complete
        yield* Deferred.succeed(shutdownComplete, undefined);
        console.log("[Shutdown] Shutdown complete, exiting...");
      });

      return {
        registerSignalHandlers: () =>
          Effect.async<void>((resume) => {
            const handler = (signal: string) => {
              console.log(`\n[Shutdown] Received ${signal}`);

              // Run the shutdown sequence
              Effect.runPromise(handleShutdown)
                .then(() => {
                  resume(Effect.void);
                })
                .catch((err) => {
                  console.error("[Shutdown] Error during shutdown:", err);
                  resume(Effect.void);
                });
            };

            // Register signal handlers
            process.on("SIGTERM", () => handler("SIGTERM"));
            process.on("SIGINT", () => handler("SIGINT"));

            // Return cleanup function
            return Effect.sync(() => {
              process.removeAllListeners("SIGTERM");
              process.removeAllListeners("SIGINT");
            });
          }),

        isShuttingDown: () => Ref.get(shuttingDown),

        awaitShutdown: () => Deferred.await(shutdownComplete),

        initiateShutdown: () => handleShutdown,

        getRunningJobCount: () =>
          registry.getAllRunning().pipe(Effect.map((jobs) => jobs.length)),
      };
    })
  );

/**
 * Default Live layer using default configuration
 */
export const ShutdownServiceLive = makeShutdownServiceLive(SHUTDOWN_DEFAULTS);
