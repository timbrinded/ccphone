/**
 * Structured JSON Logger Service
 *
 * Provides JSON-formatted logging with request correlation IDs.
 * Uses Effect's Logger module for structured output.
 */

import { Context, Effect, Layer, Logger, LogLevel, FiberRef, FiberId, Cause, List, HashMap } from "effect";

/**
 * Correlation ID FiberRef for request-scoped tracing
 * This allows correlation IDs to be set per-request and propagate through all effects
 */
export const CorrelationId = FiberRef.unsafeMake<string | undefined>(undefined);

/**
 * Generate a new correlation ID (UUID v4)
 */
export const generateCorrelationId = (): string => crypto.randomUUID();

/**
 * Set correlation ID for the current fiber scope
 */
export const withCorrelationId = <A, E, R>(
  correlationId: string,
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E, R> =>
  Effect.locally(CorrelationId, correlationId)(effect);

/**
 * Get the current correlation ID from the fiber context
 */
export const getCorrelationId: Effect.Effect<string | undefined> = FiberRef.get(CorrelationId);

/**
 * JSON log entry format
 */
export interface JsonLogEntry {
  readonly timestamp: string;
  readonly level: string;
  readonly message: string;
  readonly correlation_id?: string;
  readonly fiber_id?: string;
  readonly annotations?: Record<string, unknown>;
  readonly spans?: Array<{ label: string; durationMs: number }>;
  readonly cause?: string;
}

/**
 * Convert LogLevel to string name
 */
const logLevelToString = (level: LogLevel.LogLevel): string => {
  if (LogLevel.greaterThanEqual(level, LogLevel.Fatal)) return "FATAL";
  if (LogLevel.greaterThanEqual(level, LogLevel.Error)) return "ERROR";
  if (LogLevel.greaterThanEqual(level, LogLevel.Warning)) return "WARN";
  if (LogLevel.greaterThanEqual(level, LogLevel.Info)) return "INFO";
  if (LogLevel.greaterThanEqual(level, LogLevel.Debug)) return "DEBUG";
  return "TRACE";
};

/**
 * Convert FiberId to string representation
 */
const fiberIdToString = (fiberId: FiberId.FiberId): string | undefined => {
  if (FiberId.isRuntime(fiberId)) {
    return `${fiberId.id}-${fiberId.startTimeMillis}`;
  }
  // For None or Composite, use threadName as fallback
  return FiberId.threadName(fiberId);
};

/**
 * Custom JSON logger that outputs structured log entries
 */
export const JsonLogger = Logger.make<unknown, void>(
  ({ logLevel, message, annotations, spans, cause, date, fiberId }) => {
    // Extract correlation_id from annotations if present
    let correlationId: string | undefined;
    const otherAnnotations: Record<string, unknown> = {};

    // Process annotations HashMap
    if (annotations && HashMap.size(annotations) > 0) {
      for (const [key, value] of annotations) {
        if (key === "correlation_id") {
          correlationId = String(value);
        } else {
          otherAnnotations[key] = value;
        }
      }
    }

    // Process spans List
    const spanEntries: Array<{ label: string; durationMs: number }> = [];
    if (spans && List.size(spans) > 0) {
      for (const span of spans) {
        spanEntries.push({
          label: span.label,
          durationMs: Math.round(Number(span.startTime) / 1_000_000), // Convert nanoseconds to ms
        });
      }
    }

    // Build the log entry as a mutable object, then output
    const entry: {
      timestamp: string;
      level: string;
      message: string;
      correlation_id?: string;
      fiber_id?: string;
      annotations?: Record<string, unknown>;
      spans?: Array<{ label: string; durationMs: number }>;
      cause?: string;
    } = {
      timestamp: date.toISOString(),
      level: logLevelToString(logLevel),
      message: typeof message === "string" ? message : String(message),
    };

    // Add optional fields only if present
    if (correlationId) {
      entry.correlation_id = correlationId;
    }

    if (fiberId) {
      const fiberIdStr = fiberIdToString(fiberId);
      if (fiberIdStr) {
        entry.fiber_id = fiberIdStr;
      }
    }

    if (Object.keys(otherAnnotations).length > 0) {
      entry.annotations = otherAnnotations;
    }

    if (spanEntries.length > 0) {
      entry.spans = spanEntries;
    }

    if (cause && !Cause.isEmpty(cause)) {
      entry.cause = Cause.pretty(cause);
    }

    // Output to console
    console.log(JSON.stringify(entry));
  }
);

/**
 * Layer that replaces the default logger with our JSON logger
 */
export const JsonLoggerLive = Logger.replace(Logger.defaultLogger, JsonLogger);

/**
 * Combined layer that sets minimum log level to Info and uses JSON logger
 */
export const LoggerLive = Layer.mergeAll(
  JsonLoggerLive,
  Logger.minimumLogLevel(LogLevel.Info)
);

/**
 * LoggerService interface for dependency injection
 * Provides helper methods for logging with correlation context
 */
export interface LoggerServiceInterface {
  /**
   * Log an info message with automatic correlation ID from context
   */
  readonly info: (message: string, extra?: Record<string, unknown>) => Effect.Effect<void>;

  /**
   * Log a warning message with automatic correlation ID from context
   */
  readonly warn: (message: string, extra?: Record<string, unknown>) => Effect.Effect<void>;

  /**
   * Log an error message with automatic correlation ID from context
   */
  readonly error: (message: string, extra?: Record<string, unknown>) => Effect.Effect<void>;

  /**
   * Log a debug message with automatic correlation ID from context
   */
  readonly debug: (message: string, extra?: Record<string, unknown>) => Effect.Effect<void>;
}

/**
 * LoggerService Context.Tag for dependency injection
 */
export class LoggerService extends Context.Tag("LoggerService")<
  LoggerService,
  LoggerServiceInterface
>() {}

/**
 * Create a log effect with correlation ID annotation
 */
const createLogEffect = (
  logFn: (message: string) => Effect.Effect<void>,
  message: string,
  extra?: Record<string, unknown>
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const correlationId = yield* getCorrelationId;
    const annotations = extra
      ? { correlation_id: correlationId ?? "none", ...extra }
      : { correlation_id: correlationId ?? "none" };
    yield* Effect.annotateLogs(logFn(message), annotations);
  });

/**
 * Live implementation of LoggerService
 */
export const LoggerServiceLive = Layer.succeed(LoggerService, {
  info: (message: string, extra?: Record<string, unknown>): Effect.Effect<void> =>
    createLogEffect(Effect.log, message, extra),

  warn: (message: string, extra?: Record<string, unknown>): Effect.Effect<void> =>
    createLogEffect(Effect.logWarning, message, extra),

  error: (message: string, extra?: Record<string, unknown>): Effect.Effect<void> =>
    createLogEffect(Effect.logError, message, extra),

  debug: (message: string, extra?: Record<string, unknown>): Effect.Effect<void> =>
    createLogEffect(Effect.logDebug, message, extra),
});

/**
 * Default configuration for logger
 */
export const LOGGER_DEFAULTS = {
  /** Default log level */
  defaultLevel: "INFO",
  /** Whether to include fiber ID in logs */
  includeFiberId: true,
} as const;
