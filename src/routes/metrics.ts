import { HttpRouter, HttpServerResponse } from "@effect/platform";
import { Effect } from "effect";
import { MetricsService } from "../services/metrics";
import { JobRepository } from "../repositories/job";

/**
 * Prometheus content type
 * https://prometheus.io/docs/instrumenting/exposition_formats/
 */
const PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

/**
 * GET /metrics handler
 * Returns metrics in Prometheus text exposition format
 */
const metricsHandler = Effect.gen(function* () {
  const metricsService = yield* MetricsService;
  const jobRepo = yield* JobRepository;

  // Update queue depth gauge with current value before export
  const queueDepth = yield* jobRepo.getQueueDepth().pipe(
    Effect.catchAll(() => Effect.succeed(0))
  );
  yield* metricsService.setQueueDepth(queueDepth);

  // Export metrics in Prometheus format
  const metricsText = yield* metricsService.exportPrometheus();

  return yield* HttpServerResponse.text(metricsText, {
    headers: { "Content-Type": PROMETHEUS_CONTENT_TYPE },
  });
});

/**
 * Metrics router with GET /metrics endpoint
 */
export const metricsRouter = HttpRouter.empty.pipe(
  HttpRouter.get("/metrics", metricsHandler)
);
