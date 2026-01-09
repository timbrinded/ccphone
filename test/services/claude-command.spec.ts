import { describe, expect, it } from "bun:test";
import {
  buildClaudeCommand,
  CLAUDE_COMMAND_DEFAULTS,
} from "../../src/services/claude-command";

describe("buildClaudeCommand", () => {
  describe("with simple prompt", () => {
    it("returns valid command array", () => {
      const result = buildClaudeCommand({ prompt: "What is 2+2?" });

      expect(result.command).toEqual([
        "claude",
        "--print",
        "--output-format",
        "json",
        "-p",
        "What is 2+2?",
      ]);
    });

    it("returns valid shell command string", () => {
      const result = buildClaudeCommand({ prompt: "What is 2+2?" });

      expect(result.shellCommand).toBe(
        "claude --print --output-format json -p 'What is 2+2?'"
      );
    });
  });

  describe("with quotes in prompt", () => {
    it("escapes single quotes correctly in shell command", () => {
      const result = buildClaudeCommand({ prompt: "Say 'hello world'" });

      // Single quotes should be escaped as: '\''
      expect(result.shellCommand).toBe(
        "claude --print --output-format json -p 'Say '\\''hello world'\\'''"
      );
    });

    it("preserves single quotes in command array (no escaping needed)", () => {
      const result = buildClaudeCommand({ prompt: "Say 'hello world'" });

      // Command array should have raw prompt without shell escaping
      expect(result.command[5]).toBe("Say 'hello world'");
    });

    it("handles double quotes without escaping (inside single quotes)", () => {
      const result = buildClaudeCommand({ prompt: 'Say "hello world"' });

      // Double quotes inside single quotes don't need escaping
      expect(result.shellCommand).toBe(
        "claude --print --output-format json -p 'Say \"hello world\"'"
      );
      expect(result.command[5]).toBe('Say "hello world"');
    });

    it("handles mixed quotes", () => {
      const result = buildClaudeCommand({
        prompt: `He said "it's complicated"`,
      });

      // The single quote in "it's" needs escaping
      expect(result.shellCommand).toBe(
        "claude --print --output-format json -p 'He said \"it'\\''s complicated\"'"
      );
    });
  });

  describe("with newlines in prompt", () => {
    it("preserves newlines in command array", () => {
      const prompt = "Line 1\nLine 2\nLine 3";
      const result = buildClaudeCommand({ prompt });

      expect(result.command[5]).toBe(prompt);
    });

    it("preserves newlines in shell command (valid in single quotes)", () => {
      const prompt = "Line 1\nLine 2";
      const result = buildClaudeCommand({ prompt });

      // Newlines are preserved inside single quotes
      expect(result.shellCommand).toBe(
        "claude --print --output-format json -p 'Line 1\nLine 2'"
      );
    });

    it("handles carriage returns", () => {
      const prompt = "Line 1\r\nLine 2";
      const result = buildClaudeCommand({ prompt });

      expect(result.command[5]).toBe(prompt);
    });
  });

  describe("with special characters", () => {
    it("handles backticks (no shell expansion in single quotes)", () => {
      const result = buildClaudeCommand({ prompt: "Run `ls -la`" });

      expect(result.shellCommand).toBe(
        "claude --print --output-format json -p 'Run `ls -la`'"
      );
    });

    it("handles dollar signs (no variable expansion in single quotes)", () => {
      const result = buildClaudeCommand({ prompt: "Print $HOME and ${USER}" });

      expect(result.shellCommand).toBe(
        "claude --print --output-format json -p 'Print $HOME and ${USER}'"
      );
    });

    it("handles backslashes", () => {
      const result = buildClaudeCommand({ prompt: "Path: C:\\Users\\test" });

      // Backslashes are literal in single quotes
      expect(result.shellCommand).toBe(
        "claude --print --output-format json -p 'Path: C:\\Users\\test'"
      );
    });

    it("handles semicolons (command injection attempt)", () => {
      const result = buildClaudeCommand({ prompt: "test; rm -rf /" });

      // Semicolons are harmless inside single quotes
      expect(result.shellCommand).toBe(
        "claude --print --output-format json -p 'test; rm -rf /'"
      );
    });

    it("handles pipes (command injection attempt)", () => {
      const result = buildClaudeCommand({ prompt: "test | cat /etc/passwd" });

      expect(result.shellCommand).toBe(
        "claude --print --output-format json -p 'test | cat /etc/passwd'"
      );
    });

    it("handles unicode characters", () => {
      const prompt = "Explain: 你好世界 🌍 αβγδ";
      const result = buildClaudeCommand({ prompt });

      expect(result.command[5]).toBe(prompt);
      expect(result.shellCommand).toBe(
        `claude --print --output-format json -p '${prompt}'`
      );
    });
  });

  describe("with workspace directory", () => {
    it("includes --cwd flag in command array", () => {
      const result = buildClaudeCommand({
        prompt: "List files",
        workspaceDir: "/home/user/project",
      });

      expect(result.command).toEqual([
        "claude",
        "--print",
        "--output-format",
        "json",
        "--cwd",
        "/home/user/project",
        "-p",
        "List files",
      ]);
    });

    it("includes --cwd flag in shell command", () => {
      const result = buildClaudeCommand({
        prompt: "List files",
        workspaceDir: "/home/user/project",
      });

      expect(result.shellCommand).toBe(
        "claude --print --output-format json --cwd '/home/user/project' -p 'List files'"
      );
    });

    it("escapes workspace path with spaces", () => {
      const result = buildClaudeCommand({
        prompt: "List files",
        workspaceDir: "/home/user/my project",
      });

      expect(result.shellCommand).toBe(
        "claude --print --output-format json --cwd '/home/user/my project' -p 'List files'"
      );
    });

    it("escapes workspace path with quotes", () => {
      const result = buildClaudeCommand({
        prompt: "List files",
        workspaceDir: "/home/user/project's dir",
      });

      expect(result.shellCommand).toBe(
        "claude --print --output-format json --cwd '/home/user/project'\\''s dir' -p 'List files'"
      );
    });
  });

  describe("edge cases", () => {
    it("handles empty prompt", () => {
      const result = buildClaudeCommand({ prompt: "" });

      expect(result.command[5]).toBe("");
      expect(result.shellCommand).toBe(
        "claude --print --output-format json -p ''"
      );
    });

    it("handles very long prompt", () => {
      const longPrompt = "x".repeat(10000);
      const result = buildClaudeCommand({ prompt: longPrompt });

      expect(result.command[5]).toBe(longPrompt);
      expect(result.command[5]!.length).toBe(10000);
    });

    it("handles prompt that is only single quotes", () => {
      const result = buildClaudeCommand({ prompt: "'''" });

      expect(result.shellCommand).toBe(
        "claude --print --output-format json -p ''\\'''\\'''\\'''"
      );
    });

    it("handles prompt with null bytes", () => {
      const result = buildClaudeCommand({ prompt: "test\x00null" });

      expect(result.command[5]).toBe("test\x00null");
    });

    it("handles prompt with tabs", () => {
      const result = buildClaudeCommand({ prompt: "col1\tcol2\tcol3" });

      expect(result.command[5]).toBe("col1\tcol2\tcol3");
      expect(result.shellCommand).toBe(
        "claude --print --output-format json -p 'col1\tcol2\tcol3'"
      );
    });
  });

  describe("CLAUDE_COMMAND_DEFAULTS", () => {
    it("has correct binary name", () => {
      expect(CLAUDE_COMMAND_DEFAULTS.binary).toBe("claude");
    });

    it("has correct output format", () => {
      expect(CLAUDE_COMMAND_DEFAULTS.outputFormat).toBe("json");
    });

    it("has correct print flag", () => {
      expect(CLAUDE_COMMAND_DEFAULTS.printFlag).toBe("--print");
    });
  });
});
