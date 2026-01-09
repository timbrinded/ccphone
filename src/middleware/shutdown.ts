import { Context, Effect, Layer } from "effect";
import { ShutdownService } from "../services/shutdown";

/**
 * ShutdownMiddleware checks if the application is shutting down
 * and provides a method to reject requests with 503 during shutdown.
 */

/**
 * Error class for shutdown rejection
 * Should be converted to 503 Service Unavailable by HTTP handlers
 */
export class ShutdownError {
  readonly _tag = "ShutdownError";
  constructor(readonly message: string = "Server is shutting down") {}
}

/**
 * ShutdownMiddleware interface
 */
export interface ShutdownMiddlewareInterface {
  /**
   * Check if the server is shutting down and fail with ShutdownError if so.
   * Call this at the beginning of HTTP handlers to reject requests during shutdown.
   */
  readonly checkNotShuttingDown: () => Effect.Effect<void, ShutdownError>;
}

/**
 * Service tag for dependency injection
 */
export class ShutdownMiddleware extends Context.Tag("ShutdownMiddleware")<
  ShutdownMiddleware,
  ShutdownMiddlewareInterface
>() {}

/**
 * Live implementation of ShutdownMiddleware
 */
export const ShutdownMiddlewareLive = Layer.effect(
  ShutdownMiddleware,
  Effect.gen(function* () {
    const shutdownService = yield* ShutdownService;

    return {
      checkNotShuttingDown: () =>
        Effect.gen(function* () {
          const isShuttingDown = yield* shutdownService.isShuttingDown();
          if (isShuttingDown) {
            return yield* Effect.fail(new ShutdownError());
          }
        }),
    };
  })
);
