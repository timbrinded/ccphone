import { Context, Effect, Layer, Ref, Option } from "effect";

/**
 * RunningJobRegistry tracks the mapping between running jobs and their container IDs.
 *
 * This is an in-memory registry that the JobProcessor uses to:
 * 1. Register a container when a job starts execution
 * 2. Unregister when the job completes
 *
 * The DELETE /api/v1/jobs/:id endpoint uses this to stop containers for running jobs.
 *
 * Note: This is volatile - container mappings are lost on restart.
 * The StartupService handles orphaned containers on startup.
 */

/**
 * Entry in the running job registry
 */
export interface RunningJobEntry {
  readonly jobId: string;
  readonly containerId: string;
  readonly startedAt: number;
}

/**
 * RunningJobRegistry service interface
 */
export interface RunningJobRegistryInterface {
  /**
   * Register a running job with its container ID.
   * Called by JobProcessor when starting a job.
   */
  readonly register: (
    jobId: string,
    containerId: string
  ) => Effect.Effect<void>;

  /**
   * Unregister a job when it completes.
   * Called by JobProcessor when job finishes (success or failure).
   */
  readonly unregister: (jobId: string) => Effect.Effect<void>;

  /**
   * Get the container ID for a running job.
   * Returns Option.none if job is not registered (not running or already completed).
   */
  readonly getContainerId: (
    jobId: string
  ) => Effect.Effect<Option.Option<string>>;

  /**
   * Get all currently running jobs.
   * Used for diagnostics and cleanup.
   */
  readonly getAllRunning: () => Effect.Effect<readonly RunningJobEntry[]>;
}

/**
 * Service tag for dependency injection
 */
export class RunningJobRegistry extends Context.Tag("RunningJobRegistry")<
  RunningJobRegistry,
  RunningJobRegistryInterface
>() {}

/**
 * Live implementation using Effect.Ref for thread-safe in-memory storage
 */
export const RunningJobRegistryLive = Layer.effect(
  RunningJobRegistry,
  Effect.gen(function* () {
    // In-memory map: jobId -> RunningJobEntry
    const registry = yield* Ref.make(new Map<string, RunningJobEntry>());

    return {
      register: (jobId: string, containerId: string) =>
        Ref.update(registry, (map) => {
          const newMap = new Map(map);
          newMap.set(jobId, {
            jobId,
            containerId,
            startedAt: Date.now(),
          });
          return newMap;
        }),

      unregister: (jobId: string) =>
        Ref.update(registry, (map) => {
          const newMap = new Map(map);
          newMap.delete(jobId);
          return newMap;
        }),

      getContainerId: (jobId: string) =>
        Ref.get(registry).pipe(
          Effect.map((map) => {
            const entry = map.get(jobId);
            return entry ? Option.some(entry.containerId) : Option.none();
          })
        ),

      getAllRunning: () =>
        Ref.get(registry).pipe(
          Effect.map((map) => Array.from(map.values()))
        ),
    };
  })
);
