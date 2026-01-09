import { Context, Effect, Layer, Duration, Option, Schedule, Clock } from "effect";

/**
 * DockerService provides secure container management for Claude Code execution.
 *
 * Security defaults:
 * - NetworkDisabled=true: No network access from containers
 * - ReadonlyRootfs=true: Root filesystem is read-only
 * - AutoRemove=true: Container is automatically removed when stopped
 * - Memory=512MB: Memory limit to prevent resource exhaustion
 * - CpuCount=1: Single CPU core limit
 * - PidsLimit=100: Limits number of processes to prevent fork bombs
 *
 * Uses Docker Engine API via Unix socket at /var/run/docker.sock
 */

// Error types for Docker operations - using union instead of inheritance
export class DockerConnectionError {
  readonly _tag = "DockerConnectionError";
  constructor(readonly message: string) {}
}

export class DockerContainerError {
  readonly _tag = "DockerContainerError";
  constructor(
    readonly message: string,
    readonly containerId?: string
  ) {}
}

export class DockerApiError {
  readonly _tag = "DockerApiError";
  constructor(
    readonly message: string,
    readonly statusCode?: number
  ) {}
}

export class DockerTimeoutError {
  readonly _tag = "DockerTimeoutError";
  constructor(
    readonly message: string,
    readonly containerId: string,
    readonly timeoutSeconds: number
  ) {}
}

// Union type for all Docker errors
export type DockerError =
  | DockerConnectionError
  | DockerContainerError
  | DockerApiError
  | DockerTimeoutError;

/**
 * Retry policy configuration for Docker API calls.
 * Retries transient errors (connection reset, timeout) but not permanent errors (404, 409).
 */
export const DOCKER_RETRY_POLICY = {
  /** Maximum number of retry attempts */
  maxRetries: 3,
  /** Base delay between retries in milliseconds */
  baseDelayMs: 100,
  /** Maximum delay cap in milliseconds */
  maxDelayMs: 2000,
} as const;

/**
 * Check if an error is transient and should be retried.
 * Transient errors include: connection reset, timeout, socket errors.
 * Permanent errors (404 not found, 409 conflict) should NOT be retried.
 */
export const isTransientError = (error: DockerError): boolean => {
  // DockerConnectionError is always transient (network issues)
  if (error._tag === "DockerConnectionError") {
    const msg = error.message.toLowerCase();
    // Check for common transient network errors
    return (
      msg.includes("econnreset") ||
      msg.includes("etimedout") ||
      msg.includes("epipe") ||
      msg.includes("econnrefused") ||
      msg.includes("socket") ||
      msg.includes("network") ||
      msg.includes("connection") ||
      msg.includes("timeout") ||
      // Default: connection errors are usually transient
      true
    );
  }

  // DockerApiError: check HTTP status codes
  if (error._tag === "DockerApiError") {
    const code = error.statusCode;
    // 5xx errors are server-side and potentially transient
    if (code && code >= 500) return true;
    // 429 Too Many Requests - transient, should retry with backoff
    if (code === 429) return true;
    // 4xx errors are client errors - NOT transient (don't retry)
    // 404 Not Found, 409 Conflict, 400 Bad Request - permanent failures
    return false;
  }

  // DockerContainerError: generally not transient (container state issues)
  if (error._tag === "DockerContainerError") {
    return false;
  }

  // DockerTimeoutError: not transient (intentional timeout exceeded)
  if (error._tag === "DockerTimeoutError") {
    return false;
  }

  return false;
};

/**
 * Create a retry schedule for transient Docker errors.
 * Uses exponential backoff with jitter.
 */
const createRetrySchedule = <E>() =>
  Schedule.exponential(Duration.millis(DOCKER_RETRY_POLICY.baseDelayMs), 2).pipe(
    Schedule.upTo(Duration.millis(DOCKER_RETRY_POLICY.maxDelayMs)),
    Schedule.compose(Schedule.recurs(DOCKER_RETRY_POLICY.maxRetries))
  );

