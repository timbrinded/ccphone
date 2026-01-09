import {
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "@effect/platform";
import { Effect, Schema } from "effect";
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
 * Error response format
 */
interface ErrorResponse {
  error: string;
  code?: string;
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
 * Error handler that converts errors to HTTP responses
 */
const handleErrors = <A>(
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
 * Jobs router with POST /api/v1/jobs endpoint
 */
export const jobsRouter = HttpRouter.empty.pipe(
  HttpRouter.post("/api/v1/jobs", handleErrors(authenticatedHandler))
);
