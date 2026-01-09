/**
 * Request Correlation ID Middleware
 *
 * Generates and attaches correlation IDs to incoming HTTP requests.
 * The correlation ID propagates through all Effect operations for tracing.
 */

import { Effect } from "effect";
import {
  generateCorrelationId,
  withCorrelationId,
} from "../services/logger";

/**
 * Header name for correlation ID
 * Can be passed by client or generated server-side
 */
export const CORRELATION_ID_HEADER = "X-Correlation-ID";

/**
 * Extract correlation ID from request headers or generate a new one
 */
export const extractOrGenerateCorrelationId = (
  headers: Headers
): string => {
  const existingId = headers.get(CORRELATION_ID_HEADER);
  if (existingId && existingId.length > 0) {
    return existingId;
  }
  return generateCorrelationId();
};

/**
 * Wrap an Effect with correlation ID context from request headers.
 * If the request includes X-Correlation-ID header, use that value.
 * Otherwise, generate a new UUID.
 */
export const withRequestCorrelation = <A, E, R>(
  headers: Headers,
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E, R> => {
  const correlationId = extractOrGenerateCorrelationId(headers);
  return withCorrelationId(correlationId, effect);
};

/**
 * Create an Effect handler that wraps the given effect with correlation ID
 * and also annotates all logs with the correlation_id
 */
export const correlatedRequest = <A, E, R>(
  headers: Headers,
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E, R> => {
  const correlationId = extractOrGenerateCorrelationId(headers);

  return withCorrelationId(
    correlationId,
    Effect.annotateLogs(effect, { correlation_id: correlationId })
  );
};
