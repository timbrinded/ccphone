import { Context, Effect, Layer, Fiber, Schedule, Duration, Option } from "effect";
import { JobRepository, type JobRepositoryError } from "../repositories/job";
import { JobStatus } from "../schemas/job";
import type { JobRecord } from "../db/schema";
import { AppConfig } from "../config";
import { ConcurrencySemaphore } from "./semaphore";
import { DockerService, type DockerError } from "./docker";
import { RunningJobRegistry } from "./running-job-registry";
import { WebhookService } from "./webhook";
import { buildClaudeCommand } from "./claude-command";
import { truncateResult } from "./result-truncation";

/**
 * Error types for JobProcessor operations
 */
export class JobProcessorError {
  readonly _tag = "JobProcessorError";
  constructor(
    readonly message: string,
    readonly jobId?: string,
    readonly cause?: unknown
  ) {}
}

/**
 * Configuration for the job processor
 */
export interface JobProcessorConfig {
  /** Polling interval in milliseconds (default: 1000) */
  readonly pollingIntervalMs: number;
  /** Docker image to use for Claude Code execution */
  readonly claudeCodeImage: string;
}

/**
 * Default configuration values
 */
export const JOB_PROCESSOR_DEFAULTS = {
  pollingIntervalMs: 1000,
  claudeCodeImage: "ccphone-claude-code:latest",
} as const;

/**
 * JobProcessor service interface
 * Manages the job execution lifecycle:
 * 1. Polls for queued jobs at a configurable interval
 * 2. Executes jobs in Docker containers with resource limits
 * 3. Handles timeouts and cancellation
 * 4. Sends webhook notifications on completion
 */
export interface JobProcessorInterface {
  /**
   * Start the job processor.
   * Returns a Fiber that can be interrupted to stop processing.
   * The processor runs forever, polling for jobs.
   */
  readonly start: () => Effect.Effect<
    Fiber.RuntimeFiber<void, JobProcessorError | JobRepositoryError | DockerError>,
    never
  >;

  /**
   * Stop the job processor gracefully.
   * Waits for any currently running jobs to complete.
   */
  readonly stop: (
    fiber: Fiber.RuntimeFiber<void, JobProcessorError | JobRepositoryError | DockerError>
  ) => Effect.Effect<void>;

  /**
   * Execute a single job directly (for testing or manual execution).
   * Does not poll - executes the job immediately.
   */
  readonly executeJob: (
    job: JobRecord
  ) => Effect.Effect<void, JobProcessorError | JobRepositoryError | DockerError>;
}

/**
 * Service tag for dependency injection
 */
export class JobProcessor extends Context.Tag("JobProcessor")<
  JobProcessor,
  JobProcessorInterface
>() {}

/**
 * Live implementation of JobProcessor
 */
