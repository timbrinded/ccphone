/**
 * Tests for docker-compose.yml configuration
 * These are validation tests that check the docker-compose file structure
 * without requiring Docker to be running.
 */

import { describe, test, expect, beforeAll } from "bun:test";
import { readFileSync, existsSync } from "node:fs";
import { parse as parseYaml } from "yaml";

describe("docker-compose.yml", () => {
  let composeConfig: any;
  const composeFilePath = "./docker-compose.yml";

  beforeAll(() => {
    const content = readFileSync(composeFilePath, "utf-8");
    composeConfig = parseYaml(content);
  });

  test("docker-compose.yml file exists", () => {
    expect(existsSync(composeFilePath)).toBe(true);
  });

  test("defines app service", () => {
    expect(composeConfig.services).toBeDefined();
    expect(composeConfig.services.app).toBeDefined();
  });

  test("defines claude-code-image service", () => {
    expect(composeConfig.services["claude-code-image"]).toBeDefined();
  });

  test("app service builds from root Dockerfile", () => {
    const app = composeConfig.services.app;
    expect(app.build).toBeDefined();
    expect(app.build.context).toBe(".");
    expect(app.build.dockerfile).toBe("Dockerfile");
  });

  test("claude-code-image builds from docker/claude-code", () => {
    const claudeCodeImage = composeConfig.services["claude-code-image"];
    expect(claudeCodeImage.build).toBeDefined();
    expect(claudeCodeImage.build.context).toBe("./docker/claude-code");
  });

  test("claude-code-image is tagged as ccphone-claude-code:latest", () => {
    const claudeCodeImage = composeConfig.services["claude-code-image"];
    expect(claudeCodeImage.image).toBe("ccphone-claude-code:latest");
  });

  test("app service mounts SQLite database volume", () => {
    const app = composeConfig.services.app;
    expect(app.volumes).toBeDefined();
    expect(Array.isArray(app.volumes)).toBe(true);

    // Check for data volume mount
    const hasDataVolume = app.volumes.some(
      (v: string) =>
        v.includes("ccphone-data:/data") || v.includes("ccphone-data")
    );
    expect(hasDataVolume).toBe(true);
  });

  test("app service mounts Docker socket", () => {
    const app = composeConfig.services.app;
    expect(app.volumes).toBeDefined();

    const hasDockerSocket = app.volumes.some((v: string) =>
      v.includes("/var/run/docker.sock")
    );
    expect(hasDockerSocket).toBe(true);
  });

  test("app service exposes port 3000", () => {
    const app = composeConfig.services.app;
    expect(app.ports).toBeDefined();
    expect(Array.isArray(app.ports)).toBe(true);

    // Port can be "3000:3000" or "${PORT:-3000}:3000" etc
    const hasPort3000 = app.ports.some((p: string) => p.includes("3000"));
    expect(hasPort3000).toBe(true);
  });

  test("app service has required environment variables", () => {
    const app = composeConfig.services.app;
    expect(app.environment).toBeDefined();
    expect(Array.isArray(app.environment)).toBe(true);

    const envVars = app.environment.map((e: string) => e.split("=")[0]);

    // Required env vars
    expect(envVars).toContain("DB_PATH");
    expect(envVars).toContain("PORT");
    expect(envVars).toContain("ANTHROPIC_API_KEY");
  });

  test("app service has optional environment variables with defaults", () => {
    const app = composeConfig.services.app;
    const envVars = app.environment.map((e: string) => e.split("=")[0]);

    // Optional env vars that should have defaults
    expect(envVars).toContain("MAX_CONCURRENCY");
    expect(envVars).toContain("JOB_TIMEOUT_SECONDS");
    expect(envVars).toContain("CORS_ORIGINS");
  });

  test("app service depends on claude-code-image", () => {
    const app = composeConfig.services.app;
    expect(app.depends_on).toBeDefined();

    // Check if depends on claude-code-image
    const dependsOnClaudeCode =
      app.depends_on["claude-code-image"] !== undefined ||
      (Array.isArray(app.depends_on) &&
        app.depends_on.includes("claude-code-image"));
    expect(dependsOnClaudeCode).toBe(true);
  });

  test("app service has healthcheck configured", () => {
    const app = composeConfig.services.app;
    expect(app.healthcheck).toBeDefined();
    expect(app.healthcheck.test).toBeDefined();
  });

  test("defines ccphone-data volume", () => {
    expect(composeConfig.volumes).toBeDefined();
    expect(composeConfig.volumes["ccphone-data"]).toBeDefined();
  });

  test("claude-code-image does not restart (build only)", () => {
    const claudeCodeImage = composeConfig.services["claude-code-image"];
    expect(claudeCodeImage.restart).toBe("no");
  });

  test("app service has restart policy", () => {
    const app = composeConfig.services.app;
    expect(app.restart).toBeDefined();
    expect(app.restart).toBe("unless-stopped");
  });
});

describe("Dockerfile", () => {
  const dockerfilePath = "./Dockerfile";

  test("Dockerfile exists", () => {
    expect(existsSync(dockerfilePath)).toBe(true);
  });

  test("Dockerfile uses bun base image", () => {
    const content = readFileSync(dockerfilePath, "utf-8");
    expect(content).toContain("FROM oven/bun");
  });

  test("Dockerfile exposes port 3000", () => {
    const content = readFileSync(dockerfilePath, "utf-8");
    expect(content).toContain("EXPOSE 3000");
  });

  test("Dockerfile installs curl for healthcheck", () => {
    const content = readFileSync(dockerfilePath, "utf-8");
    expect(content).toContain("curl");
  });

  test("Dockerfile creates data directory", () => {
    const content = readFileSync(dockerfilePath, "utf-8");
    expect(content).toContain("mkdir -p /data");
  });

  test("Dockerfile runs bun src/main.ts", () => {
    const content = readFileSync(dockerfilePath, "utf-8");
    expect(content).toContain('CMD ["bun", "src/main.ts"]');
  });
});

describe(".dockerignore", () => {
  const dockerignorePath = "./.dockerignore";

  test(".dockerignore exists", () => {
    expect(existsSync(dockerignorePath)).toBe(true);
  });

  test(".dockerignore excludes node_modules", () => {
    const content = readFileSync(dockerignorePath, "utf-8");
    expect(content).toContain("node_modules");
  });

  test(".dockerignore excludes test files", () => {
    const content = readFileSync(dockerignorePath, "utf-8");
    expect(content).toContain("test/");
  });

  test(".dockerignore excludes database files", () => {
    const content = readFileSync(dockerignorePath, "utf-8");
    expect(content).toContain("*.db");
  });
});
