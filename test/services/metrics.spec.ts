import { describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import {
  MetricsService,
  MetricsServiceLive,
  METRICS_DEFAULTS,
  JOB_DURATION_BUCKETS,
} from "../../src/services/metrics";

describe("MetricsService", () => {
  // Fresh layer for each test to avoid state leakage
  const createTestLayer = () => MetricsServiceLive;

  describe("counters", () => {
    it("increments jobs submitted counter", async () => {
      const program = Effect.gen(function* () {
        const metrics = yield* MetricsService;

        yield* metrics.incJobsSubmitted();
        yield* metrics.incJobsSubmitted();
        yield* metrics.incJobsSubmitted();

        const output = yield* metrics.exportPrometheus();
        return output;
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(createTestLayer()))
      );

      expect(result).toContain("ccphone_jobs_submitted_total 3");
    });

    it("increments jobs completed counter", async () => {
      const program = Effect.gen(function* () {
        const metrics = yield* MetricsService;

        yield* metrics.incJobsCompleted();
        yield* metrics.incJobsCompleted();

        const output = yield* metrics.exportPrometheus();
        return output;
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(createTestLayer()))
      );

      expect(result).toContain("ccphone_jobs_completed_total 2");
    });

    it("increments jobs failed counter", async () => {
      const program = Effect.gen(function* () {
        const metrics = yield* MetricsService;

        yield* metrics.incJobsFailed();

        const output = yield* metrics.exportPrometheus();
        return output;
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(createTestLayer()))
      );

      expect(result).toContain("ccphone_jobs_failed_total 1");
    });

    it("increments jobs timed out counter", async () => {
      const program = Effect.gen(function* () {
        const metrics = yield* MetricsService;

        yield* metrics.incJobsTimedOut();
        yield* metrics.incJobsTimedOut();

        const output = yield* metrics.exportPrometheus();
        return output;
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(createTestLayer()))
      );

      expect(result).toContain("ccphone_jobs_timed_out_total 2");
    });

    it("increments jobs cancelled counter", async () => {
      const program = Effect.gen(function* () {
        const metrics = yield* MetricsService;

        yield* metrics.incJobsCancelled();

        const output = yield* metrics.exportPrometheus();
        return output;
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(createTestLayer()))
      );

      expect(result).toContain("ccphone_jobs_cancelled_total 1");
    });

    it("tracks multiple different counters independently", async () => {
      const program = Effect.gen(function* () {
        const metrics = yield* MetricsService;

        yield* metrics.incJobsSubmitted();
        yield* metrics.incJobsSubmitted();
        yield* metrics.incJobsCompleted();
        yield* metrics.incJobsFailed();
        yield* metrics.incJobsTimedOut();
        yield* metrics.incJobsCancelled();

        const output = yield* metrics.exportPrometheus();
        return output;
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(createTestLayer()))
      );

      expect(result).toContain("ccphone_jobs_submitted_total 2");
      expect(result).toContain("ccphone_jobs_completed_total 1");
      expect(result).toContain("ccphone_jobs_failed_total 1");
      expect(result).toContain("ccphone_jobs_timed_out_total 1");
      expect(result).toContain("ccphone_jobs_cancelled_total 1");
    });
  });

  describe("gauge", () => {
    it("sets and retrieves queue depth", async () => {
      const program = Effect.gen(function* () {
        const metrics = yield* MetricsService;

        yield* metrics.setQueueDepth(42);
        const depth = yield* metrics.getQueueDepth();

        return depth;
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(createTestLayer()))
      );

      expect(result).toBe(42);
    });

    it("includes queue depth in Prometheus output", async () => {
      const program = Effect.gen(function* () {
        const metrics = yield* MetricsService;

        yield* metrics.setQueueDepth(15);
        const output = yield* metrics.exportPrometheus();

        return output;
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(createTestLayer()))
      );

      expect(result).toContain("ccphone_queue_depth 15");
      expect(result).toContain("# TYPE ccphone_queue_depth gauge");
    });
  });

  describe("histogram", () => {
    it("observes job duration and updates histogram", async () => {
      const program = Effect.gen(function* () {
        const metrics = yield* MetricsService;

        // Observe a 3 second duration (goes into 5s bucket)
        yield* metrics.observeJobDuration(3);

        const output = yield* metrics.exportPrometheus();
        return output;
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(createTestLayer()))
      );

      expect(result).toContain("ccphone_job_duration_seconds_sum 3");
      expect(result).toContain("ccphone_job_duration_seconds_count 1");
      expect(result).toContain('ccphone_job_duration_seconds_bucket{le="5"} 1');
    });

    it("correctly distributes durations across buckets", async () => {
      const program = Effect.gen(function* () {
        const metrics = yield* MetricsService;

        // Add durations to different buckets
        yield* metrics.observeJobDuration(0.5); // 1s bucket
        yield* metrics.observeJobDuration(2); // 5s bucket
        yield* metrics.observeJobDuration(8); // 10s bucket
        yield* metrics.observeJobDuration(25); // 30s bucket
        yield* metrics.observeJobDuration(100); // 120s bucket

        const output = yield* metrics.exportPrometheus();
        return output;
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(createTestLayer()))
      );

      // Prometheus histograms are cumulative
      expect(result).toContain('ccphone_job_duration_seconds_bucket{le="1"} 1');
      expect(result).toContain('ccphone_job_duration_seconds_bucket{le="5"} 2');
      expect(result).toContain('ccphone_job_duration_seconds_bucket{le="10"} 3');
      expect(result).toContain('ccphone_job_duration_seconds_bucket{le="30"} 4');
      expect(result).toContain('ccphone_job_duration_seconds_bucket{le="120"} 5');
      expect(result).toContain('ccphone_job_duration_seconds_bucket{le="+Inf"} 5');
      expect(result).toContain("ccphone_job_duration_seconds_sum 135.5");
      expect(result).toContain("ccphone_job_duration_seconds_count 5");
    });

    it("handles durations exactly at bucket boundaries", async () => {
      const program = Effect.gen(function* () {
        const metrics = yield* MetricsService;

        // Exact bucket boundary should go into that bucket
        yield* metrics.observeJobDuration(5);
        yield* metrics.observeJobDuration(10);

        const output = yield* metrics.exportPrometheus();
        return output;
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(createTestLayer()))
      );

      // 5s duration goes into le="5" bucket
      expect(result).toContain('ccphone_job_duration_seconds_bucket{le="5"} 1');
      // 10s duration goes into le="10" bucket, cumulative is 2
      expect(result).toContain('ccphone_job_duration_seconds_bucket{le="10"} 2');
    });
  });

  describe("Prometheus format", () => {
    it("exports valid Prometheus text format", async () => {
      const program = Effect.gen(function* () {
        const metrics = yield* MetricsService;
        const output = yield* metrics.exportPrometheus();
        return output;
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(createTestLayer()))
      );

      // Check format structure
      expect(result).toContain("# HELP ccphone_jobs_submitted_total");
      expect(result).toContain("# TYPE ccphone_jobs_submitted_total counter");
      expect(result).toContain("# HELP ccphone_queue_depth");
      expect(result).toContain("# TYPE ccphone_queue_depth gauge");
      expect(result).toContain("# HELP ccphone_job_duration_seconds");
      expect(result).toContain("# TYPE ccphone_job_duration_seconds histogram");
    });

    it("includes all required metrics from PRD", async () => {
      const program = Effect.gen(function* () {
        const metrics = yield* MetricsService;
        const output = yield* metrics.exportPrometheus();
        return output;
      });

      const result = await Effect.runPromise(
        program.pipe(Effect.provide(createTestLayer()))
      );

      // Verify all PRD-required metrics are present
      expect(result).toContain("ccphone_jobs_submitted_total");
      expect(result).toContain("ccphone_jobs_completed_total");
      expect(result).toContain("ccphone_jobs_failed_total");
      expect(result).toContain("ccphone_job_duration_seconds");
      expect(result).toContain("ccphone_queue_depth");
    });
  });

  describe("constants", () => {
    it("exports default bucket configuration", () => {
      expect(METRICS_DEFAULTS.buckets).toEqual(JOB_DURATION_BUCKETS);
      expect(JOB_DURATION_BUCKETS).toEqual([1, 5, 10, 30, 60, 120, 300, 600]);
    });
  });
});
