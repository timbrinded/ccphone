import { Context, Effect, Layer, Schedule, Fiber, Duration } from "effect";
import { JobRepository, JobRepositoryError } from "../repositories/job";
import { AppConfig } from "../config";

/**
 * Default configuration values for result cleanup
 */
export const RESULT_CLEANUP_DEFAULTS = {
  /** Interval between cleanup runs in milliseconds (24 hours) */
  cleanupIntervalMs: 24 * 60 * 60 * 1000,
  /** Milliseconds per day for calculating cutoff timestamp */
  msPerDay: 24 * 60 * 60 * 1000,
} as const;

/**
 * Error type for ResultCleanupService operations
 */
export class ResultCleanupError {
  readonly _tag = "ResultCleanupError";
  constructor(readonly message: string, readonly cause?: unknown) {}
}

/**
 * Result of a cleanup operation
 */
export interface CleanupResult {
  /** Number of job results cleared */
  readonly clearedCount: number;
  /** Cutoff timestamp used for the cleanup */
  readonly cutoffTimestamp: number;
  /** Timestamp when the cleanup ran */
  readonly runAt: number;
}

/**
 * ResultCleanupService interface
 * Handles scheduled cleanup of expired job results
 */
export interface ResultCleanupServiceInterface {
  /**
   * Run a single cleanup pass.
   * Clears results for jobs older than the retention period.
   * Returns the cleanup result.
   */
  readonly runCleanup: () => Effect.Effect<CleanupResult, ResultCleanupError>;

  /**
   * Start the scheduled cleanup job.
   * Runs cleanup daily (every 24 hours).
   * Returns a Fiber that can be interrupted to stop the scheduler.
   */
  readonly start: () => Effect.Effect<
    Fiber.RuntimeFiber<void, ResultCleanupError>,
    never
  >;
}

/**
 * Service tag for dependency injection
 */
export class ResultCleanupService extends Context.Tag("ResultCleanupService")<
  ResultCleanupService,
  ResultCleanupServiceInterface
>() {}

/**
 * Calculate the cutoff timestamp based on retention days
 * Jobs completed before this timestamp will have their results cleared
 */
export const calculateCutoffTimestamp = (retentionDays: number): number => {
  const now = Date.now();
  return now - retentionDays * RESULT_CLEANUP_DEFAULTS.msPerDay;
};

/**
 * Live implementation of ResultCleanupService
 */
export const ResultCleanupServiceLive = Layer.effect(
  ResultCleanupService,
  Effect.gen(function* () {
    const jobRepo = yield* JobRepository;
    const config = yield* AppConfig;

    const runCleanup = () =>
      Effect.gen(function* () {
        const runAt = Date.now();
        const cutoffTimestamp = calculateCutoffTimestamp(
          config.resultRetentionDays
        );

        yield* Effect.log(
          `[ResultCleanup] Running cleanup for jobs older than ${config.resultRetentionDays} days`
        );

        const clearedCount = yield* jobRepo
          .clearExpiredResults(cutoffTimestamp)
          .pipe(
            Effect.mapError(
              (e: JobRepositoryError) =>
                new ResultCleanupError("Failed to clear expired results", e)
            )
          );

        yield* Effect.log(
          `[ResultCleanup] Cleared ${clearedCount} expired job results`
        );

        return {
          clearedCount,
          cutoffTimestamp,
          runAt,
        };
      });

    const start = () =>
      Effect.gen(function* () {
        yield* Effect.log("[ResultCleanup] Starting scheduled cleanup job");

        // Create the scheduled effect that runs cleanup daily
        const scheduledCleanup = runCleanup().pipe(
          // Log any errors but don't fail the scheduler
          Effect.catchAll((error) =>
            Effect.gen(function* () {
              yield* Effect.logError(
                `[ResultCleanup] Cleanup failed: ${error.message}`
              );
              // Return a placeholder result to continue the schedule
              return {
                clearedCount: 0,
                cutoffTimestamp: 0,
                runAt: Date.now(),
              };
            })
          ),
          // Repeat on a daily schedule
          Effect.schedule(
            Schedule.spaced(
              Duration.millis(RESULT_CLEANUP_DEFAULTS.cleanupIntervalMs)
            )
          ),
          // Void the result to return Effect<void>
          Effect.asVoid
        );

        // Fork the scheduled effect to run in the background
        const fiber = yield* Effect.fork(scheduledCleanup);

        return fiber;
      });

    return {
      runCleanup,
      start,
    };
  })
);
