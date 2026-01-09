import { Context, Effect, Layer, Ref } from "effect";
import { AppConfig } from "../config";

/**
 * ConcurrencySemaphore service interface
 * Controls the maximum number of concurrent job executions
 */
export interface ConcurrencySemaphoreInterface {
  /**
   * Acquire a permit from the semaphore.
   * Blocks if no permits are available until one is released.
   */
  readonly acquire: Effect.Effect<void>;

  /**
   * Release a permit back to the semaphore.
   * Should be called when a job completes or fails.
   */
  readonly release: Effect.Effect<void>;

  /**
   * Get the number of currently available permits.
   * Does not block or consume permits.
   */
  readonly availablePermits: Effect.Effect<number>;

  /**
   * Execute an effect while holding a permit.
   * Automatically acquires before and releases after (even on failure).
   * This is the preferred way to use the semaphore.
   */
  readonly withPermit: <A, E, R>(
    effect: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E, R>;
}

/**
 * Service tag for dependency injection
 */
export class ConcurrencySemaphore extends Context.Tag("ConcurrencySemaphore")<
  ConcurrencySemaphore,
  ConcurrencySemaphoreInterface
>() {}

/**
 * Live implementation using Effect's built-in Semaphore
 * Initialized with MAX_CONCURRENCY permits from AppConfig
 *
 * We wrap Effect.Semaphore with a Ref to track available permits because
 * Effect.Semaphore doesn't expose a non-blocking query for current count.
 */
export const ConcurrencySemaphoreLive = Layer.effect(
  ConcurrencySemaphore,
  Effect.gen(function* () {
    const config = yield* AppConfig;
    const maxPermits = config.maxConcurrency;

    // Use Effect's semaphore for the actual concurrency control
    const semaphore = yield* Effect.makeSemaphore(maxPermits);

    // Track available count in a Ref for querying
    const availableRef = yield* Ref.make(maxPermits);

    return {
      acquire: Effect.gen(function* () {
        yield* semaphore.take(1);
        yield* Ref.update(availableRef, (n) => n - 1);
      }),

      release: Effect.gen(function* () {
        yield* semaphore.release(1);
        yield* Ref.update(availableRef, (n) => n + 1);
      }),

      availablePermits: Ref.get(availableRef),

      withPermit: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.gen(function* () {
          yield* semaphore.take(1);
          yield* Ref.update(availableRef, (n) => n - 1);
          return yield* Effect.ensuring(effect, Effect.gen(function* () {
            yield* semaphore.release(1);
            yield* Ref.update(availableRef, (n) => n + 1);
          }));
        }),
    };
  })
);
