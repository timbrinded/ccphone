import { describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import {
  RateLimitMiddleware,
  RateLimitMiddlewareLive,
  RateLimitError,
} from "../../src/middleware/rate-limit";
import { RateLimiterLive } from "../../src/services/rate-limiter";

describe("RateLimitMiddleware", () => {
  // Compose layers: RateLimitMiddleware depends on RateLimiter
  const createTestLayer = () =>
    RateLimitMiddlewareLive.pipe(Layer.provide(RateLimiterLive));

  describe("checkRateLimit", () => {
    it("allows requests within rate limit", async () => {
      const rateLimit = 5;
      const testLayer = createTestLayer();

      const program = Effect.gen(function* () {
        const middleware = yield* RateLimitMiddleware;

        // First request should be allowed
        const result = yield* middleware.checkRateLimit("key-1", rateLimit);
        return result;
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(result.allowed).toBe(true);
      expect(result.remainingTokens).toBe(rateLimit - 1);
    });

    it("returns RateLimitError with retryAfterSeconds when rate limit exceeded", async () => {
      const rateLimit = 3;
      const testLayer = createTestLayer();

      const program = Effect.gen(function* () {
        const middleware = yield* RateLimitMiddleware;

        // Exhaust all tokens
        for (let i = 0; i < rateLimit; i++) {
          yield* middleware.checkRateLimit("key-2", rateLimit);
        }

        // This should fail with RateLimitError
        return yield* middleware.checkRateLimit("key-2", rateLimit);
      });

      const result = await Effect.runPromiseExit(
        program.pipe(Effect.provide(testLayer))
      );

      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        const error = result.cause;
        // Extract the actual error from the Cause
        if (error._tag === "Fail") {
          expect(error.error).toBeInstanceOf(RateLimitError);
          expect((error.error as RateLimitError).retryAfterSeconds).toBe(20); // ceil(60/3)
        }
      }
    });

    it("retryAfterSeconds is correct for Retry-After header", async () => {
      const rateLimit = 60; // 1 token per second
      const testLayer = createTestLayer();

      const program = Effect.gen(function* () {
        const middleware = yield* RateLimitMiddleware;

        // Exhaust all tokens
        for (let i = 0; i < rateLimit; i++) {
          yield* middleware.checkRateLimit("key-3", rateLimit);
        }

        // Try one more - should fail
        return yield* Effect.either(
          middleware.checkRateLimit("key-3", rateLimit)
        );
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(result._tag).toBe("Left");
      if (result._tag === "Left") {
        expect(result.left).toBeInstanceOf(RateLimitError);
        // 60 requests/min = 1 token/sec = 1 second retry
        expect(result.left.retryAfterSeconds).toBe(1);
      }
    });

    it("different API keys are rate limited independently", async () => {
      const rateLimit = 2;
      const testLayer = createTestLayer();

      const program = Effect.gen(function* () {
        const middleware = yield* RateLimitMiddleware;

        // Exhaust key-a
        yield* middleware.checkRateLimit("key-a", rateLimit);
        yield* middleware.checkRateLimit("key-a", rateLimit);

        // key-a should now be rate limited
        const keyAResult = yield* Effect.either(
          middleware.checkRateLimit("key-a", rateLimit)
        );

        // key-b should still be allowed
        const keyBResult = yield* middleware.checkRateLimit("key-b", rateLimit);

        return { keyAResult, keyBResult };
      });

      const { keyAResult, keyBResult } = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      // key-a should fail
      expect(keyAResult._tag).toBe("Left");
      if (keyAResult._tag === "Left") {
        expect(keyAResult.left).toBeInstanceOf(RateLimitError);
      }

      // key-b should succeed
      expect(keyBResult.allowed).toBe(true);
      expect(keyBResult.remainingTokens).toBe(rateLimit - 1);
    });

    it("RateLimitError has correct _tag for identification", async () => {
      const rateLimit = 1;
      const testLayer = createTestLayer();

      const program = Effect.gen(function* () {
        const middleware = yield* RateLimitMiddleware;

        // Use the single token
        yield* middleware.checkRateLimit("key-tag", rateLimit);

        // This should fail
        return yield* Effect.either(
          middleware.checkRateLimit("key-tag", rateLimit)
        );
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(result._tag).toBe("Left");
      if (result._tag === "Left") {
        expect(result.left._tag).toBe("RateLimitError");
      }
    });
  });
});
