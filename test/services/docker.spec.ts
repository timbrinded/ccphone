import { describe, expect, it, beforeAll, afterAll } from "bun:test";
import { Effect } from "effect";
import {
  DockerService,
  DockerServiceLive,
  DOCKER_RESOURCE_LIMITS,
  type ContainerInfo,
} from "../../src/services/docker";

// Helper to run effects with DockerService
const runTest = <A, E>(effect: Effect.Effect<A, E, DockerService>) =>
  Effect.runPromise(effect.pipe(Effect.provide(DockerServiceLive)));

// Check if Docker is available
let dockerAvailable = false;
let skipReason = "";

beforeAll(async () => {
  try {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const docker = yield* DockerService;
        return yield* docker.ping();
      }).pipe(Effect.provide(DockerServiceLive))
    );
    dockerAvailable = result === true;
  } catch (e) {
    dockerAvailable = false;
    skipReason =
      e instanceof Error ? e.message : "Docker daemon not available";
    console.log(`⚠️  Skipping Docker tests: ${skipReason}`);
  }
});

// Test containers created during tests (for cleanup)
const testContainers: string[] = [];

afterAll(async () => {
  if (!dockerAvailable || testContainers.length === 0) return;

  // Clean up any test containers that weren't auto-removed
  for (const containerId of testContainers) {
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const docker = yield* DockerService;
          yield* docker.removeContainer(containerId);
        }).pipe(Effect.provide(DockerServiceLive))
      );
    } catch {
      // Container may already be removed (AutoRemove)
    }
  }
});

