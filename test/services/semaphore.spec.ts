import { describe, expect, it } from "bun:test";
import { Effect, Layer, Fiber, Deferred, Duration } from "effect";
import {
  ConcurrencySemaphore,
  ConcurrencySemaphoreLive,
} from "../../src/services/semaphore";
import { AppConfig, type AppConfigShape } from "../../src/config";

describe("ConcurrencySemaphore", () => {
  // Helper to create test layer with custom config
  const createTestLayer = (maxConcurrency: number) => {
    const testConfig: AppConfigShape = {
      dbPath: "./test.db",
      maxConcurrency,
      jobTimeoutSeconds: 300,
      apiKeyHashRounds: 3,
      port: 3000,
      corsOrigins: "*",
      maxQueueDepth: 1000,
      maxResultSize: 10 * 1024 * 1024,
      resultRetentionDays: 7,
    };

    const TestConfigLayer = Layer.succeed(AppConfig, testConfig);
    return ConcurrencySemaphoreLive.pipe(Layer.provide(TestConfigLayer));
  };

  describe("acquire and release", () => {
    it("acquire 5 times succeeds with MAX_CONCURRENCY=5", async () => {
      const maxConcurrency = 5;
      const testLayer = createTestLayer(maxConcurrency);

      const program = Effect.gen(function* () {
        const semaphore = yield* ConcurrencySemaphore;

        // Acquire all 5 permits - should all succeed immediately
        for (let i = 0; i < maxConcurrency; i++) {
          yield* semaphore.acquire;
        }

        // Check we have 0 permits left
        const available = yield* semaphore.availablePermits;
        return available;
      });

      const available = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(available).toBe(0);
    });

    it("6th acquire blocks until release when MAX_CONCURRENCY=5", async () => {
      const maxConcurrency = 5;
      const testLayer = createTestLayer(maxConcurrency);

      const program = Effect.gen(function* () {
        const semaphore = yield* ConcurrencySemaphore;

        // Create a deferred to track if the 6th acquire completed
        const acquireCompleted = yield* Deferred.make<void>();

        // Acquire all 5 permits
        for (let i = 0; i < maxConcurrency; i++) {
          yield* semaphore.acquire;
        }

        // Check permits are exhausted
        const beforeRelease = yield* semaphore.availablePermits;

        // Start the 6th acquire in a fiber (will block)
        const fiber = yield* Effect.fork(
          Effect.gen(function* () {
            yield* semaphore.acquire;
            yield* Deferred.succeed(acquireCompleted, undefined);
          })
        );

        // Give fiber a moment to attempt acquisition
        yield* Effect.sleep(Duration.millis(50));

        // Check if acquire completed (it shouldn't have)
        const completedBeforeRelease = yield* Deferred.poll(acquireCompleted);

        // Release one permit
        yield* semaphore.release;

        // Wait for the fiber to complete
        yield* Fiber.join(fiber);

        // Now it should be complete
        const completedAfterRelease = yield* Deferred.poll(acquireCompleted);

        return {
          beforeRelease,
          completedBeforeRelease,
          completedAfterRelease,
        };
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(result.beforeRelease).toBe(0);
      expect(result.completedBeforeRelease._tag).toBe("None");
      expect(result.completedAfterRelease._tag).toBe("Some");
    });

    it("availablePermits returns correct count", async () => {
      const maxConcurrency = 5;
      const testLayer = createTestLayer(maxConcurrency);

      const program = Effect.gen(function* () {
        const semaphore = yield* ConcurrencySemaphore;

        const initial = yield* semaphore.availablePermits;

        yield* semaphore.acquire;
        const afterOne = yield* semaphore.availablePermits;

        yield* semaphore.acquire;
        const afterTwo = yield* semaphore.availablePermits;

        yield* semaphore.release;
        const afterRelease = yield* semaphore.availablePermits;

        return { initial, afterOne, afterTwo, afterRelease };
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(result.initial).toBe(5);
      expect(result.afterOne).toBe(4);
      expect(result.afterTwo).toBe(3);
      expect(result.afterRelease).toBe(4);
    });
  });

  describe("withPermit", () => {
    it("automatically acquires and releases permit", async () => {
      const maxConcurrency = 3;
      const testLayer = createTestLayer(maxConcurrency);

      const program = Effect.gen(function* () {
        const semaphore = yield* ConcurrencySemaphore;

        const before = yield* semaphore.availablePermits;

        // This should acquire, run, then release
        const result = yield* semaphore.withPermit(
          Effect.gen(function* () {
            // Inside, we should have one less permit
            const during = yield* semaphore.availablePermits;
            return { during, value: "done" };
          })
        );

        const after = yield* semaphore.availablePermits;

        return { before, result, after };
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(result.before).toBe(3);
      expect(result.result.during).toBe(2);
      expect(result.result.value).toBe("done");
      expect(result.after).toBe(3);
    });

    it("releases permit even on failure", async () => {
      const maxConcurrency = 2;
      const testLayer = createTestLayer(maxConcurrency);

      const program = Effect.gen(function* () {
        const semaphore = yield* ConcurrencySemaphore;

        const before = yield* semaphore.availablePermits;

        // This should acquire, fail, then release
        const attemptResult = yield* semaphore
          .withPermit(Effect.fail("intentional error" as const))
          .pipe(Effect.either);

        const after = yield* semaphore.availablePermits;

        return { before, attemptResult, after };
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(result.before).toBe(2);
      expect(result.attemptResult._tag).toBe("Left");
      expect(result.after).toBe(2); // Permit was released despite failure
    });

    it("allows concurrent executions up to limit", async () => {
      const maxConcurrency = 3;
      const testLayer = createTestLayer(maxConcurrency);

      const program = Effect.gen(function* () {
        const semaphore = yield* ConcurrencySemaphore;

        // Track concurrent executions
        let maxConcurrent = 0;
        let currentConcurrent = 0;

        const task = Effect.gen(function* () {
          currentConcurrent++;
          if (currentConcurrent > maxConcurrent) {
            maxConcurrent = currentConcurrent;
          }
          yield* Effect.sleep(Duration.millis(50));
          currentConcurrent--;
          return "done";
        });

        // Run 6 tasks with semaphore - should only allow 3 at a time
        const results = yield* Effect.all(
          Array.from({ length: 6 }, () => semaphore.withPermit(task)),
          { concurrency: "unbounded" }
        );

        return { maxConcurrent, results };
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      // Should never exceed maxConcurrency
      expect(result.maxConcurrent).toBeLessThanOrEqual(maxConcurrency);
      expect(result.maxConcurrent).toBe(maxConcurrency);
      expect(result.results).toHaveLength(6);
      result.results.forEach((r) => expect(r).toBe("done"));
    });
  });

  describe("configuration", () => {
    it("uses maxConcurrency from AppConfig", async () => {
      const customConcurrency = 10;
      const testLayer = createTestLayer(customConcurrency);

      const program = Effect.gen(function* () {
        const semaphore = yield* ConcurrencySemaphore;
        return yield* semaphore.availablePermits;
      });

      const permits = await Effect.runPromise(
        program.pipe(Effect.provide(testLayer))
      );

      expect(permits).toBe(customConcurrency);
    });

    it("different concurrency values work correctly", async () => {
      // Test with 1 (sequential execution)
      const singleLayer = createTestLayer(1);

      const program = Effect.gen(function* () {
        const semaphore = yield* ConcurrencySemaphore;
        const initial = yield* semaphore.availablePermits;
        yield* semaphore.acquire;
        const afterAcquire = yield* semaphore.availablePermits;
        return { initial, afterAcquire };
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(singleLayer))
      );

      expect(result.initial).toBe(1);
      expect(result.afterAcquire).toBe(0);
    });
  });
});
