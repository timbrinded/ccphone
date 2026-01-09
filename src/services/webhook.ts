import { Context, Effect, Layer, Schedule, Duration } from "effect";
import type { JobRecord } from "../db/schema";
import { JobStatus } from "../schemas/job";

/**
 * Error types for webhook operations
 */
export class WebhookError {
  readonly _tag = "WebhookError";
  constructor(
    readonly message: string,
    readonly url: string,
    readonly cause?: unknown
  ) {}
}

/**
 * Webhook payload sent to callback URLs
 */
export interface WebhookPayload {
  readonly job_id: string;
  readonly status: string;
  readonly result?: string | null;
  readonly error?: string | null;
  readonly completed_at: number;
}

/**
 * Webhook delivery result
 */
export interface WebhookDeliveryResult {
  readonly delivered: boolean;
  readonly attempts: number;
  readonly lastError?: string;
}

/**
 * WebhookService interface
 * Delivers completion notifications to callback URLs with retry logic
 */
export interface WebhookServiceInterface {
  /**
   * Send webhook notification for a completed job.
   * Only sends if the job has a callback_url configured.
   * Retries up to 3 times with exponential backoff on failure.
   * Returns delivery result (fire-and-forget in practice).
   */
  readonly notifyJobCompletion: (
    job: JobRecord
  ) => Effect.Effect<WebhookDeliveryResult, never>;
}

/**
 * Service tag for dependency injection
 */
export class WebhookService extends Context.Tag("WebhookService")<
  WebhookService,
  WebhookServiceInterface
>() {}

/**
 * Maximum retry attempts for webhook delivery
 */
export const WEBHOOK_MAX_RETRIES = 3;

/**
 * Base delay between retries (doubles each retry)
 */
export const WEBHOOK_RETRY_BASE_DELAY_MS = 1000;

/**
 * Build the webhook payload from a job record
 */
const buildPayload = (job: JobRecord): WebhookPayload => {
  const payload: WebhookPayload = {
    job_id: job.id,
    status: job.status,
    completed_at: job.completedAt ?? Date.now(),
  };

  // Include result for completed jobs
  if (job.status === JobStatus.COMPLETED && job.result !== null) {
    return { ...payload, result: job.result };
  }

  // Include error for failed/timed_out jobs
  if (
    (job.status === JobStatus.FAILED || job.status === JobStatus.TIMED_OUT) &&
    job.error !== null
  ) {
    return { ...payload, error: job.error };
  }

  return payload;
};

/**
 * Send a single webhook request (no retry)
 */
const sendWebhook = (
  url: string,
  payload: WebhookPayload
): Effect.Effect<void, WebhookError> =>
  Effect.tryPromise({
    try: async () => {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "CCPhone-Webhook/1.0",
        },
        body: JSON.stringify(payload),
      });

      // Consider 2xx and 3xx as success
      if (!response.ok) {
        throw new Error(
          `Webhook returned status ${response.status}: ${response.statusText}`
        );
      }
    },
    catch: (error) =>
      new WebhookError(
        error instanceof Error ? error.message : "Unknown error",
        url,
        error
      ),
  });

/**
 * Live implementation of WebhookService
 */
export const WebhookServiceLive = Layer.succeed(
  WebhookService,
  WebhookService.of({
    notifyJobCompletion: (job: JobRecord) => {
      // No callback URL - nothing to do
      if (!job.callbackUrl) {
        return Effect.succeed({
          delivered: false,
          attempts: 0,
        } as WebhookDeliveryResult);
      }

      const url = job.callbackUrl;
      const payload = buildPayload(job);

      // Retry with exponential backoff: 1s, 2s, 4s
      const retryPolicy = Schedule.exponential(
        Duration.millis(WEBHOOK_RETRY_BASE_DELAY_MS)
      ).pipe(Schedule.intersect(Schedule.recurs(WEBHOOK_MAX_RETRIES - 1)));

      // Track attempt count
      let attemptCount = 0;
      let lastErrorMessage: string | undefined;

      const withRetry = sendWebhook(url, payload).pipe(
        Effect.tap(() => {
          attemptCount++;
        }),
        Effect.tapError((e) => {
          attemptCount++;
          lastErrorMessage = e.message;
          return Effect.void;
        }),
        Effect.retry(retryPolicy),
        Effect.map(
          (): WebhookDeliveryResult => ({
            delivered: true,
            attempts: attemptCount,
          })
        ),
        Effect.catchAll(
          (): Effect.Effect<WebhookDeliveryResult> =>
            Effect.succeed({
              delivered: false,
              attempts: attemptCount,
              lastError: lastErrorMessage,
            })
        )
      );

      return withRetry;
    },
  })
);