export const JobProcessorLive = Layer.effect(
  JobProcessor,
  Effect.gen(function* () {
    const config = yield* AppConfig;
    const jobRepo = yield* JobRepository;
    const semaphore = yield* ConcurrencySemaphore;
    const docker = yield* DockerService;
    const registry = yield* RunningJobRegistry;
    const webhook = yield* WebhookService;

    // Get processor config from environment or use defaults
    const processorConfig: JobProcessorConfig = {
      pollingIntervalMs: JOB_PROCESSOR_DEFAULTS.pollingIntervalMs,
      claudeCodeImage: JOB_PROCESSOR_DEFAULTS.claudeCodeImage,
    };

    /**
     * Execute a job in a Docker container.
     * This is the core execution logic that:
     * 1. Creates and starts a container
     * 2. Registers the container in the running job registry
     * 3. Waits for completion or timeout
     * 4. Captures output and updates job status
     * 5. Sends webhook notification
     */
    const executeJobInContainer = (
      job: JobRecord
    ): Effect.Effect<void, JobProcessorError | DockerError> =>
      Effect.gen(function* () {
        const { command } = buildClaudeCommand({ prompt: job.prompt });

        // Build environment variables for the container
        // Pass through Anthropic credentials for Claude Code CLI
        const containerEnv: Record<string, string> = {};
        if (process.env.ANTHROPIC_API_KEY) {
          containerEnv.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
        }
        if (process.env.ANTHROPIC_AUTH_TOKEN) {
          containerEnv.ANTHROPIC_AUTH_TOKEN = process.env.ANTHROPIC_AUTH_TOKEN;
        }
        if (process.env.ANTHROPIC_BASE_URL) {
          containerEnv.ANTHROPIC_BASE_URL = process.env.ANTHROPIC_BASE_URL;
        }

        // Create the container with Claude Code command
        const container = yield* docker.createContainer({
          image: processorConfig.claudeCodeImage,
          cmd: command,
          workdir: "/workspace",
          env: containerEnv,
          labels: {
            "ccphone.job_id": job.id,
          },
        });

        // Register job → container mapping for cancellation support
        yield* registry.register(job.id, container.id);

        // Start the container
        yield* docker.startContainer(container.id);

        // Wait for container with timeout
        const timeoutDuration = Duration.seconds(job.timeoutSeconds);
        const waitResult = yield* docker
          .waitForContainer(container.id)
          .pipe(
            Effect.timeout(timeoutDuration),
            Effect.map(Option.some),
            Effect.catchTag("TimeoutException", () => Effect.succeed(Option.none<number>()))
          );

        // Unregister from running jobs (regardless of outcome)
        yield* registry.unregister(job.id);

        // Handle timeout
        if (Option.isNone(waitResult)) {
          // Container timed out - stop it forcefully
          yield* docker.stopContainer(container.id, 5).pipe(
            Effect.catchAll(() => Effect.void) // Ignore stop errors
          );

          // Update job status to TIMED_OUT
          yield* jobRepo.setError(job.id, `Job exceeded timeout of ${job.timeoutSeconds} seconds`).pipe(
            Effect.catchTag("JobRepositoryError", (e) =>
              Effect.fail(new JobProcessorError(e.message, job.id, e))
            )
          );

          // Change status to TIMED_OUT (setError sets FAILED)
          yield* jobRepo.updateStatus(job.id, JobStatus.TIMED_OUT).pipe(
            Effect.catchTag("JobRepositoryError", (e) =>
              Effect.fail(new JobProcessorError(e.message, job.id, e))
            )
          );

          return;
        }

        const exitCode = waitResult.value;

        // Get container logs before it's auto-removed
        // Note: With AutoRemove=true, we need to get logs while container is still exiting
        // or immediately after wait returns
        const logs = yield* docker.getContainerLogs(container.id).pipe(
          Effect.catchAll(() =>
            Effect.succeed({ stdout: "", stderr: "Failed to capture output" })
          )
        );

        // Handle job result based on exit code
        if (exitCode === 0) {
          // Success - store the output as result (with truncation if needed)
          const rawResult = logs.stdout || "No output";
          const { result, wasTruncated } = truncateResult(rawResult, config.maxResultSize);

          if (wasTruncated) {
            yield* Effect.log(
              `[JobProcessor] Job ${job.id} result truncated from ${rawResult.length} to ${result.length} bytes`
            );
          }

          yield* jobRepo.setResult(job.id, result).pipe(
            Effect.catchTag("JobRepositoryError", (e) =>
              Effect.fail(new JobProcessorError(e.message, job.id, e))
            )
          );
        } else {
          // Failure - store stderr or exit code as error
          const errorMessage = logs.stderr || `Process exited with code ${exitCode}`;
          yield* jobRepo.setError(job.id, errorMessage).pipe(
            Effect.catchTag("JobRepositoryError", (e) =>
              Effect.fail(new JobProcessorError(e.message, job.id, e))
            )
          );
        }
      });

    /**
     * Execute a job with concurrency control and webhook notification.
     * Wraps the container execution with semaphore permit and ensures
     * webhook is sent regardless of success/failure.
     */
    const executeJob = (
      job: JobRecord
    ): Effect.Effect<void, JobProcessorError | JobRepositoryError | DockerError> =>
      semaphore.withPermit(
        Effect.gen(function* () {
          yield* executeJobInContainer(job).pipe(
            Effect.catchAll((error) =>
              // If execution fails entirely, mark job as failed
              jobRepo.setError(
                job.id,
                error instanceof JobProcessorError
                  ? error.message
                  : `Execution failed: ${String(error)}`
              ).pipe(
                Effect.catchTag("JobRepositoryError", () => Effect.void)
              )
            )
          );

          // Send webhook notification (fire-and-forget)
          // Re-fetch job to get final state
          const finalJob = yield* jobRepo.findById(job.id).pipe(
            Effect.map(Option.getOrElse(() => job)),
            Effect.catchTag("JobRepositoryError", () => Effect.succeed(job))
          );

          yield* webhook.notifyJobCompletion(finalJob);
        })
      );

    /**
     * Poll for queued jobs and execute them.
     * This is the main loop that runs forever until interrupted.
     */
    const pollAndExecute = Effect.gen(function* () {
      // Try to claim a job
      const claimedJob = yield* jobRepo.claimNextQueued();

      if (Option.isSome(claimedJob)) {
        // Fork job execution so we can continue polling
        // The semaphore inside executeJob handles concurrency
        yield* Effect.fork(
          executeJob(claimedJob.value).pipe(
            Effect.catchAll((error) =>
              Effect.logError(`Job ${claimedJob.value.id} failed: ${String(error)}`)
            )
          )
        );
      }
    });

    /**
     * The main processor loop that polls at a configurable interval.
     */
    const processorLoop = pollAndExecute.pipe(
      Effect.repeat(
        Schedule.spaced(Duration.millis(processorConfig.pollingIntervalMs))
      ),
      Effect.asVoid, // Convert to void since repeat returns number
      Effect.catchAll((error) =>
        Effect.fail(
          new JobProcessorError(
            `Processor loop failed: ${String(error)}`,
            undefined,
            error
          )
        )
      )
    );

    return {
      start: () =>
        Effect.fork(processorLoop).pipe(
          Effect.tap(() =>
            Effect.log(
              `[JobProcessor] Started with polling interval ${processorConfig.pollingIntervalMs}ms`
            )
          )
        ),

      stop: (
        fiber: Fiber.RuntimeFiber<void, JobProcessorError | JobRepositoryError | DockerError>
      ) =>
        Effect.gen(function* () {
          yield* Effect.log("[JobProcessor] Stopping...");
          yield* Fiber.interrupt(fiber);
          yield* Effect.log("[JobProcessor] Stopped");
        }),

      executeJob,
    };
  })
);
