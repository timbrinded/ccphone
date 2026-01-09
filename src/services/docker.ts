import { Context, Effect, Layer, Duration, Option } from "effect";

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

// Live implementation using Docker Engine API
export const DockerServiceLive = Layer.succeed(DockerService, {
  createContainer: (config: ContainerConfig) =>
    Effect.gen(function* () {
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

      return {
        id: data.Id,
        image: config.image,
        state: "created" as const,
      };
    }),

  startContainer: (containerId: string) =>
    Effect.gen(function* () {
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
        return yield* Effect.fail(
          new DockerContainerError(
            `Failed to start container: ${errorText}`,
            containerId
          )
        );
      }
    }).pipe(Effect.asVoid),

  stopContainer: (containerId: string, timeoutSeconds = 10) =>
    Effect.gen(function* () {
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
        return yield* Effect.fail(
          new DockerContainerError(
            `Failed to stop container: ${errorText}`,
            containerId
          )
        );
      }
    }).pipe(Effect.asVoid),

  removeContainer: (containerId: string) =>
    Effect.gen(function* () {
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
        return yield* Effect.fail(
          new DockerContainerError(
            `Failed to remove container: ${errorText}`,
            containerId
          )
        );
      }
    }).pipe(Effect.asVoid),

  waitForContainer: (containerId: string) =>
    Effect.gen(function* () {
      const response = yield* dockerFetch(
        `/containers/${containerId}/wait`,
        { method: "POST" }
      );

      const data = yield* parseDockerResponse<DockerWaitResponse>(
        response,
        "wait for container"
      );

      return data.StatusCode;
    }),

  getContainerLogs: (containerId: string) =>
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

  inspectContainer: (containerId: string) =>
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

  listContainers: (labelFilter?: Record<string, string>) =>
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

  ping: () =>
    Effect.gen(function* () {
      const response = yield* dockerFetch("/_ping");
      return response.ok;
    }),

  runContainer: (config: RunContainerConfig): Effect.Effect<ContainerResult, DockerError> =>
    Effect.gen(function* () {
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

      const createResponse = yield* dockerFetch("/containers/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(createBody),
      });

      const createData = yield* parseDockerResponse<DockerCreateResponse>(
        createResponse,
        "create container"
      );

      const containerId = createData.Id;

      // Start container
      const startResponse = yield* dockerFetch(
        `/containers/${containerId}/start`,
        { method: "POST" }
      );

      if (!startResponse.ok && startResponse.status !== 304) {
        const errorText = yield* Effect.tryPromise({
          try: () => startResponse.text(),
          catch: () => new DockerContainerError("Failed to read error", containerId),
        });
        return yield* Effect.fail(
          new DockerContainerError(`Failed to start container: ${errorText}`, containerId)
        );
      }

      // Wait for container with timeout
      const waitEffect = Effect.gen(function* () {
        const waitResponse = yield* dockerFetch(
          `/containers/${containerId}/wait`,
          { method: "POST" }
        );
        const waitData = yield* parseDockerResponse<DockerWaitResponse>(
          waitResponse,
          "wait for container"
        );
        return waitData.StatusCode;
      });

      const waitResult = yield* waitEffect.pipe(
        Effect.timeout(timeoutDuration),
        Effect.map(Option.some),
        Effect.catchTag("TimeoutException", () => Effect.succeed(Option.none<number>()))
      );

      // Handle timeout - force kill, clean up, and return error
      if (Option.isNone(waitResult)) {
        // Stop the container forcefully
        yield* dockerFetch(`/containers/${containerId}/stop?t=5`, { method: "POST" }).pipe(
          Effect.catchAll(() => Effect.succeed(undefined as unknown as Response))
        );

        // Clean up: remove container
        yield* dockerFetch(`/containers/${containerId}?force=true`, { method: "DELETE" }).pipe(
          Effect.catchAll(() => Effect.succeed(undefined as unknown as Response))
        );

        return yield* Effect.fail(
          new DockerTimeoutError(
            `Container exceeded timeout of ${timeoutSeconds} seconds`,
            containerId,
            timeoutSeconds
          )
        );
      }

      const exitCode = waitResult.value;

      // Get container logs (container is still available since AutoRemove=false)
      const logs = yield* Effect.gen(function* () {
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
      }).pipe(
        Effect.catchAll(() =>
          Effect.succeed({ stdout: "", stderr: "Failed to capture output" })
        )
      );

      // Clean up: remove container after getting logs
      yield* dockerFetch(`/containers/${containerId}?force=true`, { method: "DELETE" }).pipe(
        Effect.catchAll(() => Effect.succeed(undefined as unknown as Response))
      );

      return {
        containerId,
        exitCode,
        stdout: logs.stdout,
        stderr: logs.stderr,
      };
    }),
});
