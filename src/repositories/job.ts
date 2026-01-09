import { Context, Effect, Layer, Option } from "effect";
import { eq, and, asc, desc, gt, lt, lte, count, isNotNull } from "drizzle-orm";
import { Db, type DbClient } from "../db/client";
import { jobs, type JobRecord, type NewJobRecord } from "../db/schema";
import { JobStatus, type JobId } from "../schemas/job";

/**
 * Error types for JobRepository operations
 */
export class JobRepositoryError {
  readonly _tag = "JobRepositoryError";
  constructor(readonly message: string, readonly cause?: unknown) {}
}

/**
 * Input for creating a new job record
 * Omits id, status, and timestamps which are generated
 */
export interface CreateJobInput {
  readonly prompt: string;
  readonly timeoutSeconds: number;
  readonly callbackUrl?: string | null;
  readonly apiKeyId: string;
}

/**
 * Input for paginated job listing
 */
export interface ListJobsPaginatedInput {
  readonly apiKeyId: string;
  readonly status?: (typeof JobStatus)[keyof typeof JobStatus];
  readonly cursor?: string; // created_at timestamp as string
  readonly limit: number;
}

/**
 * Output for paginated job listing
 */
export interface ListJobsPaginatedOutput {
  readonly jobs: readonly JobRecord[];
  readonly nextCursor: string | null;
}

/**
 * JobRepository service interface
 * Provides CRUD operations for job records with queue semantics
 */
export interface JobRepositoryInterface {
  /**
   * Create a new job record with status=QUEUED.
   * Generates a UUID for the id and sets createdAt to now.
   */
  readonly create: (
    input: CreateJobInput
  ) => Effect.Effect<JobRecord, JobRepositoryError>;

  /**
   * Find a job by its ID.
   * Returns Option.none if no matching job is found.
   */
  readonly findById: (
    id: string
  ) => Effect.Effect<Option.Option<JobRecord>, JobRepositoryError>;

  /**
   * List all jobs belonging to an API key.
   * Ordered by created_at descending (newest first).
   */
  readonly listByApiKey: (
    apiKeyId: string
  ) => Effect.Effect<readonly JobRecord[], JobRepositoryError>;

  /**
   * Atomically claim the next QUEUED job and set it to RUNNING.
   * Uses a transaction to prevent race conditions.
   * Returns Option.none if no queued jobs exist.
   * Updates started_at timestamp when claiming.
   */
  readonly claimNextQueued: () => Effect.Effect<
    Option.Option<JobRecord>,
    JobRepositoryError
  >;

  /**
   * Update the status of a job.
   * Sets completed_at timestamp when transitioning to terminal states.
   */
  readonly updateStatus: (
    id: string,
    status: (typeof JobStatus)[keyof typeof JobStatus]
  ) => Effect.Effect<void, JobRepositoryError>;

  /**
   * Set the result of a completed job.
   * Also sets status to COMPLETED and completed_at timestamp.
   */
  readonly setResult: (
    id: string,
    result: string
  ) => Effect.Effect<void, JobRepositoryError>;

  /**
   * Set the error of a failed job.
   * Also sets status to FAILED and completed_at timestamp.
   */
  readonly setError: (
    id: string,
    error: string
  ) => Effect.Effect<void, JobRepositoryError>;

  /**
   * Find all jobs with a given status.
   * Used for startup recovery of orphaned RUNNING jobs.
   */
  readonly findByStatus: (
    status: (typeof JobStatus)[keyof typeof JobStatus]
  ) => Effect.Effect<readonly JobRecord[], JobRepositoryError>;

  /**
   * List jobs for an API key with pagination and optional status filter.
   * Returns newest jobs first (descending by created_at).
   * Cursor is the created_at timestamp of the last item from previous page.
   */
  readonly listByApiKeyPaginated: (
    input: ListJobsPaginatedInput
  ) => Effect.Effect<ListJobsPaginatedOutput, JobRepositoryError>;

  /**
   * Get the count of jobs with status=QUEUED.
   * Used for backpressure monitoring.
   */
  readonly getQueueDepth: () => Effect.Effect<number, JobRepositoryError>;