/**
 * Wrap a Docker operation with retry logic for transient errors.
 * Permanent errors (404 not found, 409 conflict) fail immediately without retry.
 */
const withRetry = <A>(
  effect: Effect.Effect<A, DockerError>,
  operation: string
): Effect.Effect<A, DockerError> =>
  effect.pipe(
    Effect.retry({
      schedule: createRetrySchedule(),
      while: (error) => isTransientError(error),
    })
  );

// Container configuration
export interface ContainerConfig {
  readonly image: string;
  readonly cmd: readonly string[];
  readonly workdir?: string;
  readonly env?: Record<string, string>;
  readonly labels?: Record<string, string>;
}

// Container info returned from creation/inspection
export interface ContainerInfo {
  readonly id: string;
  readonly image: string;
  readonly state: "created" | "running" | "paused" | "exited" | "dead";
  readonly exitCode?: number;
}

// Container execution result
export interface ContainerResult {
  readonly containerId: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

// Configuration for runContainer
export interface RunContainerConfig extends ContainerConfig {
  /** Timeout in seconds. If exceeded, container is force killed. */
  readonly timeoutSeconds?: number;
}

// Resource limits - matches PRD requirements
export const DOCKER_RESOURCE_LIMITS = {
  memoryBytes: 512 * 1024 * 1024, // 512MB
  cpuCount: 1,
  pidsLimit: 100,
} as const;

// Service interface
export interface DockerServiceInterface {
  /**
   * Create a container with security defaults and resource limits.
   * Container is created but not started.
   */
  readonly createContainer: (
    config: ContainerConfig
  ) => Effect.Effect<ContainerInfo, DockerError>;

  /**
   * Start a created container.
   */
  readonly startContainer: (
    containerId: string
  ) => Effect.Effect<void, DockerError>;

  /**
   * Stop a running container.
   * Uses SIGTERM with a grace period, then SIGKILL.
   */
  readonly stopContainer: (
    containerId: string,
    timeoutSeconds?: number
  ) => Effect.Effect<void, DockerError>;

  /**
   * Remove a container (force removes if running).
   */
  readonly removeContainer: (
    containerId: string
  ) => Effect.Effect<void, DockerError>;

  /**
   * Wait for a container to exit and return its exit code.
   */
  readonly waitForContainer: (
    containerId: string
  ) => Effect.Effect<number, DockerError>;

  /**
   * Get logs from a container.
   */
  readonly getContainerLogs: (
    containerId: string
  ) => Effect.Effect<{ stdout: string; stderr: string }, DockerError>;

  /**
   * Inspect a container to get its current state.
   */
  readonly inspectContainer: (
    containerId: string
  ) => Effect.Effect<ContainerInfo, DockerError>;

  /**
   * List containers with a specific label.
   * Used for cleanup of orphaned containers on startup.
   */
  readonly listContainers: (
    labelFilter?: Record<string, string>
  ) => Effect.Effect<readonly ContainerInfo[], DockerError>;

  /**
   * Ping the Docker daemon to check connectivity.
   */
  readonly ping: () => Effect.Effect<boolean, DockerError>;

