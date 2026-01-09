import {
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "@effect/platform";
import { RouteContext } from "@effect/platform/HttpRouter";
import { Effect, Option, Schema } from "effect";
import { AuthContext, AuthError, AuthMiddleware } from "../middleware/auth";
import {
  RateLimitError,
  RateLimitMiddleware,
} from "../middleware/rate-limit";
import { JobRepository, JobRepositoryError } from "../repositories/job";
import { JobInputSchema, JOB_INPUT_LIMITS } from "../schemas/job-input";
import { JobStatus } from "../schemas/job";
import {
  DockerService,
  type DockerError,
} from "../services/docker";
import { RunningJobRegistry } from "../services/running-job-registry";
import { AppConfig } from "../config";

/**
 * Request schema for POST /api/v1/jobs
 * Validates prompt, optional timeout_seconds, and optional callback_url
 */
const SubmitJobRequestSchema = Schema.Struct({
  prompt: Schema.String.pipe(
    Schema.minLength(1, { message: () => "prompt cannot be empty" }),
    Schema.maxLength(JOB_INPUT_LIMITS.MAX_PROMPT_LENGTH, {
      message: () =>
        `prompt must not exceed ${JOB_INPUT_LIMITS.MAX_PROMPT_LENGTH} characters`,
    })
  ),
  timeout_seconds: Schema.optional(
    Schema.Number.pipe(
      Schema.int({ message: () => "timeout_seconds must be an integer" }),
      Schema.greaterThanOrEqualTo(JOB_INPUT_LIMITS.MIN_TIMEOUT_SECONDS, {
        message: () =>
          `timeout_seconds must be at least ${JOB_INPUT_LIMITS.MIN_TIMEOUT_SECONDS}`,
      }),
      Schema.lessThanOrEqualTo(JOB_INPUT_LIMITS.MAX_TIMEOUT_SECONDS, {
        message: () =>
          `timeout_seconds must not exceed ${JOB_INPUT_LIMITS.MAX_TIMEOUT_SECONDS}`,
      })
    )
  ),
  callback_url: Schema.optional(
    Schema.String.pipe(
      Schema.filter(
        (value) => {
          try {
            const url = new URL(value);
            return url.protocol === "https:";
          } catch {
            return false;
          }
        },
        { message: () => "callback_url must be a valid HTTPS URL" }
      )
    )
  ),
});

/**
 * Response schema for successful job submission
 */
interface SubmitJobResponse {
  id: string;
  status: string;
}

/**
 * Response schema for GET /api/v1/jobs/:id
 */
interface JobStatusResponse {
  id: string;
  status: string;
  created_at: number;
  started_at: number | null;
  completed_at: number | null;
  error: string | null;
}

/**
 * Response schema for GET /api/v1/jobs/:id/result
 */
interface JobResultResponse {
  id: string;
  status: string;
  result: string;
}

/**
 * Job item in list response
 */
interface JobListItem {
  id: string;
  status: string;
  created_at: number;
  started_at: number | null;
  completed_at: number | null;
}

/**
 * Response schema for GET /api/v1/jobs
 */
interface ListJobsResponse {
  jobs: JobListItem[];
  next_cursor: string | null;
}

/**
 * Pagination limits
 */
export const LIST_JOBS_LIMITS = {
  DEFAULT_LIMIT: 20,
  MAX_LIMIT: 100,
} as const;

/**
 * Valid status values for filtering
 */
const VALID_STATUSES = new Set([
  JobStatus.QUEUED,
  JobStatus.RUNNING,
  JobStatus.COMPLETED,
  JobStatus.FAILED,
  JobStatus.CANCELLED,
  JobStatus.TIMED_OUT,
]);

/**
 * Error response format
 */
interface ErrorResponse {
  error: string;
  code?: string;
}

/**
 * Error for job not found (404)
 */
export class JobNotFoundError {
  readonly _tag = "JobNotFoundError";
  constructor(readonly jobId: string) {}
  get message(): string {
    return `Job not found: ${this.jobId}`;
  }
}

/**
 * Error for access forbidden (403)
 */
export class JobForbiddenError {
  readonly _tag = "JobForbiddenError";
  constructor(readonly jobId: string) {}
  get message(): string {
    return `Access denied to job: ${this.jobId}`;
  }
}

/**
 * Error for job not in expected state (400)
 */
export class JobNotCompletedError {
  readonly _tag = "JobNotCompletedError";
  constructor(
    readonly jobId: string,
    readonly status: string
  ) {}
  get message(): string {
    if (this.status === JobStatus.FAILED) {
      return `Job failed: ${this.jobId}`;
    }
    if (this.status === JobStatus.TIMED_OUT) {
      return `Job timed out: ${this.jobId}`;
    }
    if (this.status === JobStatus.CANCELLED) {
      return `Job was cancelled: ${this.jobId}`;
    }
    return `Job is not completed (status: ${this.status}): ${this.jobId}`;
  }
}

/**
 * Error for invalid query parameters (400)
 */
export class InvalidQueryParamError {
  readonly _tag = "InvalidQueryParamError";
  constructor(readonly message: string) {}
}

/**
 * Error for attempting to cancel a job that cannot be cancelled (400)
 * Jobs in terminal states (COMPLETED, FAILED, CANCELLED, TIMED_OUT) cannot be cancelled.
 */
export class JobCannotCancelError {
  readonly _tag = "JobCannotCancelError";
  constructor(
    readonly jobId: string,
    readonly status: string
  ) {}
  get message(): string {
    return `Cannot cancel job in ${this.status} state: ${this.jobId}`;
  }
}

/**
 * Error for when the job queue is full (503)
 * System is overloaded and cannot accept more jobs.
 */
export class QueueFullError {
  readonly _tag = "QueueFullError";
  constructor(
    readonly currentDepth: number,
    readonly maxDepth: number
  ) {}
  get message(): string {
    return `Queue is full (${this.currentDepth}/${this.maxDepth} jobs). Please try again later.`;
  }
}

/**
 * Default timeout in seconds if not specified in request
 */
const DEFAULT_TIMEOUT_SECONDS = 300;

/**
 * Handler for POST /api/v1/jobs
 * Creates a new job in QUEUED status
 */
const submitJobHandler = Effect.gen(function* () {
  // Get authenticated context
  const authCtx = yield* AuthContext;
  const apiKeyRecord = authCtx.apiKeyRecord;

  // Parse and validate request body
  const body = yield* HttpServerRequest.schemaBodyJson(SubmitJobRequestSchema);

  // Get repository and config
  const jobRepo = yield* JobRepository;
  const config = yield* AppConfig;

  // Check queue depth for backpressure
  const queueDepth = yield* jobRepo.getQueueDepth();
  if (queueDepth >= config.maxQueueDepth) {
    return yield* Effect.fail(new QueueFullError(queueDepth, config.maxQueueDepth));
  }

  // Create job via repository
  const job = yield* jobRepo.create({
    prompt: body.prompt,
    timeoutSeconds: body.timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS,
    callbackUrl: body.callback_url ?? null,
    apiKeyId: apiKeyRecord.id,
  });

  // Return 202 Accepted with job ID and status
  const response: SubmitJobResponse = {
    id: job.id,
    status: job.status,
  };

  return yield* HttpServerResponse.json(response, { status: 202 });
});

/**
 * Wrap handler with authentication and rate limiting
 */
const authenticatedHandler = Effect.gen(function* () {
  const authMiddleware = yield* AuthMiddleware;
  const rateLimitMiddleware = yield* RateLimitMiddleware;

  // Get Authorization header from request
  const request = yield* HttpServerRequest.HttpServerRequest;
  const authHeader = request.headers["authorization"] ?? null;

  // Authenticate
  const authCtx = yield* authMiddleware.authenticate(authHeader);

  // Check rate limit
  yield* rateLimitMiddleware.checkRateLimit(
    authCtx.apiKeyRecord.id,
    authCtx.apiKeyRecord.rateLimit
  );

  // Execute handler with AuthContext provided
  return yield* submitJobHandler.pipe(Effect.provideService(AuthContext, authCtx));
});

/**
 * Handler for GET /api/v1/jobs/:id
 * Returns job status and metadata
 */
const getJobStatusHandler = (jobId: string) =>
  Effect.gen(function* () {
    // Get authenticated context
    const authCtx = yield* AuthContext;
    const apiKeyRecord = authCtx.apiKeyRecord;

    // Find job by ID
    const jobRepo = yield* JobRepository;
    const maybeJob = yield* jobRepo.findById(jobId);

    // Check if job exists
    if (Option.isNone(maybeJob)) {
      return yield* Effect.fail(new JobNotFoundError(jobId));
    }

    const job = maybeJob.value;

    // Check if job belongs to authenticated API key
    if (job.apiKeyId !== apiKeyRecord.id) {
      return yield* Effect.fail(new JobForbiddenError(jobId));
    }

    // Return job status
    const response: JobStatusResponse = {
      id: job.id,
      status: job.status,
      created_at: job.createdAt,
      started_at: job.startedAt,
      completed_at: job.completedAt,
      error: job.error,
    };

    return yield* HttpServerResponse.json(response, { status: 200 });
  });

/**
 * Wrap GET handler with authentication and rate limiting
 */
const authenticatedGetJobHandler = (jobId: string) =>
  Effect.gen(function* () {
    const authMiddleware = yield* AuthMiddleware;
    const rateLimitMiddleware = yield* RateLimitMiddleware;

    // Get Authorization header from request
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authHeader = request.headers["authorization"] ?? null;

    // Authenticate
    const authCtx = yield* authMiddleware.authenticate(authHeader);

    // Check rate limit
    yield* rateLimitMiddleware.checkRateLimit(
      authCtx.apiKeyRecord.id,
      authCtx.apiKeyRecord.rateLimit
    );

    // Execute handler with AuthContext provided
    return yield* getJobStatusHandler(jobId).pipe(
      Effect.provideService(AuthContext, authCtx)
    );
  });

/**
 * Handler for GET /api/v1/jobs/:id/result
 * Returns job result if completed, or error details if failed
 */
const getJobResultHandler = (jobId: string) =>
  Effect.gen(function* () {
    // Get authenticated context
    const authCtx = yield* AuthContext;
    const apiKeyRecord = authCtx.apiKeyRecord;

    // Find job by ID
    const jobRepo = yield* JobRepository;
    const maybeJob = yield* jobRepo.findById(jobId);

    // Check if job exists
    if (Option.isNone(maybeJob)) {
      return yield* Effect.fail(new JobNotFoundError(jobId));
    }

    const job = maybeJob.value;

    // Check if job belongs to authenticated API key
    if (job.apiKeyId !== apiKeyRecord.id) {
      return yield* Effect.fail(new JobForbiddenError(jobId));
    }

    // Check if job is completed
    if (job.status !== JobStatus.COMPLETED) {
      return yield* Effect.fail(new JobNotCompletedError(jobId, job.status));
    }

    // Return result
    const response: JobResultResponse = {
      id: job.id,
      status: job.status,
      result: job.result!,
    };

    return yield* HttpServerResponse.json(response, { status: 200 });
  });

/**
 * Wrap GET result handler with authentication and rate limiting
 */
const authenticatedGetJobResultHandler = (jobId: string) =>
  Effect.gen(function* () {
    const authMiddleware = yield* AuthMiddleware;
    const rateLimitMiddleware = yield* RateLimitMiddleware;

    // Get Authorization header from request
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authHeader = request.headers["authorization"] ?? null;

    // Authenticate
    const authCtx = yield* authMiddleware.authenticate(authHeader);

    // Check rate limit
    yield* rateLimitMiddleware.checkRateLimit(
      authCtx.apiKeyRecord.id,
      authCtx.apiKeyRecord.rateLimit
    );

    // Execute handler with AuthContext provided
    return yield* getJobResultHandler(jobId).pipe(
      Effect.provideService(AuthContext, authCtx)
    );
  });

/**
 * Parse query parameters for list jobs endpoint
 */
const parseListJobsParams = (url: URL) => {
  const statusParam = url.searchParams.get("status");
  const cursorParam = url.searchParams.get("cursor");
  const limitParam = url.searchParams.get("limit");

  // Validate and parse limit
  let limit = LIST_JOBS_LIMITS.DEFAULT_LIMIT as number;
  if (limitParam !== null) {
    const parsed = parseInt(limitParam, 10);
    if (isNaN(parsed) || parsed < 1) {
      return Effect.fail(
        new InvalidQueryParamError("limit must be a positive integer")
      );
    }
    limit = Math.min(parsed, LIST_JOBS_LIMITS.MAX_LIMIT);
  }

  // Validate status if provided
  let status: (typeof JobStatus)[keyof typeof JobStatus] | undefined;
  if (statusParam !== null) {
    if (!VALID_STATUSES.has(statusParam as any)) {
      return Effect.fail(
        new InvalidQueryParamError(
          `Invalid status. Must be one of: ${Array.from(VALID_STATUSES).join(", ")}`
        )
      );
    }
    status = statusParam as (typeof JobStatus)[keyof typeof JobStatus];
  }

  // Cursor is passed through without validation (invalid cursor just returns empty results)
  const cursor = cursorParam ?? undefined;

  return Effect.succeed({ status, cursor, limit });
};

/**
 * Handler for GET /api/v1/jobs
 * Returns paginated list of jobs for the authenticated API key
 */
const listJobsHandler = (url: URL) =>
  Effect.gen(function* () {
    // Get authenticated context
    const authCtx = yield* AuthContext;
    const apiKeyRecord = authCtx.apiKeyRecord;

    // Parse and validate query parameters
    const params = yield* parseListJobsParams(url);

    // Get jobs from repository
    const jobRepo = yield* JobRepository;
    const result = yield* jobRepo.listByApiKeyPaginated({
      apiKeyId: apiKeyRecord.id,
      status: params.status,
      cursor: params.cursor,
      limit: params.limit,
    });

    // Map to response format
    const response: ListJobsResponse = {
      jobs: result.jobs.map((job) => ({
        id: job.id,
        status: job.status,
        created_at: job.createdAt,
        started_at: job.startedAt,
        completed_at: job.completedAt,
      })),
      next_cursor: result.nextCursor,
    };

    return yield* HttpServerResponse.json(response, { status: 200 });
  });

/**
 * Wrap list jobs handler with authentication and rate limiting
 */
const authenticatedListJobsHandler = (url: URL) =>
  Effect.gen(function* () {
    const authMiddleware = yield* AuthMiddleware;
    const rateLimitMiddleware = yield* RateLimitMiddleware;

    // Get Authorization header from request
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authHeader = request.headers["authorization"] ?? null;

    // Authenticate
    const authCtx = yield* authMiddleware.authenticate(authHeader);

    // Check rate limit
    yield* rateLimitMiddleware.checkRateLimit(
      authCtx.apiKeyRecord.id,
      authCtx.apiKeyRecord.rateLimit
    );

    // Execute handler with AuthContext provided
    return yield* listJobsHandler(url).pipe(
      Effect.provideService(AuthContext, authCtx)
    );
  });

/**
 * Error handler for list jobs endpoint - includes InvalidQueryParamError
 */
const handleListJobsErrors = <A>(
  effect: Effect.Effect<
    A,
    | AuthError
    | RateLimitError
    | JobRepositoryError
    | InvalidQueryParamError
    | import("@effect/platform/HttpBody").HttpBodyError,
    any
  >
) =>
  effect.pipe(
    Effect.catchTags({
      AuthError: (e) =>
        HttpServerResponse.json(
          { error: e.message, code: e.code } satisfies ErrorResponse,
          { status: 401 }
        ),
      RateLimitError: (e) =>
        HttpServerResponse.json(
          { error: "Too many requests" } satisfies ErrorResponse,
          {
            status: 429,
            headers: { "Retry-After": String(e.retryAfterSeconds) },
          }
        ),
      JobRepositoryError: (e) =>
        HttpServerResponse.json(
          { error: e.message } satisfies ErrorResponse,
          { status: 500 }
        ),
      InvalidQueryParamError: (e) =>
        HttpServerResponse.json(
          { error: e.message } satisfies ErrorResponse,
          { status: 400 }
        ),
      HttpBodyError: (_e) =>
        HttpServerResponse.json(
          { error: "Internal error" } satisfies ErrorResponse,
          { status: 500 }
        ),
    })
  );

/**
 * Error handler that converts errors to HTTP responses for POST endpoints
 */
const handlePostErrors = <A>(
  effect: Effect.Effect<A, AuthError | RateLimitError | JobRepositoryError | QueueFullError | import("effect/ParseResult").ParseError | import("@effect/platform/HttpBody").HttpBodyError | import("@effect/platform/HttpServerError").RequestError, any>
) =>
  effect.pipe(
    Effect.catchTags({
      AuthError: (e) =>
        HttpServerResponse.json(
          { error: e.message, code: e.code } satisfies ErrorResponse,
          { status: 401 }
        ),
      RateLimitError: (e) =>
        HttpServerResponse.json(
          { error: "Too many requests" } satisfies ErrorResponse,
          {
            status: 429,
            headers: { "Retry-After": String(e.retryAfterSeconds) },
          }
        ),
      QueueFullError: (e) =>
        HttpServerResponse.json(
          { error: e.message } satisfies ErrorResponse,
          { status: 503 }
        ),
      JobRepositoryError: (e) =>
        HttpServerResponse.json(
          { error: e.message } satisfies ErrorResponse,
          { status: 500 }
        ),
      ParseError: (_e) =>
        HttpServerResponse.json(
          { error: "Invalid request body" } satisfies ErrorResponse,
          { status: 400 }
        ),
      HttpBodyError: (_e) =>
        HttpServerResponse.json(
          { error: "Failed to parse request body" } satisfies ErrorResponse,
          { status: 400 }
        ),
      RequestError: (_e) =>
        HttpServerResponse.json(
          { error: "Request error" } satisfies ErrorResponse,
          { status: 400 }
        ),
    })
  );

/**
 * Error handler that converts errors to HTTP responses for GET endpoints
 */
const handleGetErrors = <A>(
  effect: Effect.Effect<A, AuthError | RateLimitError | JobRepositoryError | JobNotFoundError | JobForbiddenError | import("@effect/platform/HttpBody").HttpBodyError, any>
) =>
  effect.pipe(
    Effect.catchTags({
      AuthError: (e) =>
        HttpServerResponse.json(
          { error: e.message, code: e.code } satisfies ErrorResponse,
          { status: 401 }
        ),
      RateLimitError: (e) =>
        HttpServerResponse.json(
          { error: "Too many requests" } satisfies ErrorResponse,
          {
            status: 429,
            headers: { "Retry-After": String(e.retryAfterSeconds) },
          }
        ),
      JobRepositoryError: (e) =>
        HttpServerResponse.json(
          { error: e.message } satisfies ErrorResponse,
          { status: 500 }
        ),
      JobNotFoundError: (e) =>
        HttpServerResponse.json(
          { error: e.message } satisfies ErrorResponse,
          { status: 404 }
        ),
      JobForbiddenError: (e) =>
        HttpServerResponse.json(
          { error: e.message } satisfies ErrorResponse,
          { status: 403 }
        ),
      HttpBodyError: (_e) =>
        HttpServerResponse.json(
          { error: "Internal error" } satisfies ErrorResponse,
          { status: 500 }
        ),
    })
  );

/**
 * Error handler for GET result endpoints - includes JobNotCompletedError
 */
const handleGetResultErrors = <A>(
  effect: Effect.Effect<A, AuthError | RateLimitError | JobRepositoryError | JobNotFoundError | JobForbiddenError | JobNotCompletedError | import("@effect/platform/HttpBody").HttpBodyError, any>
) =>
  effect.pipe(
    Effect.catchTags({
      AuthError: (e) =>
        HttpServerResponse.json(
          { error: e.message, code: e.code } satisfies ErrorResponse,
          { status: 401 }
        ),
      RateLimitError: (e) =>
        HttpServerResponse.json(
          { error: "Too many requests" } satisfies ErrorResponse,
          {
            status: 429,
            headers: { "Retry-After": String(e.retryAfterSeconds) },
          }
        ),
      JobRepositoryError: (e) =>
        HttpServerResponse.json(
          { error: e.message } satisfies ErrorResponse,
          { status: 500 }
        ),
      JobNotFoundError: (e) =>
        HttpServerResponse.json(
          { error: e.message } satisfies ErrorResponse,
          { status: 404 }
        ),
      JobForbiddenError: (e) =>
        HttpServerResponse.json(
          { error: e.message } satisfies ErrorResponse,
          { status: 403 }
        ),
      JobNotCompletedError: (e) =>
        HttpServerResponse.json(
          { error: e.message, status: e.status } satisfies ErrorResponse & { status: string },
          { status: 400 }
        ),
      HttpBodyError: (_e) =>
        HttpServerResponse.json(
          { error: "Internal error" } satisfies ErrorResponse,
          { status: 500 }
        ),
    })
  );

/**
 * Response schema for DELETE /api/v1/jobs/:id
 */
interface CancelJobResponse {
  id: string;
  status: string;
}

/**
 * Check if a status is terminal (cannot be cancelled)
 */
const isTerminalStatus = (status: string): boolean =>
  status === JobStatus.COMPLETED ||
  status === JobStatus.FAILED ||
  status === JobStatus.CANCELLED ||
  status === JobStatus.TIMED_OUT;

/**
 * Handler for DELETE /api/v1/jobs/:id
 * Cancels a job - updates QUEUED to CANCELLED, stops container for RUNNING jobs
 */
const cancelJobHandler = (jobId: string) =>
  Effect.gen(function* () {
    // Get authenticated context
    const authCtx = yield* AuthContext;
    const apiKeyRecord = authCtx.apiKeyRecord;

    // Find job by ID
    const jobRepo = yield* JobRepository;
    const maybeJob = yield* jobRepo.findById(jobId);

    // Check if job exists
    if (Option.isNone(maybeJob)) {
      return yield* Effect.fail(new JobNotFoundError(jobId));
    }

    const job = maybeJob.value;

    // Check if job belongs to authenticated API key
    if (job.apiKeyId !== apiKeyRecord.id) {
      return yield* Effect.fail(new JobForbiddenError(jobId));
    }

    // Check if job is in a terminal state (cannot cancel)
    if (isTerminalStatus(job.status)) {
      return yield* Effect.fail(new JobCannotCancelError(jobId, job.status));
    }

    // Handle based on current status
    if (job.status === JobStatus.RUNNING) {
      // For RUNNING jobs, try to stop the container
      const registry = yield* RunningJobRegistry;
      const maybeContainerId = yield* registry.getContainerId(jobId);

      if (Option.isSome(maybeContainerId)) {
        const dockerService = yield* DockerService;
        // Stop the container - fire and forget, don't fail if container already stopped
        yield* dockerService.stopContainer(maybeContainerId.value, 5).pipe(
          Effect.catchAll(() => Effect.void)
        );
        // Unregister from the running job registry
        yield* registry.unregister(jobId);
      }
    }

    // Update job status to CANCELLED
    yield* jobRepo.updateStatus(jobId, JobStatus.CANCELLED);

    // Return the updated status
    const response: CancelJobResponse = {
      id: jobId,
      status: JobStatus.CANCELLED,
    };

    return yield* HttpServerResponse.json(response, { status: 200 });
  });

/**
 * Wrap cancel job handler with authentication and rate limiting
 */
const authenticatedCancelJobHandler = (jobId: string) =>
  Effect.gen(function* () {
    const authMiddleware = yield* AuthMiddleware;
    const rateLimitMiddleware = yield* RateLimitMiddleware;

    // Get Authorization header from request
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authHeader = request.headers["authorization"] ?? null;

    // Authenticate
    const authCtx = yield* authMiddleware.authenticate(authHeader);

    // Check rate limit
    yield* rateLimitMiddleware.checkRateLimit(
      authCtx.apiKeyRecord.id,
      authCtx.apiKeyRecord.rateLimit
    );

    // Execute handler with AuthContext provided
    return yield* cancelJobHandler(jobId).pipe(
      Effect.provideService(AuthContext, authCtx)
    );
  });

/**
 * Error handler for DELETE endpoints - includes JobCannotCancelError
 */
const handleDeleteErrors = <A>(
  effect: Effect.Effect<
    A,
    | AuthError
    | RateLimitError
    | JobRepositoryError
    | JobNotFoundError
    | JobForbiddenError
    | JobCannotCancelError
    | DockerError
    | import("@effect/platform/HttpBody").HttpBodyError,
    any
  >
) =>
  effect.pipe(
    Effect.catchTags({
      AuthError: (e) =>
        HttpServerResponse.json(
          { error: e.message, code: e.code } satisfies ErrorResponse,
          { status: 401 }
        ),
      RateLimitError: (e) =>
        HttpServerResponse.json(
          { error: "Too many requests" } satisfies ErrorResponse,
          {
            status: 429,
            headers: { "Retry-After": String(e.retryAfterSeconds) },
          }
        ),
      JobRepositoryError: (e) =>
        HttpServerResponse.json(
          { error: e.message } satisfies ErrorResponse,
          { status: 500 }
        ),
      JobNotFoundError: (e) =>
        HttpServerResponse.json(
          { error: e.message } satisfies ErrorResponse,
          { status: 404 }
        ),
      JobForbiddenError: (e) =>
        HttpServerResponse.json(
          { error: e.message } satisfies ErrorResponse,
          { status: 403 }
        ),
      JobCannotCancelError: (e) =>
        HttpServerResponse.json(
          { error: e.message, status: e.status } satisfies ErrorResponse & { status: string },
          { status: 400 }
        ),
      DockerConnectionError: (e) =>
        HttpServerResponse.json(
          { error: e.message } satisfies ErrorResponse,
          { status: 500 }
        ),
      DockerContainerError: (e) =>
        HttpServerResponse.json(
          { error: e.message } satisfies ErrorResponse,
          { status: 500 }
        ),
      DockerApiError: (e) =>
        HttpServerResponse.json(
          { error: e.message } satisfies ErrorResponse,
          { status: 500 }
        ),
      HttpBodyError: (_e) =>
        HttpServerResponse.json(
          { error: "Internal error" } satisfies ErrorResponse,
          { status: 500 }
        ),
    })
  );

/**
 * Jobs router with all job endpoints
 */
export const jobsRouter = HttpRouter.empty.pipe(
  // POST /api/v1/jobs - Submit a new job
  HttpRouter.post("/api/v1/jobs", handlePostErrors(authenticatedHandler)),
  // GET /api/v1/jobs/:id/result - Get job result (must come before :id)
  HttpRouter.get(
    "/api/v1/jobs/:id/result",
    Effect.gen(function* () {
      const routeContext = yield* RouteContext;
      const jobId = routeContext.params.id!;
      return yield* handleGetResultErrors(authenticatedGetJobResultHandler(jobId));
    })
  ),
  // GET /api/v1/jobs/:id - Get job status
  HttpRouter.get(
    "/api/v1/jobs/:id",
    Effect.gen(function* () {
      const routeContext = yield* RouteContext;
      const jobId = routeContext.params.id!;
      return yield* handleGetErrors(authenticatedGetJobHandler(jobId));
    })
  ),
  // GET /api/v1/jobs - List jobs with pagination and filtering
  HttpRouter.get(
    "/api/v1/jobs",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const url = new URL(request.url, "http://localhost");
      return yield* handleListJobsErrors(authenticatedListJobsHandler(url));
    })
  ),
  // DELETE /api/v1/jobs/:id - Cancel a job
  HttpRouter.del(
    "/api/v1/jobs/:id",
    Effect.gen(function* () {
      const routeContext = yield* RouteContext;
      const jobId = routeContext.params.id!;
      return yield* handleDeleteErrors(authenticatedCancelJobHandler(jobId));
    })
  )
);