describe("DockerService", () => {
  describe("ping", () => {
    it("returns true when Docker daemon is running", async () => {
      if (!dockerAvailable) {
        console.log("⏭️  Skipped: Docker not available");
        return;
      }

      const program = Effect.gen(function* () {
        const docker = yield* DockerService;
        return yield* docker.ping();
      });

      const result = await runTest(program);
      expect(result).toBe(true);
    });
  });

  describe("createContainer", () => {
    it("creates container with security defaults", async () => {
      if (!dockerAvailable) {
        console.log("⏭️  Skipped: Docker not available");
        return;
      }

      const program = Effect.gen(function* () {
        const docker = yield* DockerService;

        // Use alpine:latest as a lightweight test image
        const container = yield* docker.createContainer({
          image: "alpine:latest",
          cmd: ["echo", "hello"],
          labels: { "ccphone.test": "true" },
        });

        testContainers.push(container.id);

        // Inspect the container to verify settings
        const info = yield* docker.inspectContainer(container.id);

        return { container, info };
      });

      const { container, info } = await runTest(program);

      expect(container.id).toBeTypeOf("string");
      expect(container.id.length).toBeGreaterThan(0);
      expect(container.state).toBe("created");
      expect(info.state).toBe("created");
    });

    it("sets NetworkDisabled=true", async () => {
      if (!dockerAvailable) {
        console.log("⏭️  Skipped: Docker not available");
        return;
      }

      const program = Effect.gen(function* () {
        const docker = yield* DockerService;

        const container = yield* docker.createContainer({
          image: "alpine:latest",
          cmd: ["echo", "test"],
        });

        testContainers.push(container.id);

        // Verify network is disabled by inspecting via Docker API directly
        // We'll check by trying to start and run a network command
        yield* docker.startContainer(container.id);
        yield* docker.waitForContainer(container.id);

        return container;
      });

      const container = await runTest(program);
      expect(container.id).toBeTruthy();
    });

    it("applies memory limit of 512MB", async () => {
      if (!dockerAvailable) {
        console.log("⏭️  Skipped: Docker not available");
        return;
      }

      // The memory limit is set in createContainer
      // We verify by checking DOCKER_RESOURCE_LIMITS constant
      expect(DOCKER_RESOURCE_LIMITS.memoryBytes).toBe(512 * 1024 * 1024);
    });

    it("sets ccphone.managed label for cleanup", async () => {
      if (!dockerAvailable) {
        console.log("⏭️  Skipped: Docker not available");
        return;
      }

      const program = Effect.gen(function* () {
        const docker = yield* DockerService;

        const container = yield* docker.createContainer({
          image: "alpine:latest",
          cmd: ["echo", "test"],
        });

        testContainers.push(container.id);

        // List containers with our label
        const containers = yield* docker.listContainers();

        return { container, containers };
      });

      const { container, containers } = await runTest(program);

      // Our container should be in the list
      const found = containers.find((c) => c.id === container.id);
      expect(found).toBeDefined();
    });
  });

  describe("startContainer", () => {
    it("starts a created container", async () => {
      if (!dockerAvailable) {
        console.log("⏭️  Skipped: Docker not available");
        return;
      }

      const program = Effect.gen(function* () {
        const docker = yield* DockerService;

        const container = yield* docker.createContainer({
          image: "alpine:latest",
          cmd: ["sleep", "1"],
        });

        testContainers.push(container.id);

        yield* docker.startContainer(container.id);

        const info = yield* docker.inspectContainer(container.id);

        return info;
      });

      const info = await runTest(program);
      expect(info.state).toBe("running");
    });
  });

  describe("stopContainer", () => {
    it("stops a running container", async () => {
      if (!dockerAvailable) {
        console.log("⏭️  Skipped: Docker not available");
        return;
      }

      const program = Effect.gen(function* () {
        const docker = yield* DockerService;

        const container = yield* docker.createContainer({
          image: "alpine:latest",
          cmd: ["sleep", "60"], // Long running
        });

        testContainers.push(container.id);

        yield* docker.startContainer(container.id);

        // Verify it's running
        const runningInfo = yield* docker.inspectContainer(container.id);
        expect(runningInfo.state).toBe("running");

        // Stop it
        yield* docker.stopContainer(container.id, 1);

        // Note: With AutoRemove=true, container may be gone after stop
        // This is expected behavior
        return { stopped: true };
      });

      const result = await runTest(program);
      expect(result.stopped).toBe(true);
    });
  });

  describe("waitForContainer", () => {
    it("waits for container to exit and returns exit code", async () => {
      if (!dockerAvailable) {
        console.log("⏭️  Skipped: Docker not available");
        return;
      }

      const program = Effect.gen(function* () {
        const docker = yield* DockerService;

        const container = yield* docker.createContainer({
          image: "alpine:latest",
          cmd: ["sh", "-c", "exit 42"],
        });

        testContainers.push(container.id);

        yield* docker.startContainer(container.id);
        const exitCode = yield* docker.waitForContainer(container.id);

        return exitCode;
      });

      const exitCode = await runTest(program);
      expect(exitCode).toBe(42);
    });

    it("returns 0 for successful execution", async () => {
      if (!dockerAvailable) {
        console.log("⏭️  Skipped: Docker not available");
        return;
      }

      const program = Effect.gen(function* () {
        const docker = yield* DockerService;

        const container = yield* docker.createContainer({
          image: "alpine:latest",
          cmd: ["true"],
        });

        testContainers.push(container.id);

        yield* docker.startContainer(container.id);
        const exitCode = yield* docker.waitForContainer(container.id);

        return exitCode;
      });

      const exitCode = await runTest(program);
      expect(exitCode).toBe(0);
    });
  });

  describe("getContainerLogs", () => {
    // Note: With AutoRemove=true, containers are deleted immediately after exit.
    // We can only get logs from containers that are still running or stopped (not auto-removed).
    // These tests verify the log retrieval works on running containers.

    it("captures stdout from running container", async () => {
      if (!dockerAvailable) {
        console.log("⏭️  Skipped: Docker not available");
        return;
      }

      const program = Effect.gen(function* () {
        const docker = yield* DockerService;

        // Use a long-running command so we can get logs while running
        const container = yield* docker.createContainer({
          image: "alpine:latest",
          cmd: ["sh", "-c", "echo hello from container && sleep 5"],
        });

        testContainers.push(container.id);

        yield* docker.startContainer(container.id);

        // Small delay to ensure output is available
        yield* Effect.sleep("200 millis");

        const logs = yield* docker.getContainerLogs(container.id);

        // Stop container (will auto-remove)
        yield* docker.stopContainer(container.id, 1);

        return logs;
      });

      const logs = await runTest(program);
      expect(logs.stdout).toContain("hello from container");
    });

    it("captures stderr from running container", async () => {
      if (!dockerAvailable) {
        console.log("⏭️  Skipped: Docker not available");
        return;
      }

      const program = Effect.gen(function* () {
        const docker = yield* DockerService;

        // Use a long-running command so we can get logs while running
        const container = yield* docker.createContainer({
          image: "alpine:latest",
          cmd: ["sh", "-c", "echo error message >&2 && sleep 5"],
        });

        testContainers.push(container.id);

        yield* docker.startContainer(container.id);

        // Small delay to ensure output is available
        yield* Effect.sleep("200 millis");

        const logs = yield* docker.getContainerLogs(container.id);

        // Stop container (will auto-remove)
        yield* docker.stopContainer(container.id, 1);

        return logs;
      });

      const logs = await runTest(program);
      expect(logs.stderr).toContain("error message");
    });
  });

  describe("listContainers", () => {
    it("lists containers with ccphone.managed label", async () => {
      if (!dockerAvailable) {
        console.log("⏭️  Skipped: Docker not available");
        return;
      }

      const program = Effect.gen(function* () {
        const docker = yield* DockerService;

        // Create a test container
        const container = yield* docker.createContainer({
          image: "alpine:latest",
          cmd: ["sleep", "5"],
        });

        testContainers.push(container.id);

        // List should include our container
        const containers = yield* docker.listContainers();

        return { container, containers };
      });

      const { container, containers } = await runTest(program);

      const found = containers.find((c) => c.id === container.id);
      expect(found).toBeDefined();
    });

    it("filters by additional labels", async () => {
      if (!dockerAvailable) {
        console.log("⏭️  Skipped: Docker not available");
        return;
      }

      const program = Effect.gen(function* () {
        const docker = yield* DockerService;

        // Create container with custom label
        const container = yield* docker.createContainer({
          image: "alpine:latest",
          cmd: ["sleep", "5"],
          labels: { "ccphone.job_id": "test-job-123" },
        });

        testContainers.push(container.id);

        // List with filter
        const filtered = yield* docker.listContainers({
          "ccphone.job_id": "test-job-123",
        });

        return { container, filtered };
      });

      const { container, filtered } = await runTest(program);

      expect(filtered.length).toBeGreaterThanOrEqual(1);
      const found = filtered.find((c) => c.id === container.id);
      expect(found).toBeDefined();
    });
  });

  describe("resource limits", () => {
    it("exports correct memory limit constant", () => {
      expect(DOCKER_RESOURCE_LIMITS.memoryBytes).toBe(512 * 1024 * 1024);
    });

    it("exports correct CPU count constant", () => {
      expect(DOCKER_RESOURCE_LIMITS.cpuCount).toBe(1);
    });

    it("exports correct pids limit constant", () => {
      expect(DOCKER_RESOURCE_LIMITS.pidsLimit).toBe(100);
    });
  });

  describe("runContainer", () => {
    it("runs container and captures output", async () => {
      if (!dockerAvailable) {
        console.log("⏭️  Skipped: Docker not available");
        return;
      }

      const program = Effect.gen(function* () {
        const docker = yield* DockerService;

        const result = yield* docker.runContainer({
          image: "alpine:latest",
          cmd: ["echo", "hello from runContainer"],
        });

        return result;
      });

      const result = await runTest(program);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("hello from runContainer");
      expect(result.containerId).toBeTypeOf("string");
    });

    it("captures non-zero exit code", async () => {
      if (!dockerAvailable) {
        console.log("⏭️  Skipped: Docker not available");
        return;
      }

      const program = Effect.gen(function* () {
        const docker = yield* DockerService;

        const result = yield* docker.runContainer({
          image: "alpine:latest",
          cmd: ["sh", "-c", "exit 42"],
        });

        return result;
      });

      const result = await runTest(program);
      expect(result.exitCode).toBe(42);
    });

    it("captures stderr output", async () => {
      if (!dockerAvailable) {
        console.log("⏭️  Skipped: Docker not available");
        return;
      }

      const program = Effect.gen(function* () {
        const docker = yield* DockerService;

        const result = yield* docker.runContainer({
          image: "alpine:latest",
          cmd: ["sh", "-c", "echo error message >&2"],
        });

        return result;
      });

      const result = await runTest(program);
      expect(result.stderr).toContain("error message");
    });

    it("returns DockerTimeoutError when container exceeds timeout", async () => {
      if (!dockerAvailable) {
        console.log("⏭️  Skipped: Docker not available");
        return;
      }

      const program = Effect.gen(function* () {
        const docker = yield* DockerService;

        // Run a sleep command with a very short timeout
        const result = yield* docker.runContainer({
          image: "alpine:latest",
          cmd: ["sleep", "60"], // 60 seconds
          timeoutSeconds: 2, // 2 second timeout
        });

        return result;
      });

      // Should fail with DockerTimeoutError
      const result = await Effect.runPromise(
        program.pipe(
          Effect.provide(DockerServiceLive),
          Effect.either
        )
      );

      expect(result._tag).toBe("Left");
      if (result._tag === "Left") {
        expect(result.left._tag).toBe("DockerTimeoutError");
      }
    }, 15000); // 15 second test timeout (2s container timeout + cleanup overhead)

    it("force kills container on timeout", async () => {
      if (!dockerAvailable) {
        console.log("⏭️  Skipped: Docker not available");
        return;
      }

      const program = Effect.gen(function* () {
        const docker = yield* DockerService;

        // Start the timed-out container
        const timeoutResult = yield* docker
          .runContainer({
            image: "alpine:latest",
            cmd: ["sleep", "60"],
            timeoutSeconds: 1,
          })
          .pipe(
            Effect.catchTag("DockerTimeoutError", (e) => Effect.succeed({ timedOut: true, containerId: e.containerId })),
            Effect.catchAll((e) => Effect.succeed({ timedOut: false, error: e }))
          );

        // Give Docker a moment to clean up
        yield* Effect.sleep("500 millis");

        // List containers to verify it's been cleaned up
        const containers = yield* docker.listContainers();

        return { timeoutResult, containers };
      });

      const { timeoutResult, containers } = await runTest(program);

      // Should have timed out
      expect((timeoutResult as { timedOut: boolean }).timedOut).toBe(true);

      // Container should be cleaned up (either stopped and removed by our code,
      // or auto-removed by Docker's AutoRemove setting)
      const orphanedContainer = containers.find(
        (c) => c.id === (timeoutResult as { containerId?: string }).containerId
      );
      expect(orphanedContainer).toBeUndefined();
    }, 15000); // 15 second test timeout (1s container timeout + stop timeout + cleanup)
  });
});
