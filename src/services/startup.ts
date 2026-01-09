import { Context, Effect, Layer } from "effect";
import { JobRepository, JobRepositoryError } from "../repositories/job";
import { JobStatus } from "../schemas/job";

/**
 * Error type for StartupService operations
 */
export class StartupError {
  readonly _tag = "StartupError";
  constructor(readonly message: string, readonly cause?: unknown) {}
}

/**
 * StartupService interface
 * Handles application startup tasks including recovery of orphaned jobs
 */
export interface StartupServiceInterface {
  /**
   * Recover orphaned RUNNING jobs that were interrupted by process termination.
   * Marks all RUNNING jobs as FAILED with appropriate error message.
   * Returns the number of jobs recovered.
   */
  readonly recoverOrphanedJobs: () => Effect.Effect<number, StartupError>;
}

/**
 * Service tag for dependency injection
 */
export class StartupService extends Context.Tag("StartupService")<
  StartupService,
  StartupServiceInterface
>() {}

/**
 * Error message for jobs that were interrupted by process termination
 */
const ORPHANED_JOB_ERROR = "Process terminated unexpectedly";

/**
 * Live implementation of StartupService
 */
export const StartupServiceLive = Layer.effect(
  StartupService,
  Effect.gen(function* () {
    const jobRepo = yield* JobRepository;

    return {
      recoverOrphanedJobs: () =>
        Effect.gen(function* () {
          // Find all jobs that were running when the process terminated
          const runningJobs = yield* jobRepo
            .findByStatus(JobStatus.RUNNING)
            .pipe(
              Effect.mapError(
                (e: JobRepositoryError) =>
                  new StartupError("Failed to find orphaned jobs", e)
              )
            );

          // Mark each orphaned job as failed
          for (const job of runningJobs) {
            yield* jobRepo.setError(job.id, ORPHANED_JOB_ERROR).pipe(
              Effect.mapError(
                (e: JobRepositoryError) =>
                  new StartupError(
                    `Failed to recover orphaned job ${job.id}`,
                    e
                  )
              )
            );
          }

          return runningJobs.length;
        }),
    };
  })
);
