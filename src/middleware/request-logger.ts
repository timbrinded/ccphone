/**
 * Request/Response Logging Middleware
 *
 * Logs HTTP request and response metadata with timing information.
 * Excludes sensitive headers (Authorization) from logs.
 */

import {
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "@effect/platform";
import { Effect, pipe } from "effect";
import {
  extractOrGenerateCorrelationId,
  CORRELATION_ID_HEADER,
} from "./request-correlation";
import { getCorrelationId, withCorrelationId } from "../services/logger";

/**
 * Headers that should never be logged for security reasons
 */
export const SENSITIVE_HEADERS = [
  "authorization",
  "cookie",
  "x-api-key",
  "api-key",
  "x-auth-token",
  "set-cookie",
] as const;

/**
 * Request log entry structure
 */
export interface RequestLogEntry {
  readonly method: string;
  readonly path: string;
  readonly status_code: number;
  readonly duration_ms: number;
  readonly correlation_id: string;
  readonly query?: string;
  readonly user_agent?: string;
  readonly content_length?: number;
  readonly response_size?: number;
}

/**
 * Configuration options for request logging middleware
 */
export interface RequestLoggerConfig {
  /** Whether to log request headers (excluding sensitive ones). Default: false */
  readonly logHeaders?: boolean;
  /** Whether to log query parameters. Default: true */
  readonly logQuery?: boolean;
  /** Paths to exclude from logging (e.g., health checks). Default: [] */
  readonly excludePaths?: string[];
}

/**
 * Default configuration
 */
export const REQUEST_LOGGER_DEFAULTS: Required<RequestLoggerConfig> = {
  logHeaders: false,
  logQuery: true,
  excludePaths: [],
};

/**
 * Filter sensitive headers from a headers object
 */
export const filterSensitiveHeaders = (
  headers: Record<string, string | undefined>
): Record<string, string | undefined> => {
  const filtered: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lowerKey = key.toLowerCase();
    if (!SENSITIVE_HEADERS.includes(lowerKey as typeof SENSITIVE_HEADERS[number])) {
      filtered[key] = value;
    }
  }
  return filtered;
};

/**
 * Extract safe metadata from request headers
 */
const extractRequestMetadata = (
  headers: Record<string, string | undefined>
): { userAgent?: string; contentLength?: number } => {
  const userAgent = headers["user-agent"];
  const contentLengthStr = headers["content-length"];
  const contentLength = contentLengthStr
    ? parseInt(contentLengthStr, 10)
    : undefined;

  return {
    userAgent,
    contentLength: Number.isNaN(contentLength) ? undefined : contentLength,
  };
};

/**
 * Create a request logging middleware that logs method, path, status, duration
 *
 * @param config Optional configuration for the logger
 * @returns A middleware function that wraps HTTP routes with logging
 */
export const createRequestLoggerMiddleware = (
  config: RequestLoggerConfig = {}
) => {
  const options = { ...REQUEST_LOGGER_DEFAULTS, ...config };

  return <E, R>(
    httpApp: HttpRouter.HttpRouter<E, R>
  ): HttpRouter.HttpRouter<E, R> =>
    pipe(
      httpApp,
      HttpRouter.use((handler) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const startTime = Date.now();

          // Parse URL for path and query
          const url = new URL(request.url, "http://localhost");
          const path = url.pathname;

          // Check if this path should be excluded
          if (options.excludePaths.includes(path)) {
            return yield* handler;
          }

          // Extract or generate correlation ID
          const headers = new Headers();
          for (const [key, value] of Object.entries(request.headers)) {
            if (value) {
              headers.set(key, value);
            }
          }
          const correlationId = extractOrGenerateCorrelationId(headers);

          // Extract safe request metadata
          const { userAgent, contentLength } = extractRequestMetadata(
            request.headers
          );

          // Execute the handler with correlation ID context
          const responseEffect = withCorrelationId(
            correlationId,
            handler.pipe(
              Effect.tap((response) =>
                Effect.gen(function* () {
                  const endTime = Date.now();
                  const durationMs = endTime - startTime;

                  // Get status code from response
                  const statusCode = response.status;

                  // Build log entry
                  const logEntry: RequestLogEntry = {
                    method: request.method,
                    path,
                    status_code: statusCode,
                    duration_ms: durationMs,
                    correlation_id: correlationId,
                  };

                  // Add optional fields
                  if (options.logQuery && url.search) {
                    (logEntry as { query?: string }).query = url.search;
                  }
                  if (userAgent) {
                    (logEntry as { user_agent?: string }).user_agent = userAgent;
                  }
                  if (contentLength !== undefined) {
                    (logEntry as { content_length?: number }).content_length = contentLength;
                  }

                  // Log the request with structured data
                  yield* Effect.annotateLogs(
                    Effect.log(
                      `${request.method} ${path} ${statusCode} ${durationMs}ms`
                    ),
                    {
                      ...logEntry,
                      type: "http_request",
                    }
                  );
                })
              ),
              // Also log errors
              Effect.tapError((error) =>
                Effect.gen(function* () {
                  const endTime = Date.now();
                  const durationMs = endTime - startTime;

                  yield* Effect.annotateLogs(
                    Effect.logError(
                      `${request.method} ${path} ERROR ${durationMs}ms`
                    ),
                    {
                      method: request.method,
                      path,
                      duration_ms: durationMs,
                      correlation_id: correlationId,
                      error: String(error),
                      type: "http_request_error",
                    }
                  );
                })
              )
            )
          );

          // Add correlation ID to response headers for client tracing
          const response = yield* responseEffect;
          return HttpServerResponse.setHeader(
            response,
            CORRELATION_ID_HEADER,
            correlationId
          );
        })
      )
    );
};

/**
 * Pre-configured request logger middleware with default settings
 */
export const requestLoggerMiddleware = createRequestLoggerMiddleware();

/**
 * Request logger that excludes health and metrics endpoints (common pattern)
 */
export const requestLoggerMiddlewareWithExclusions = createRequestLoggerMiddleware({
  excludePaths: ["/health", "/metrics"],
});