  /**
   * Execute a container from start to finish with timeout handling.
   * Combines createContainer, startContainer, waitForContainer, and getContainerLogs.
   * Force kills the container if timeout is exceeded.
   * Returns the complete execution result including stdout/stderr.
   */
  readonly runContainer: (
    config: RunContainerConfig
  ) => Effect.Effect<ContainerResult, DockerError>;
}

// Service tag for dependency injection
export class DockerService extends Context.Tag("DockerService")<
  DockerService,
  DockerServiceInterface
>() {}

// Docker API response types
interface DockerCreateResponse {
  Id: string;
  Warnings: string[];
}

interface DockerInspectResponse {
  Id: string;
  State: {
    Status: string;
    ExitCode: number;
    Running: boolean;
  };
  Config: {
    Image: string;
  };
}

interface DockerWaitResponse {
  StatusCode: number;
}

interface DockerListResponse {
  Id: string;
  Image: string;
  State: string;
}

// Helper to make Docker API requests via Unix socket
const dockerFetch = (
  path: string,
  options: RequestInit = {}
): Effect.Effect<Response, DockerConnectionError> =>
  Effect.tryPromise({
    try: () =>
      fetch(`http://localhost${path}`, {
        ...options,
        // Bun supports unix socket in fetch via the unix option
        unix: "/var/run/docker.sock",
      } as RequestInit & { unix: string }),
    catch: (error) =>
      new DockerConnectionError(
        error instanceof Error
          ? error.message
          : "Failed to connect to Docker daemon"
      ),
  });

// Helper to parse Docker API response
const parseDockerResponse = <T>(
  response: Response,
  operation: string
): Effect.Effect<T, DockerApiError> =>
  Effect.gen(function* () {
    if (!response.ok) {
      const errorText = yield* Effect.tryPromise({
        try: () => response.text(),
        catch: () => new DockerApiError("Failed to read error response"),
      });
      return yield* Effect.fail(
        new DockerApiError(`Docker ${operation} failed: ${errorText}`, response.status)
      );
    }
    return yield* Effect.tryPromise({
      try: () => response.json() as Promise<T>,
      catch: () => new DockerApiError("Failed to parse Docker response"),
    });
  });

// Map Docker state string to our ContainerInfo state
const mapDockerState = (state: string): ContainerInfo["state"] => {
  const stateMap: Record<string, ContainerInfo["state"]> = {
    created: "created",
    running: "running",
    paused: "paused",
    exited: "exited",
    dead: "dead",
  };
  return stateMap[state.toLowerCase()] ?? "dead";
};

// Helper to truncate container ID for readable logging
const shortContainerId = (id: string): string => id.substring(0, 12);

/**
 * Log entry type for Docker container lifecycle events.
 * Used for structured logging with consistent fields.
 */
export interface DockerLifecycleLogEntry {
  readonly event: "create" | "start" | "stop" | "remove" | "wait" | "timeout";
  readonly container_id: string;
  readonly job_id?: string;
  readonly exit_code?: number;
  readonly duration_ms?: number;
  readonly image?: string;
  readonly error?: string;
}

/**
 * Log a Docker container lifecycle event.
 * Uses Effect.log with structured annotations for JSON logger compatibility.
 */
const logContainerLifecycle = (
  entry: DockerLifecycleLogEntry
): Effect.Effect<void> =>
  Effect.annotateLogs(
    Effect.log(`[Docker] Container ${entry.event}: ${entry.container_id}`),
    {
      type: "docker_lifecycle",
      event: entry.event,
      container_id: entry.container_id,
      ...(entry.job_id && { job_id: entry.job_id }),
      ...(entry.exit_code !== undefined && { exit_code: entry.exit_code }),
      ...(entry.duration_ms !== undefined && { duration_ms: entry.duration_ms }),
      ...(entry.image && { image: entry.image }),
      ...(entry.error && { error: entry.error }),
    }
  );

// Live implementation using Docker Engine API
export const DockerServiceLive = Layer.succeed(DockerService, {
  createContainer: (config: ContainerConfig) =>
    withRetry(
      Effect.gen(function* () {
        const startTime = yield* Clock.currentTimeMillis;
        const jobId = config.labels?.["ccphone.job_id"];

        const body = {
          Image: config.image,
          Cmd: config.cmd,
          WorkingDir: config.workdir ?? "/workspace",
          Env: config.env
            ? Object.entries(config.env).map(([k, v]) => `${k}=${v}`)
            : [],
          Labels: {
            "ccphone.managed": "true",
            ...config.labels,
          },
          // Security defaults from PRD
          NetworkDisabled: true,
          HostConfig: {
            AutoRemove: true,
            ReadonlyRootfs: true,
            Memory: DOCKER_RESOURCE_LIMITS.memoryBytes,
            NanoCpus: DOCKER_RESOURCE_LIMITS.cpuCount * 1_000_000_000,
            PidsLimit: DOCKER_RESOURCE_LIMITS.pidsLimit,
            // Tmpfs mount for /workspace to allow writing in read-only rootfs
            Tmpfs: {
              "/workspace": "rw,noexec,nosuid,size=100m",
            },
          },
        };

        const response = yield* dockerFetch("/containers/create", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });

        const data = yield* parseDockerResponse<DockerCreateResponse>(
          response,
          "create container"
        );

        const endTime = yield* Clock.currentTimeMillis;

        // Log container creation lifecycle event
        yield* logContainerLifecycle({
          event: "create",
          container_id: shortContainerId(data.Id),
          job_id: jobId,
          image: config.image,
          duration_ms: endTime - startTime,
        });

        return {
          id: data.Id,
          image: config.image,
          state: "created" as const,
        };
      }),
      "createContainer"
    ),

  startContainer: (containerId: string) =>
    withRetry(
      Effect.gen(function* () {
        const startTime = yield* Clock.currentTimeMillis;

        const response = yield* dockerFetch(
          `/containers/${containerId}/start`,
          { method: "POST" }
        );

        if (!response.ok && response.status !== 304) {
          // 304 means already started
          const errorText = yield* Effect.tryPromise({
            try: () => response.text(),
            catch: () => new DockerContainerError("Failed to read error", containerId),
          });

          // Log failed start attempt
          yield* logContainerLifecycle({
            event: "start",
            container_id: shortContainerId(containerId),
            error: errorText,
          });

          return yield* Effect.fail(
            new DockerContainerError(
              `Failed to start container: ${errorText}`,
              containerId
            )
          );
        }

        const endTime = yield* Clock.currentTimeMillis;

        // Log successful container start
        yield* logContainerLifecycle({
          event: "start",
          container_id: shortContainerId(containerId),
          duration_ms: endTime - startTime,
        });
      }).pipe(Effect.asVoid),
      "startContainer"
    ),

  stopContainer: (containerId: string, timeoutSeconds = 10) =>
    withRetry(
      Effect.gen(function* () {
        const startTime = yield* Clock.currentTimeMillis;

        const response = yield* dockerFetch(
          `/containers/${containerId}/stop?t=${timeoutSeconds}`,
          { method: "POST" }
        );

        if (!response.ok && response.status !== 304 && response.status !== 404) {
          // 304 = already stopped, 404 = doesn't exist (already removed by AutoRemove)
          const errorText = yield* Effect.tryPromise({
            try: () => response.text(),
            catch: () => new DockerContainerError("Failed to read error", containerId),
          });

          // Log failed stop attempt
          yield* logContainerLifecycle({
            event: "stop",
            container_id: shortContainerId(containerId),
            error: errorText,
          });

          return yield* Effect.fail(
            new DockerContainerError(
              `Failed to stop container: ${errorText}`,
              containerId
            )
          );
        }

        const endTime = yield* Clock.currentTimeMillis;

        // Log successful container stop
        yield* logContainerLifecycle({
          event: "stop",
          container_id: shortContainerId(containerId),
          duration_ms: endTime - startTime,
        });
      }).pipe(Effect.asVoid),
      "stopContainer"
    ),

  removeContainer: (containerId: string) =>
    withRetry(
      Effect.gen(function* () {
        const startTime = yield* Clock.currentTimeMillis;

        const response = yield* dockerFetch(
          `/containers/${containerId}?force=true`,
          { method: "DELETE" }
        );

        if (!response.ok && response.status !== 404) {
          // 404 = doesn't exist (already removed by AutoRemove)
          const errorText = yield* Effect.tryPromise({
            try: () => response.text(),
            catch: () => new DockerContainerError("Failed to read error", containerId),
          });

          // Log failed remove attempt
          yield* logContainerLifecycle({
            event: "remove",
            container_id: shortContainerId(containerId),
            error: errorText,
          });

          return yield* Effect.fail(
            new DockerContainerError(
              `Failed to remove container: ${errorText}`,
              containerId
            )
          );
        }

        const endTime = yield* Clock.currentTimeMillis;

        // Log successful container removal
        yield* logContainerLifecycle({
          event: "remove",
          container_id: shortContainerId(containerId),
          duration_ms: endTime - startTime,
        });
      }).pipe(Effect.asVoid),
      "removeContainer"
    ),

  waitForContainer: (containerId: string) =>
    withRetry(
      Effect.gen(function* () {
        const startTime = yield* Clock.currentTimeMillis;

        const response = yield* dockerFetch(
          `/containers/${containerId}/wait`,
          { method: "POST" }
        );

        const data = yield* parseDockerResponse<DockerWaitResponse>(
          response,
          "wait for container"
        );

        const endTime = yield* Clock.currentTimeMillis;

        // Log container wait completion with exit code
        yield* logContainerLifecycle({
          event: "wait",
          container_id: shortContainerId(containerId),
          exit_code: data.StatusCode,
          duration_ms: endTime - startTime,
        });

        return data.StatusCode;
      }),
      "waitForContainer"
    ),

  getContainerLogs: (containerId: string) =>
    withRetry(
      Effect.gen(function* () {
        // Docker logs API returns multiplexed stdout/stderr
        // For simplicity, we fetch them separately
        const stdoutResponse = yield* dockerFetch(
          `/containers/${containerId}/logs?stdout=true&stderr=false`
        );
        const stderrResponse = yield* dockerFetch(
          `/containers/${containerId}/logs?stdout=false&stderr=true`
        );

        const stdout = yield* Effect.tryPromise({
          try: () => stdoutResponse.text(),
          catch: () => new DockerContainerError("Failed to read stdout", containerId),
        });
        const stderr = yield* Effect.tryPromise({
          try: () => stderrResponse.text(),
          catch: () => new DockerContainerError("Failed to read stderr", containerId),
        });

        // Docker prepends 8-byte header to each line, strip them
        const stripDockerHeaders = (text: string): string => {
          // Each frame has 8 byte header: [stream type (1), 0, 0, 0, size (4 big-endian)]
          // For text logs, we can use a simple approach - strip non-printable prefix
          return text.replace(/[\x00-\x08]/g, "");
        };

        return {
          stdout: stripDockerHeaders(stdout),
          stderr: stripDockerHeaders(stderr),
        };
      }),
      "getContainerLogs"
    ),

  inspectContainer: (containerId: string) =>
    withRetry(
      Effect.gen(function* () {
        const response = yield* dockerFetch(`/containers/${containerId}/json`);
        const data = yield* parseDockerResponse<DockerInspectResponse>(
          response,
          "inspect container"
        );

        return {
          id: data.Id,
          image: data.Config.Image,
          state: mapDockerState(data.State.Status),
          exitCode: data.State.ExitCode,
        };
      }),
      "inspectContainer"
    ),

  listContainers: (labelFilter?: Record<string, string>) =>
    withRetry(
      Effect.gen(function* () {
        const baseLabels = ["ccphone.managed=true"];
        const additionalLabels = labelFilter
          ? Object.entries(labelFilter).map(([k, v]) => `${k}=${v}`)
          : [];
        const filters = {
          label: [...baseLabels, ...additionalLabels],
        };

        const response = yield* dockerFetch(
          `/containers/json?all=true&filters=${encodeURIComponent(JSON.stringify(filters))}`
        );

        const data = yield* parseDockerResponse<DockerListResponse[]>(
          response,
          "list containers"
        );

        return data.map((c) => ({
          id: c.Id,
          image: c.Image,
          state: mapDockerState(c.State),
        }));
      }),
      "listContainers"
    ),

  ping: () =>
    withRetry(
      Effect.gen(function* () {
        const response = yield* dockerFetch("/_ping");
        return response.ok;
      }),
      "ping"
    ),

  runContainer: (config: RunContainerConfig): Effect.Effect<ContainerResult, DockerError> =>
    Effect.gen(function* () {
      const runStartTime = yield* Clock.currentTimeMillis;
      const jobId = config.labels?.["ccphone.job_id"];

      // Default timeout of 5 minutes if not specified
      const timeoutSeconds = config.timeoutSeconds ?? 300;
      const timeoutDuration = Duration.seconds(timeoutSeconds);

      // Create container WITHOUT AutoRemove so we can get logs after exit
      const createBody = {
        Image: config.image,
        Cmd: config.cmd,
        WorkingDir: config.workdir ?? "/workspace",
        Env: config.env
          ? Object.entries(config.env).map(([k, v]) => `${k}=${v}`)
          : [],
        Labels: {
          "ccphone.managed": "true",
          ...config.labels,
        },
        NetworkDisabled: true,
        HostConfig: {
          // Note: AutoRemove is false so we can get logs after container exits
          AutoRemove: false,
          ReadonlyRootfs: true,
          Memory: DOCKER_RESOURCE_LIMITS.memoryBytes,
          NanoCpus: DOCKER_RESOURCE_LIMITS.cpuCount * 1_000_000_000,
          PidsLimit: DOCKER_RESOURCE_LIMITS.pidsLimit,
          Tmpfs: {
            "/workspace": "rw,noexec,nosuid,size=100m",
          },
        },
      };

      // Create container with retry for transient errors
      const createStartTime = yield* Clock.currentTimeMillis;
      const createResponse = yield* withRetry(
        dockerFetch("/containers/create", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(createBody),
        }),
        "runContainer.create"
      );

      const createData = yield* parseDockerResponse<DockerCreateResponse>(
        createResponse,
        "create container"
      );

      const containerId = createData.Id;
      const createEndTime = yield* Clock.currentTimeMillis;

      // Log container creation
      yield* logContainerLifecycle({
        event: "create",
        container_id: shortContainerId(containerId),
        job_id: jobId,
        image: config.image,
        duration_ms: createEndTime - createStartTime,
      });

      // Start container with retry for transient errors
      const startStartTime = yield* Clock.currentTimeMillis;
      const startResponse = yield* withRetry(
        dockerFetch(
          `/containers/${containerId}/start`,
          { method: "POST" }
        ),
        "runContainer.start"
      );

      if (!startResponse.ok && startResponse.status !== 304) {
        const errorText = yield* Effect.tryPromise({
          try: () => startResponse.text(),
          catch: () => new DockerContainerError("Failed to read error", containerId),
        });

        // Log failed start
        yield* logContainerLifecycle({
          event: "start",
          container_id: shortContainerId(containerId),
          job_id: jobId,
          error: errorText,
        });

        return yield* Effect.fail(
          new DockerContainerError(`Failed to start container: ${errorText}`, containerId)
        );
      }

      const startEndTime = yield* Clock.currentTimeMillis;

      // Log successful start
      yield* logContainerLifecycle({
        event: "start",
        container_id: shortContainerId(containerId),
        job_id: jobId,
        duration_ms: startEndTime - startStartTime,
      });

      // Wait for container with timeout (retry inside wait effect)
      const waitStartTime = yield* Clock.currentTimeMillis;
      const waitEffect = withRetry(
        Effect.gen(function* () {
          const waitResponse = yield* dockerFetch(
            `/containers/${containerId}/wait`,
            { method: "POST" }
          );
          const waitData = yield* parseDockerResponse<DockerWaitResponse>(
            waitResponse,
            "wait for container"
          );
          return waitData.StatusCode;
        }),
        "runContainer.wait"
      );

      const waitResult = yield* waitEffect.pipe(
        Effect.timeout(timeoutDuration),
        Effect.map(Option.some),
        Effect.catchTag("TimeoutException", () => Effect.succeed(Option.none<number>()))
      );

      // Handle timeout - force kill, clean up, and return error
      if (Option.isNone(waitResult)) {
        const timeoutTime = yield* Clock.currentTimeMillis;

        // Log timeout event
        yield* logContainerLifecycle({
          event: "timeout",
          container_id: shortContainerId(containerId),
          job_id: jobId,
          duration_ms: timeoutTime - waitStartTime,
          error: `Exceeded timeout of ${timeoutSeconds}s`,
        });

        // Stop the container forcefully (no retry - cleanup should be best effort)
        yield* dockerFetch(`/containers/${containerId}/stop?t=5`, { method: "POST" }).pipe(
          Effect.catchAll(() => Effect.succeed(undefined as unknown as Response))
        );

        // Log stop after timeout
        yield* logContainerLifecycle({
          event: "stop",
          container_id: shortContainerId(containerId),
          job_id: jobId,
        });

        // Clean up: remove container (no retry - cleanup should be best effort)
        yield* dockerFetch(`/containers/${containerId}?force=true`, { method: "DELETE" }).pipe(
          Effect.catchAll(() => Effect.succeed(undefined as unknown as Response))
        );

        // Log removal after timeout
        yield* logContainerLifecycle({
          event: "remove",
          container_id: shortContainerId(containerId),
          job_id: jobId,
        });

        return yield* Effect.fail(
          new DockerTimeoutError(
            `Container exceeded timeout of ${timeoutSeconds} seconds`,
            containerId,
            timeoutSeconds
          )
        );
      }

      const exitCode = waitResult.value;
      const waitEndTime = yield* Clock.currentTimeMillis;

      // Log wait completion with exit code
      yield* logContainerLifecycle({
        event: "wait",
        container_id: shortContainerId(containerId),
        job_id: jobId,
        exit_code: exitCode,
        duration_ms: waitEndTime - waitStartTime,
      });

      // Get container logs with retry (container is still available since AutoRemove=false)
      const logs = yield* withRetry(
        Effect.gen(function* () {
          const stdoutResponse = yield* dockerFetch(
            `/containers/${containerId}/logs?stdout=true&stderr=false`
          );
          const stderrResponse = yield* dockerFetch(
            `/containers/${containerId}/logs?stdout=false&stderr=true`
          );

          const stdout = yield* Effect.tryPromise({
            try: () => stdoutResponse.text(),
            catch: () => new DockerContainerError("Failed to read stdout", containerId),
          });
          const stderr = yield* Effect.tryPromise({
            try: () => stderrResponse.text(),
            catch: () => new DockerContainerError("Failed to read stderr", containerId),
          });

          const stripDockerHeaders = (text: string): string => {
            return text.replace(/[\x00-\x08]/g, "");
          };

          return {
            stdout: stripDockerHeaders(stdout),
            stderr: stripDockerHeaders(stderr),
          };
        }),
        "runContainer.logs"
      ).pipe(
        Effect.catchAll(() =>
          Effect.succeed({ stdout: "", stderr: "Failed to capture output" })
        )
      );

      // Clean up: remove container after getting logs (no retry - cleanup should be best effort)
      const removeStartTime = yield* Clock.currentTimeMillis;
      yield* dockerFetch(`/containers/${containerId}?force=true`, { method: "DELETE" }).pipe(
        Effect.catchAll(() => Effect.succeed(undefined as unknown as Response))
      );
      const removeEndTime = yield* Clock.currentTimeMillis;

      // Log container removal
      yield* logContainerLifecycle({
        event: "remove",
        container_id: shortContainerId(containerId),
        job_id: jobId,
        duration_ms: removeEndTime - removeStartTime,
      });

      return {
        containerId,
        exitCode,
        stdout: logs.stdout,
        stderr: logs.stderr,
      };
    }),
});
