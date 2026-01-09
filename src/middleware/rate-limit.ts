import { Context, Effect, Layer } from "effect";
import { RateLimiter, type ConsumeResult } from "../services/rate-limiter";

/**
 * Error type for rate limiting operations
 */
export class RateLimitError {
  readonly _tag = "RateLimitError";
  constructor(
    /** Seconds until the client can retry */
    readonly retryAfterSeconds: number
  ) {}
}

/**
 * Rate limit middleware service interface
 */
export interface RateLimitMiddlewareInterface {
  /**
   * Check if a request is allowed under the rate limit.
   * Returns RateLimitError with Retry-After value if rate limited.
   *
   * @param keyId - The API key's UUID
   * @param rateLimit - The key's configured rate limit (requests per minute)
   */
  readonly checkRateLimit: (
    keyId: string,
    rateLimit: number
  ) => Effect.Effect<ConsumeResult, RateLimitError>;
}

/**
 * Service tag for dependency injection
 */
export class RateLimitMiddleware extends Context.Tag("RateLimitMiddleware")<
  RateLimitMiddleware,
  RateLimitMiddlewareInterface
>() {}

/**
 * Live implementation of RateLimitMiddleware
 * Composes with AuthMiddleware - should be called after authentication
 */
export const RateLimitMiddlewareLive = Layer.effect(
  RateLimitMiddleware,
  Effect.gen(function* () {
    const rateLimiter = yield* RateLimiter;

    return {
      checkRateLimit: (keyId: string, rateLimit: number) =>
        Effect.gen(function* () {
          const result = yield* rateLimiter.tryConsume(keyId, rateLimit);

          if (!result.allowed) {
            return yield* Effect.fail(
              new RateLimitError(result.retryAfterSeconds)
            );
          }

          return result;
        }),
    };
  })
);
