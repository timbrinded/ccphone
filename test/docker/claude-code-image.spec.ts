import { describe, test, expect, beforeAll, afterAll } from "bun:test";

/**
 * Integration tests for the Claude Code Docker image.
 * These tests verify the image can be built and run correctly.
 *
 * Note: These tests require Docker to be available and may take some time
 * to build the image on first run.
 */

const IMAGE_NAME = "ccphone-claude-code:test";
const DOCKERFILE_PATH = "./docker/claude-code";

// Track if we built the image (for cleanup)
let imageBuilt = false;

/**
 * Check if Docker is available
 */
async function isDockerAvailable(): Promise<boolean> {
  try {
    const proc = Bun.spawn(["docker", "info"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    await proc.exited;
    return proc.exitCode === 0;
  } catch {
    return false;
  }
}

/**
 * Build the Docker image
 */
async function buildImage(): Promise<{ success: boolean; output: string }> {
  const proc = Bun.spawn(
    ["docker", "build", "-t", IMAGE_NAME, DOCKERFILE_PATH],
    {
      stdout: "pipe",
      stderr: "pipe",
      cwd: process.cwd(),
    }
  );

  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);

  await proc.exited;

  return {
    success: proc.exitCode === 0,
    output: stdout + stderr,
  };
}

/**
 * Run a command in the Docker container
 */
async function runInContainer(
  cmd: string[]
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(
    [
      "docker",
      "run",
      "--rm",
      "--network=none", // No network access (matches production security)
      IMAGE_NAME,
      ...cmd,
    ],
    {
      stdout: "pipe",
      stderr: "pipe",
    }
  );

  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);

  await proc.exited;

  return {
    exitCode: proc.exitCode ?? -1,
    stdout,
    stderr,
  };
}

/**
 * Remove the Docker image
 */
async function removeImage(): Promise<void> {
  const proc = Bun.spawn(["docker", "rmi", "-f", IMAGE_NAME], {
    stdout: "pipe",
    stderr: "pipe",
  });
  await proc.exited;
}

describe("Claude Code Docker Image", () => {
  let dockerAvailable = false;

  beforeAll(async () => {
    dockerAvailable = await isDockerAvailable();
    if (!dockerAvailable) {
      console.log("Skipping Docker tests - Docker is not available");
      return;
    }

    // Build the image
    console.log("Building Docker image...");
    const buildResult = await buildImage();
    if (!buildResult.success) {
      console.log("Build output:", buildResult.output);
      throw new Error("Failed to build Docker image");
    }
    imageBuilt = true;
    console.log("Docker image built successfully");
  }, 120000); // 2 minute timeout for image build

  afterAll(async () => {
    if (imageBuilt) {
      console.log("Cleaning up Docker image...");
      await removeImage();
    }
  });

  test("Docker image builds successfully", () => {
    if (!dockerAvailable) {
      console.log("Skipped: Docker not available");
      return;
    }
    // The beforeAll hook already verified this
    expect(imageBuilt).toBe(true);
  });

  test("Container runs claude --version successfully", async () => {
    if (!dockerAvailable) {
      console.log("Skipped: Docker not available");
      return;
    }

    const result = await runInContainer(["claude", "--version"]);

    expect(result.exitCode).toBe(0);
    // Claude Code version output should contain version number
    expect(result.stdout).toMatch(/\d+\.\d+/);
  }, 30000);

  test("Container runs as non-root user 'claude'", async () => {
    if (!dockerAvailable) {
      console.log("Skipped: Docker not available");
      return;
    }

    const result = await runInContainer(["whoami"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("claude");
  }, 30000);

  test("Container has /workspace directory writable", async () => {
    if (!dockerAvailable) {
      console.log("Skipped: Docker not available");
      return;
    }

    // Test that we can write to /workspace
    // Note: In production, /workspace is mounted as tmpfs
    const result = await runInContainer([
      "sh",
      "-c",
      "touch /workspace/test.txt && echo 'success'",
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("success");
  }, 30000);

  test("Container has node available", async () => {
    if (!dockerAvailable) {
      console.log("Skipped: Docker not available");
      return;
    }

    const result = await runInContainer(["node", "--version"]);

    expect(result.exitCode).toBe(0);
    // Should be Node 20.x
    expect(result.stdout).toMatch(/v20\.\d+\.\d+/);
  }, 30000);

  test("Container has git available", async () => {
    if (!dockerAvailable) {
      console.log("Skipped: Docker not available");
      return;
    }

    const result = await runInContainer(["git", "--version"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/git version \d+\.\d+/);
  }, 30000);

  test("Claude Code CLI is available in PATH", async () => {
    if (!dockerAvailable) {
      console.log("Skipped: Docker not available");
      return;
    }

    const result = await runInContainer(["which", "claude"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toContain("claude");
  }, 30000);

  test("Working directory is /workspace", async () => {
    if (!dockerAvailable) {
      console.log("Skipped: Docker not available");
      return;
    }

    const result = await runInContainer(["pwd"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("/workspace");
  }, 30000);
});
