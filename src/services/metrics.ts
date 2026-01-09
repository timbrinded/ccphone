import { Context, Effect, Layer, Ref } from "effect";

/**
 * Histogram bucket configuration for job duration
 * Buckets are in seconds: 1s, 5s, 10s, 30s, 60s, 120s, 300s, 600s
 */
export const JOB_DURATION_BUCKETS = [1, 5, 10, 30, 60, 120, 300, 600] as const;

/**
 * Metrics state for in-memory tracking
 */
interface MetricsState {
  // Counters
  jobsSubmittedTotal: number;
  jobsCompletedTotal: number;
  jobsFailedTotal: number;
  jobsTimedOutTotal: number;
  jobsCancelledTotal: number;

  // Histogram data (bucket counts)
  // Key is the bucket upper bound, value is count of jobs <= that duration
  jobDurationBuckets: Map<number, number>;
  jobDurationSum: number;
  jobDurationCount: number;
}

/**
 * Initial state for metrics
 */
const initialState: MetricsState = {
  jobsSubmittedTotal: 0,
  jobsCompletedTotal: 0,
  jobsFailedTotal: 0,
  jobsTimedOutTotal: 0,
  jobsCancelledTotal: 0,
  jobDurationBuckets: new Map(JOB_DURATION_BUCKETS.map((b) => [b, 0])),
  jobDurationSum: 0,
  jobDurationCount: 0,
};

/**
 * MetricsService interface
 */
export interface MetricsServiceInterface {
  /**
   * Increment the jobs submitted counter
   */
  readonly incJobsSubmitted: () => Effect.Effect<void>;

  /**
   * Increment the jobs completed counter
   */
  readonly incJobsCompleted: () => Effect.Effect<void>;

  /**
   * Increment the jobs failed counter
   */
  readonly incJobsFailed: () => Effect.Effect<void>;

  /**
   * Increment the jobs timed out counter
   */
  readonly incJobsTimedOut: () => Effect.Effect<void>;

  /**
   * Increment the jobs cancelled counter
   */
  readonly incJobsCancelled: () => Effect.Effect<void>;

  /**
   * Observe a job duration for the histogram
   * @param durationSeconds The job duration in seconds
   */
  readonly observeJobDuration: (
    durationSeconds: number
  ) => Effect.Effect<void>;

  /**
   * Get the current queue depth (for gauge metric)
   * This is passed in rather than queried to avoid circular deps
   */
  readonly setQueueDepth: (depth: number) => Effect.Effect<void>;

  /**
   * Get the current queue depth gauge value
   */
  readonly getQueueDepth: () => Effect.Effect<number>;

  /**
   * Export metrics in Prometheus text format
   */
  readonly exportPrometheus: () => Effect.Effect<string>;
}

/**
 * Service tag for dependency injection
 */
export class MetricsService extends Context.Tag("MetricsService")<
  MetricsService,
  MetricsServiceInterface
>() {}

/**
 * Format a metric line in Prometheus text exposition format
 */
const formatCounter = (name: string, help: string, value: number): string =>
  `# HELP ${name} ${help}\n# TYPE ${name} counter\n${name} ${value}\n`;

/**
 * Format a gauge metric in Prometheus text exposition format
 */
const formatGauge = (name: string, help: string, value: number): string =>
  `# HELP ${name} ${help}\n# TYPE ${name} gauge\n${name} ${value}\n`;

/**
 * Format a histogram metric in Prometheus text exposition format
 */
const formatHistogram = (
  name: string,
  help: string,
  buckets: Map<number, number>,
  sum: number,
  count: number
): string => {
  const lines: string[] = [
    `# HELP ${name} ${help}`,
    `# TYPE ${name} histogram`,
  ];

  // Output bucket values in sorted order
  const sortedBuckets = Array.from(buckets.entries()).sort(
    ([a], [b]) => a - b
  );

  // Track cumulative count for histogram buckets
  let cumulative = 0;
  for (const [le, bucketCount] of sortedBuckets) {
    cumulative += bucketCount;
    lines.push(`${name}_bucket{le="${le}"} ${cumulative}`);
  }

  // +Inf bucket (total count)
  lines.push(`${name}_bucket{le="+Inf"} ${count}`);
  lines.push(`${name}_sum ${sum}`);
  lines.push(`${name}_count ${count}`);

  return lines.join("\n") + "\n";
};

