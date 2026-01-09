import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import { Effect, Layer, Deferred, Fiber, Duration } from "effect";
import {
  ShutdownService,
  ShutdownServiceLive,
  makeShutdownServiceLive,
  SHUTDOWN_DEFAULTS,
} from "../../src/services/shutdown";
import {
  RunningJobRegistry,
  RunningJobRegistryLive,
} from "../../src/services/running-job-registry";

describe("ShutdownService", () => {
  // Create test layer with running job registry dependency
  // Include both services for tests that need to access both
  const TestLayer = Layer.merge(
    ShutdownServiceLive.pipe(Layer.provide(RunningJobRegistryLive)),
    RunningJobRegistryLive
  );

  describe("isShuttingDown", () => {
    it("returns false initially", async () => {
      const program = Effect.gen(function* () {
        const shutdown = yield* ShutdownService;
        return yield* shutdown.isShuttingDown();
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(TestLayer))
      );

      expect(result).toBe(false);
    });

    it("returns true after initiateShutdown is called", async () => {
      const program = Effect.gen(function* () {
        const shutdown = yield* ShutdownService;

        // Initially not shutting down
        const before = yield* shutdown.isShuttingDown();

        // Initiate shutdown
        yield* shutdown.initiateShutdown();

        // Now shutting down
        const after = yield* shutdown.isShuttingDown();

        return { before, after };
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(TestLayer))
      );

      expect(result.before).toBe(false);
      expect(result.after).toBe(true);
    });
  });

  describe("initiateShutdown", () => {
    it("drains running jobs before completing", async () => {
      const program = Effect.gen(function* () {
        const shutdown = yield* ShutdownService;
        const registry = yield* RunningJobRegistry;

        // Register a "running" job
        yield* registry.register("job-1", "container-1");

        // Fork the shutdown
        const shutdownFiber = yield* Effect.fork(shutdown.initiateShutdown());

        // Give it a moment to start
        yield* Effect.sleep(Duration.millis(50));

        // Verify still draining
        const stillShuttingDown = yield* shutdown.isShuttingDown();

        // Simulate job completion by unregistering
        yield* registry.unregister("job-1");

        // Wait for shutdown to complete
        yield* Fiber.join(shutdownFiber);

        return { stillShuttingDown };
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(TestLayer))
      );

      expect(result.stillShuttingDown).toBe(true);
    });

    it("completes immediately when no running jobs", async () => {
      const program = Effect.gen(function* () {
        const shutdown = yield* ShutdownService;

        // Start and complete shutdown
        yield* shutdown.initiateShutdown();

        // Should complete without hanging
        const isShuttingDown = yield* shutdown.isShuttingDown();

        return { isShuttingDown };
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(TestLayer))
      );

      expect(result.isShuttingDown).toBe(true);
    });

    it("ignores duplicate shutdown calls", async () => {
      const program = Effect.gen(function* () {
        const shutdown = yield* ShutdownService;

        // First call
        yield* shutdown.initiateShutdown();

        // Second call should be a no-op (logged but not block)
        yield* shutdown.initiateShutdown();

        return yield* shutdown.isShuttingDown();
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(TestLayer))
      );

      expect(result).toBe(true);
    });
  });

  describe("getRunningJobCount", () => {
    it("returns 0 when no jobs are running", async () => {
      const program = Effect.gen(function* () {
        const shutdown = yield* ShutdownService;
        return yield* shutdown.getRunningJobCount();
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(TestLayer))
      );

      expect(result).toBe(0);
    });

    it("returns correct count of running jobs", async () => {
      const program = Effect.gen(function* () {
        const shutdown = yield* ShutdownService;
        const registry = yield* RunningJobRegistry;

        // Register some jobs
        yield* registry.register("job-1", "container-1");
        yield* registry.register("job-2", "container-2");
        yield* registry.register("job-3", "container-3");

        return yield* shutdown.getRunningJobCount();
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(TestLayer))
      );

      expect(result).toBe(3);
    });
  });

  describe("awaitShutdown", () => {
    it("blocks until shutdown is initiated and complete", async () => {
      const program = Effect.gen(function* () {
        const shutdown = yield* ShutdownService;

        // Create a deferred to track completion order
        const awaitStarted = yield* Deferred.make<void>();

        // Fork awaitShutdown
        const awaitFiber = yield* Effect.fork(
          Effect.gen(function* () {
            yield* Deferred.succeed(awaitStarted, undefined);
            yield* shutdown.awaitShutdown();
            return "completed";
          })
        );

        // Wait for await to start
        yield* Deferred.await(awaitStarted);

        // Give a moment for awaitShutdown to block
        yield* Effect.sleep(Duration.millis(10));

        // Poll the fiber - should still be running
        const pollBefore = yield* Fiber.poll(awaitFiber);

        // Initiate shutdown
        yield* shutdown.initiateShutdown();

        // Now fiber should complete
        const result = yield* Fiber.join(awaitFiber);

        return { pollBeforeWasNone: pollBefore._tag === "None", result };
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(TestLayer))
      );

      expect(result.pollBeforeWasNone).toBe(true);
      expect(result.result).toBe("completed");
    });
  });

  describe("drain timeout", () => {
    it("times out if jobs don't drain within timeout period", async () => {
      // Create service with very short timeout for testing
      const ShortTimeoutLayer = Layer.merge(
        makeShutdownServiceLive({
          drainTimeoutSeconds: 1,
        }).pipe(Layer.provide(RunningJobRegistryLive)),
        RunningJobRegistryLive
      );

      const program = Effect.gen(function* () {
        const shutdown = yield* ShutdownService;
        const registry = yield* RunningJobRegistry;

        // Register a job that never completes
        yield* registry.register("stuck-job", "container-stuck");

        const start = Date.now();

        // Initiate shutdown - should timeout after 1 second
        yield* shutdown.initiateShutdown();

        const elapsed = Date.now() - start;

        // Should have timed out (within reasonable margin)
        return { elapsed };
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(ShortTimeoutLayer))
      );

      // Should have taken at least ~1 second but not more than 3
      expect(result.elapsed).toBeGreaterThanOrEqual(900);
      expect(result.elapsed).toBeLessThan(3000);
    });
  });

  describe("SHUTDOWN_DEFAULTS", () => {
    it("has expected default values", () => {
      expect(SHUTDOWN_DEFAULTS.drainTimeoutSeconds).toBe(30);
    });
  });
});
