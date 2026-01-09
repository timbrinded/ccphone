import { Context, Effect, Layer } from "effect";
import { JobRepository, JobRepositoryError } from "../repositories/job";
import { JobStatus } from "../schemas/job";
import { DockerService, type DockerError } from "./docker";

/**
 * Error type for StartupService operations
 */
export class StartupError {
  readonly _tag = "StartupError";
  constructor(readonly message: string, readonly cause?: unknown) {}
}

/**
 * Result of container cleanup operation
 */
export interface ContainerCleanupResult {
  /** Number of containers stopped */
  readonly stopped: number;
  /** Number of containers removed */
  readonly removed: number;
  /** Container IDs that were cleaned up */
  readonly containerIds: readonly string[];
}

/**
 * StartupService interface
 * Handles application startup tasks including recovery of orphaned jobs and containers
 */
export interface StartupServiceInterface {
  /**
   * Recover orphaned RUNNING jobs that were interrupted by process termination.
   * Marks all RUNNING jobs as FAILED with appropriate error message.
   * Returns the number of jobs recovered.
   */
  readonly recoverOrphanedJobs: () => Effect.Effect<number, StartupError>;

  /**
   * Clean up orphaned Docker containers from previous crash/restart.
   * Lists all containers with the ccphone.managed=true label,
   * stops running ones, and removes them all.
   * Returns cleanup statistics.
   */
  readonly cleanupOrphanedContainers: () => Effect.Effect<
    ContainerCleanupResult,
    StartupError
  >;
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
    const docker = yield* DockerService;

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

      cleanupOrphanedContainers: () =>
        Effect.gen(function* () {
          // List all containers with ccphone.managed=true label
          // The listContainers method already filters by ccphone.managed=true
          const containers = yield* docker.listContainers().pipe(
            Effect.mapError(
              (e: DockerError) =>
                new StartupError("Failed to list orphaned containers", e)
            )
          );

          if (containers.length === 0) {
            return {
              stopped: 0,
              removed: 0,
              containerIds: [] as readonly string[],
            };
          }

          let stopped = 0;
          let removed = 0;
          const containerIds: string[] = [];

          for (const container of containers) {
            containerIds.push(container.id);

            // Log cleanup action
            console.log(
              `[Startup] Cleaning up orphaned container: ${container.id.slice(0, 12)} (state: ${container.state})`
            );

            // Stop if running
            if (container.state === "running") {
              const stopResult = yield* docker.stopContainer(container.id, 5).pipe(
                Effect.map(() => true),
                Effect.catchAll(() => Effect.succeed(false))
              );
              if (stopResult) {
                stopped++;
              }
            }

            // Remove container (force=true handles any state)
            const removeResult = yield* docker.removeContainer(container.id).pipe(
              Effect.map(() => true),
              Effect.catchAll(() => Effect.succeed(false))
            );
            if (removeResult) {
              removed++;
            }
          }

          return {
            stopped,
            removed,
            containerIds,
          };
        }),
    };
  })
);
