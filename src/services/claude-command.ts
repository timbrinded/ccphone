/**
 * ClaudeCommand builds shell-safe commands for executing Claude Code CLI
 * in non-interactive (print) mode.
 *
 * The generated command uses:
 *   claude --print --output-format json -p '<prompt>'
 *
 * All prompts are properly escaped for shell safety to prevent injection attacks.
 */

export interface ClaudeCommandConfig {
  /** The prompt to send to Claude Code CLI */
  prompt: string;
  /** Optional workspace directory to mount (for file access) */
  workspaceDir?: string;
}

export interface ClaudeCommandResult {
  /** The full command array ready for execution */
  command: string[];
  /** The command as a shell-safe string */
  shellCommand: string;
}

/**
 * Escape a string for safe use in shell single quotes.
 * Single quotes are escaped by ending the quote, adding an escaped single quote,
 * and starting a new quote: 'foo'\'bar' -> foo'bar
 */
function escapeForShell(str: string): string {
  // Replace single quotes with: '\''
  // This ends the current quote, adds an escaped single quote, and starts a new quote
  return str.replace(/'/g, "'\\''");
}

/**
 * Build a Claude Code command for non-interactive execution.
 *
 * @param config - The command configuration
 * @returns The command ready for execution
 *
 * @example
 * ```ts
 * const result = buildClaudeCommand({ prompt: "What is 2+2?" });
 * // result.command = ["claude", "--print", "--output-format", "json", "-p", "What is 2+2?"]
 * // result.shellCommand = "claude --print --output-format json -p 'What is 2+2?'"
 * ```
 */
export function buildClaudeCommand(config: ClaudeCommandConfig): ClaudeCommandResult {
  const { prompt, workspaceDir } = config;

  // Build command array (safe for direct execution, no shell escaping needed)
  const command: string[] = [
    "claude",
    "--print",
    "--output-format",
    "json",
  ];

  // Add workspace directory if provided
  if (workspaceDir) {
    command.push("--cwd", workspaceDir);
  }

  // Add prompt (the raw prompt value, no escaping for array form)
  command.push("-p", prompt);

  // Build shell-safe string representation
  const escapedPrompt = escapeForShell(prompt);
  let shellCommand = `claude --print --output-format json`;

  if (workspaceDir) {
    const escapedWorkspace = escapeForShell(workspaceDir);
    shellCommand += ` --cwd '${escapedWorkspace}'`;
  }

  shellCommand += ` -p '${escapedPrompt}'`;

  return {
    command,
    shellCommand,
  };
}

/**
 * Constants for Claude Code command construction.
 * Exported for documentation and testing purposes.
 */
export const CLAUDE_COMMAND_DEFAULTS = {
  /** The Claude Code CLI binary name */
  binary: "claude",
  /** Output format for non-interactive mode */
  outputFormat: "json",
  /** Flag for print (non-interactive) mode */
  printFlag: "--print",
} as const;