/**
 * Live implementation of MetricsService
 */
export const MetricsServiceLive = Layer.effect(
  MetricsService,
  Effect.gen(function* () {
    // Initialize state refs
    const stateRef = yield* Ref.make<MetricsState>({
      ...initialState,
      jobDurationBuckets: new Map(JOB_DURATION_BUCKETS.map((b) => [b, 0])),
    });
    const queueDepthRef = yield* Ref.make<number>(0);

    return {
      incJobsSubmitted: () =>
        Ref.update(stateRef, (s) => ({
          ...s,
          jobsSubmittedTotal: s.jobsSubmittedTotal + 1,
        })),

      incJobsCompleted: () =>
        Ref.update(stateRef, (s) => ({
          ...s,
          jobsCompletedTotal: s.jobsCompletedTotal + 1,
        })),

      incJobsFailed: () =>
        Ref.update(stateRef, (s) => ({
          ...s,
          jobsFailedTotal: s.jobsFailedTotal + 1,
        })),

      incJobsTimedOut: () =>
        Ref.update(stateRef, (s) => ({
          ...s,
          jobsTimedOutTotal: s.jobsTimedOutTotal + 1,
        })),

      incJobsCancelled: () =>
        Ref.update(stateRef, (s) => ({
          ...s,
          jobsCancelledTotal: s.jobsCancelledTotal + 1,
        })),

      observeJobDuration: (durationSeconds: number) =>
        Ref.update(stateRef, (s) => {
          const newBuckets = new Map(s.jobDurationBuckets);

          // Find the bucket this duration belongs to and increment it
          // Prometheus histograms are cumulative, but we store per-bucket counts
          // and calculate cumulative during export
          for (const bucket of JOB_DURATION_BUCKETS) {
            if (durationSeconds <= bucket) {
              newBuckets.set(bucket, (newBuckets.get(bucket) ?? 0) + 1);
              break;
            }
          }

          return {
            ...s,
            jobDurationBuckets: newBuckets,
            jobDurationSum: s.jobDurationSum + durationSeconds,
            jobDurationCount: s.jobDurationCount + 1,
          };
        }),

      setQueueDepth: (depth: number) => Ref.set(queueDepthRef, depth),

      getQueueDepth: () => Ref.get(queueDepthRef),

      exportPrometheus: () =>
        Effect.gen(function* () {
          const state = yield* Ref.get(stateRef);
          const queueDepth = yield* Ref.get(queueDepthRef);

          const parts: string[] = [];

          // Counters
          parts.push(
            formatCounter(
              "ccphone_jobs_submitted_total",
              "Total number of jobs submitted",
              state.jobsSubmittedTotal
            )
          );
          parts.push(
            formatCounter(
              "ccphone_jobs_completed_total",
              "Total number of jobs completed successfully",
              state.jobsCompletedTotal
            )
          );
          parts.push(
            formatCounter(
              "ccphone_jobs_failed_total",
              "Total number of jobs that failed",
              state.jobsFailedTotal
            )
          );
          parts.push(
            formatCounter(
              "ccphone_jobs_timed_out_total",
              "Total number of jobs that timed out",
              state.jobsTimedOutTotal
            )
          );
          parts.push(
            formatCounter(
              "ccphone_jobs_cancelled_total",
              "Total number of jobs that were cancelled",
              state.jobsCancelledTotal
            )
          );

          // Gauge
          parts.push(
            formatGauge(
              "ccphone_queue_depth",
              "Current number of jobs in the queue",
              queueDepth
            )
          );

          // Histogram
          parts.push(
            formatHistogram(
              "ccphone_job_duration_seconds",
              "Job execution duration in seconds",
              state.jobDurationBuckets,
              state.jobDurationSum,
              state.jobDurationCount
            )
          );

          return parts.join("\n");
        }),
    };
  })
);

/**
 * Default metrics constants for documentation/testing
 */
export const METRICS_DEFAULTS = {
  buckets: JOB_DURATION_BUCKETS,
} as const;