  /**
   * Clear results for jobs completed before the given cutoff timestamp.
   * Sets result field to null for expired jobs.
   * Returns the count of jobs whose results were cleared.
   */
  readonly clearExpiredResults: (
    cutoffTimestamp: number
  ) => Effect.Effect<number, JobRepositoryError>;
}

/**
 * Service tag for dependency injection
 */
export class JobRepository extends Context.Tag("JobRepository")<
  JobRepository,
  JobRepositoryInterface
>() {}

/**
 * Generate a UUID using crypto.randomUUID()
 */
const generateId = (): string => crypto.randomUUID();

/**
 * Check if a status is terminal (COMPLETED, FAILED, CANCELLED, TIMED_OUT)
 */
const isTerminalStatus = (
  status: (typeof JobStatus)[keyof typeof JobStatus]
): boolean =>
  status === JobStatus.COMPLETED ||
  status === JobStatus.FAILED ||
  status === JobStatus.CANCELLED ||
  status === JobStatus.TIMED_OUT;

/**
 * Live implementation of JobRepository using Drizzle ORM
 */
export const JobRepositoryLive = Layer.effect(
  JobRepository,
  Effect.gen(function* () {
    const db: DbClient = yield* Db;

    return {
      create: (input: CreateJobInput) =>
        Effect.tryPromise({
          try: async () => {
            const now = Date.now();
            const id = generateId();

            const record: NewJobRecord = {
              id,
              status: JobStatus.QUEUED,
              prompt: input.prompt,
              timeoutSeconds: input.timeoutSeconds,
              callbackUrl: input.callbackUrl ?? null,
              apiKeyId: input.apiKeyId,
              createdAt: now,
              startedAt: null,
              completedAt: null,
              error: null,
              result: null,
            };

            await db.insert(jobs).values(record);

            // Return the inserted record
            const results = await db
              .select()
              .from(jobs)
              .where(eq(jobs.id, id));

            const inserted = results[0];
            if (!inserted) {
              throw new Error("Failed to retrieve inserted job record");
            }

            return inserted;
          },
          catch: (error) =>
            new JobRepositoryError("Failed to create job", error),
        }),

      findById: (id: string) =>
        Effect.tryPromise({
          try: async () => {
            const results = await db
              .select()
              .from(jobs)
              .where(eq(jobs.id, id));

            const job = results[0];
            return job ? Option.some(job) : Option.none();
          },
          catch: (error) =>
            new JobRepositoryError("Failed to find job by ID", error),
        }),

      listByApiKey: (apiKeyId: string) =>
        Effect.tryPromise({
          try: async () => {
            const results = await db
              .select()
              .from(jobs)
              .where(eq(jobs.apiKeyId, apiKeyId))
              .orderBy(asc(jobs.createdAt));
            return results;
          },
          catch: (error) =>
            new JobRepositoryError("Failed to list jobs by API key", error),
        }),

      claimNextQueued: () =>
        Effect.tryPromise({
          try: async () => {
            // SQLite doesn't support SELECT FOR UPDATE, but we can use a transaction
            // with immediate update to achieve atomicity
            const now = Date.now();

            // Find the oldest queued job
            const queued = await db
              .select()
              .from(jobs)
              .where(eq(jobs.status, JobStatus.QUEUED))
              .orderBy(asc(jobs.createdAt))
              .limit(1);

            const job = queued[0];
            if (!job) {
              return Option.none();
            }

            // Atomically update status to RUNNING only if still QUEUED
            // This prevents race conditions when multiple workers try to claim
            const updated = await db
              .update(jobs)
              .set({
                status: JobStatus.RUNNING,
                startedAt: now,
              })
              .where(
                and(eq(jobs.id, job.id), eq(jobs.status, JobStatus.QUEUED))
              )
              .returning();

            // If no rows updated, another worker claimed this job
            if (updated.length === 0) {
              return Option.none();
            }

            return Option.some(updated[0]!);
          },
          catch: (error) =>
            new JobRepositoryError("Failed to claim next queued job", error),
        }),

      updateStatus: (
        id: string,
        status: (typeof JobStatus)[keyof typeof JobStatus]
      ) =>
        Effect.tryPromise({
          try: async () => {
            const updates: Partial<JobRecord> = { status };

            // Set completed_at for terminal states
            if (isTerminalStatus(status)) {
              updates.completedAt = Date.now();
            }

            await db.update(jobs).set(updates).where(eq(jobs.id, id));
          },
          catch: (error) =>
            new JobRepositoryError("Failed to update job status", error),
        }),

      setResult: (id: string, result: string) =>
        Effect.tryPromise({
          try: async () => {
            await db
              .update(jobs)
              .set({
                result,
                status: JobStatus.COMPLETED,
                completedAt: Date.now(),
              })
              .where(eq(jobs.id, id));
          },
          catch: (error) =>
            new JobRepositoryError("Failed to set job result", error),
        }),

      setError: (id: string, error: string) =>
        Effect.tryPromise({
          try: async () => {
            await db
              .update(jobs)
              .set({
                error,
                status: JobStatus.FAILED,
                completedAt: Date.now(),
              })
              .where(eq(jobs.id, id));
          },
          catch: (error) =>
            new JobRepositoryError("Failed to set job error", error),
        }),

      findByStatus: (status: (typeof JobStatus)[keyof typeof JobStatus]) =>
        Effect.tryPromise({
          try: async () => {
            const results = await db
              .select()
              .from(jobs)
              .where(eq(jobs.status, status));
            return results;
          },
          catch: (error) =>
            new JobRepositoryError("Failed to find jobs by status", error),
        }),

      listByApiKeyPaginated: (input: ListJobsPaginatedInput) =>
        Effect.tryPromise({
          try: async () => {
            // Build conditions: always filter by api_key_id
            const conditions = [eq(jobs.apiKeyId, input.apiKeyId)];

            // Optional status filter
            if (input.status) {
              conditions.push(eq(jobs.status, input.status));
            }

            // Cursor-based pagination: get jobs created before the cursor
            if (input.cursor) {
              const cursorTimestamp = parseInt(input.cursor, 10);
              if (!isNaN(cursorTimestamp)) {
                conditions.push(lt(jobs.createdAt, cursorTimestamp));
              }
            }

            // Fetch limit + 1 to determine if there's a next page
            const results = await db
              .select()
              .from(jobs)
              .where(and(...conditions))
              .orderBy(desc(jobs.createdAt))
              .limit(input.limit + 1);

            // Check if there are more results
            const hasMore = results.length > input.limit;
            const jobsToReturn = hasMore ? results.slice(0, input.limit) : results;

            // Next cursor is the created_at of the last returned job
            const nextCursor = hasMore && jobsToReturn.length > 0
              ? String(jobsToReturn[jobsToReturn.length - 1]!.createdAt)
              : null;

            return {
              jobs: jobsToReturn,
              nextCursor,
            };
          },
          catch: (error) =>
            new JobRepositoryError("Failed to list jobs paginated", error),
        }),

      getQueueDepth: () =>
        Effect.tryPromise({
          try: async () => {
            const result = await db
              .select({ count: count() })
              .from(jobs)
              .where(eq(jobs.status, JobStatus.QUEUED));

            return result[0]?.count ?? 0;
          },
          catch: (error) =>
            new JobRepositoryError("Failed to get queue depth", error),
        }),

      clearExpiredResults: (cutoffTimestamp: number) =>
        Effect.tryPromise({
          try: async () => {
            // Clear results for jobs that:
            // 1. Have a completed_at timestamp older than the cutoff
            // 2. Have a non-null result field (no point clearing already-null results)
            const updated = await db
              .update(jobs)
              .set({ result: null })
              .where(
                and(
                  lte(jobs.completedAt, cutoffTimestamp),
                  isNotNull(jobs.result)
                )
              )
              .returning({ id: jobs.id });

            return updated.length;
          },
          catch: (error) =>
            new JobRepositoryError("Failed to clear expired results", error),
        }),
    };
  })
);
