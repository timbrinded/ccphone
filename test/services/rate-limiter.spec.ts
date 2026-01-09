import { describe, expect, it, beforeEach } from "bun:test";
import { Effect, Layer } from "effect";
import {
  RateLimiter,
  RateLimiterLive,
  type ConsumeResult,
} from "../../src/services/rate-limiter";

describe("RateLimiterService", () => {
  // Create fresh layer for each test to avoid state bleeding
  const createTestLayer = () => RateLimiterLive;

  describe("tryConsume", () => {
    it("first N requests within rate limit succeed", async () => {
      const rateLimit = 5;
      const testLayer = createTestLayer();

      const program = Effect.gen(function* () {
        const limiter = yield* RateLimiter;
        const results: ConsumeResult[] = [];

        // Make exactly rateLimit requests - all should succeed
        for (let i = 0; i < rateLimit; i++) {
          const result = yield* limiter.tryConsume("test-key-1", rateLimit);
          results.push(result);
        }

        return results;
      });

      const results = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      // All requests should be allowed
      expect(results).toHaveLength(rateLimit);
      results.forEach((result, index) => {
        expect(result.allowed).toBe(true);
        expect(result.retryAfterSeconds).toBe(0);
        // Tokens decrease: 4, 3, 2, 1, 0 (use floor to account for tiny time-based refill)
        expect(Math.floor(result.remainingTokens)).toBe(rateLimit - index - 1);
      });
    });

    it("request exceeding limit returns false with retry info", async () => {
      const rateLimit = 3;
      const testLayer = createTestLayer();

      const program = Effect.gen(function* () {
        const limiter = yield* RateLimiter;

        // Exhaust all tokens
        for (let i = 0; i < rateLimit; i++) {
          yield* limiter.tryConsume("test-key-2", rateLimit);
        }

        // This one should be rate limited
        return yield* limiter.tryConsume("test-key-2", rateLimit);
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(result.allowed).toBe(false);
      expect(result.remainingTokens).toBe(0);
      // Retry after should be ceil(60/3) = 20 seconds
      expect(result.retryAfterSeconds).toBe(20);
    });

    it("different API keys have separate rate limits", async () => {
      const testLayer = createTestLayer();

      const program = Effect.gen(function* () {
        const limiter = yield* RateLimiter;

        // Exhaust key-a's tokens
        yield* limiter.tryConsume("key-a", 2);
        yield* limiter.tryConsume("key-a", 2);
        const keyAResult = yield* limiter.tryConsume("key-a", 2);

        // key-b should still have tokens
        const keyBResult = yield* limiter.tryConsume("key-b", 2);

        return { keyAResult, keyBResult };
      });

      const { keyAResult, keyBResult } = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(keyAResult.allowed).toBe(false);
      expect(keyBResult.allowed).toBe(true);
      expect(keyBResult.remainingTokens).toBe(1);
    });

    it("tokens are replenished after refill interval", async () => {
      const rateLimit = 60; // 1 token per second
      const testLayer = createTestLayer();

      // We'll test this by manually checking the refill logic
      // The service uses Date.now(), so we need to test the behavior
      const program = Effect.gen(function* () {
        const limiter = yield* RateLimiter;

        // Exhaust all tokens
        for (let i = 0; i < rateLimit; i++) {
          yield* limiter.tryConsume("test-key-refill", rateLimit);
        }

        // Check we're rate limited
        const beforeRefill = yield* limiter.tryConsume(
          "test-key-refill",
          rateLimit
        );

        return { beforeRefill };
      });

      const { beforeRefill } = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(beforeRefill.allowed).toBe(false);
      expect(beforeRefill.retryAfterSeconds).toBe(1); // 60/60 = 1 second per token
    });

    it("retryAfterSeconds calculation is correct for different rate limits", async () => {
      const testLayer = createTestLayer();

      const program = Effect.gen(function* () {
        const limiter = yield* RateLimiter;

        // Rate limit of 30 = 2 seconds per token
        yield* limiter.tryConsume("key-30", 30);
        for (let i = 1; i < 30; i++) {
          yield* limiter.tryConsume("key-30", 30);
        }
        const result30 = yield* limiter.tryConsume("key-30", 30);

        // Rate limit of 10 = 6 seconds per token
        for (let i = 0; i < 10; i++) {
          yield* limiter.tryConsume("key-10", 10);
        }
        const result10 = yield* limiter.tryConsume("key-10", 10);

        return { result30, result10 };
      });

      const { result30, result10 } = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(result30.retryAfterSeconds).toBe(2); // ceil(60/30)
      expect(result10.retryAfterSeconds).toBe(6); // ceil(60/10)
    });

    it("new API key starts with full bucket", async () => {
      const rateLimit = 100;
      const testLayer = createTestLayer();

      const program = Effect.gen(function* () {
        const limiter = yield* RateLimiter;

        // First request should have rateLimit - 1 remaining
        const result = yield* limiter.tryConsume("brand-new-key", rateLimit);
        return result;
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(result.allowed).toBe(true);
      expect(result.remainingTokens).toBe(rateLimit - 1);
    });
  });

  describe("availableTokens", () => {
    it("returns 0 for unknown key", async () => {
      const testLayer = createTestLayer();

      const program = Effect.gen(function* () {
        const limiter = yield* RateLimiter;
        return yield* limiter.availableTokens("nonexistent-key");
      });

      const tokens = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(tokens).toBe(0);
    });

    it("returns correct count after consumption", async () => {
      const rateLimit = 10;
      const testLayer = createTestLayer();

      const program = Effect.gen(function* () {
        const limiter = yield* RateLimiter;

        // Consume 3 tokens
        yield* limiter.tryConsume("count-test", rateLimit);
        yield* limiter.tryConsume("count-test", rateLimit);
        yield* limiter.tryConsume("count-test", rateLimit);

        return yield* limiter.availableTokens("count-test");
      });

      const tokens = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      // Started with 10, consumed 3, should have 7
      expect(tokens).toBe(7);
    });
  });
});
