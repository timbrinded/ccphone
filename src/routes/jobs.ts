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

  // Create job via repository
  const jobRepo = yield* JobRepository;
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
 * Error handler that converts errors to HTTP responses for POST endpoints
 */
const handlePostErrors = <A>(
  effect: Effect.Effect<A, AuthError | RateLimitError | JobRepositoryError | import("effect/ParseResult").ParseError | import("@effect/platform/HttpBody").HttpBodyError | import("@effect/platform/HttpServerError").RequestError, any>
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
 * Jobs router with POST /api/v1/jobs and GET /api/v1/jobs/:id endpoints
 */
export const jobsRouter = HttpRouter.empty.pipe(
  HttpRouter.post("/api/v1/jobs", handlePostErrors(authenticatedHandler)),
  HttpRouter.get(
    "/api/v1/jobs/:id",
    Effect.gen(function* () {
      const routeContext = yield* RouteContext;
      const jobId = routeContext.params.id!;
      return yield* handleGetErrors(authenticatedGetJobHandler(jobId));
    })
  )
);
