import { Context, Effect, Layer, Ref } from "effect";

/**
 * Token bucket state for a single API key
 */
interface TokenBucket {
  /** Current number of tokens available */
  readonly tokens: number;
  /** Maximum tokens (rate limit from api_keys table) */
  readonly maxTokens: number;
  /** Last refill timestamp in milliseconds */
  readonly lastRefillAt: number;
}

/**
 * Map of API key ID to its token bucket state
 */
type BucketMap = Map<string, TokenBucket>;

/**
 * Result of attempting to consume a token
 */
export interface ConsumeResult {
  /** Whether the token was consumed successfully */
  readonly allowed: boolean;
  /** Seconds until next token is available (for Retry-After header) */
  readonly retryAfterSeconds: number;
  /** Current remaining tokens after this request */
  readonly remainingTokens: number;
}

/**
 * RateLimiter service interface
 * Implements token bucket algorithm for per-API-key rate limiting
 */
export interface RateLimiterInterface {
  /**
   * Try to consume a token for the given API key.
   * Returns whether the request is allowed and retry info if not.
   *
   * @param keyId - The API key's UUID
   * @param rateLimit - The key's configured rate limit (requests per minute)
   */
  readonly tryConsume: (
    keyId: string,
    rateLimit: number
  ) => Effect.Effect<ConsumeResult>;

  /**
   * Get the number of available tokens for a key without consuming.
   * Returns 0 if key has no bucket yet.
   */
  readonly availableTokens: (keyId: string) => Effect.Effect<number>;
}

/**
 * Service tag for dependency injection
 */
export class RateLimiter extends Context.Tag("RateLimiter")<
  RateLimiter,
  RateLimiterInterface
>() {}

/**
 * Calculate refill amount based on elapsed time.
 * Tokens refill at a rate of (rateLimit / 60) per second.
 */
const calculateRefill = (
  bucket: TokenBucket,
  nowMs: number
): TokenBucket => {
  const elapsedMs = nowMs - bucket.lastRefillAt;
  const elapsedSeconds = elapsedMs / 1000;

  // Refill rate: rateLimit tokens per 60 seconds = rateLimit/60 per second
  const refillRate = bucket.maxTokens / 60;
  const tokensToAdd = elapsedSeconds * refillRate;

  const newTokens = Math.min(bucket.maxTokens, bucket.tokens + tokensToAdd);

  return {
    tokens: newTokens,
    maxTokens: bucket.maxTokens,
    lastRefillAt: nowMs,
  };
};

/**
 * Live implementation of RateLimiter using Effect.Ref for state management
 */
export const RateLimiterLive = Layer.effect(
  RateLimiter,
  Effect.gen(function* () {
    // Initialize empty bucket map in a Ref for thread-safe mutations
    const bucketsRef = yield* Ref.make<BucketMap>(new Map());

    return {
      tryConsume: (keyId: string, rateLimit: number) =>
        Effect.gen(function* () {
          const nowMs = Date.now();

          // Atomically update bucket and return result
          return yield* Ref.modify(bucketsRef, (buckets) => {
            // Get or create bucket for this key
            let bucket = buckets.get(keyId);

            if (!bucket) {
              // New key - start with full bucket
              bucket = {
                tokens: rateLimit,
                maxTokens: rateLimit,
                lastRefillAt: nowMs,
              };
            } else {
              // Existing key - refill based on elapsed time
              bucket = calculateRefill(bucket, nowMs);
            }

            // Try to consume a token
            if (bucket.tokens >= 1) {
              // Success - consume token
              const newBucket: TokenBucket = {
                tokens: bucket.tokens - 1,
                maxTokens: bucket.maxTokens,
                lastRefillAt: bucket.lastRefillAt,
              };

              const newBuckets = new Map(buckets);
              newBuckets.set(keyId, newBucket);

              const result: ConsumeResult = {
                allowed: true,
                retryAfterSeconds: 0,
                remainingTokens: newBucket.tokens,
              };

              return [result, newBuckets];
            } else {
              // Rate limited - calculate retry after
              // Time until 1 token: 60 / rateLimit seconds
              const secondsPerToken = 60 / rateLimit;
              const retryAfterSeconds = Math.ceil(secondsPerToken);

              // Update bucket state even if we didn't consume (for refill tracking)
              const newBuckets = new Map(buckets);
              newBuckets.set(keyId, bucket);

              const result: ConsumeResult = {
                allowed: false,
                retryAfterSeconds,
                remainingTokens: 0,
              };

              return [result, newBuckets];
            }
          });
        }),

      availableTokens: (keyId: string) =>
        Effect.gen(function* () {
          const buckets = yield* Ref.get(bucketsRef);
          const bucket = buckets.get(keyId);

          if (!bucket) {
            return 0;
          }

          // Refill to get current count
          const refilled = calculateRefill(bucket, Date.now());
          return Math.floor(refilled.tokens);
        }),
    };
  })
);
