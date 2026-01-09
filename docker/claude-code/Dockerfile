# Claude Code execution environment for CCPhone
# This container runs Claude Code CLI in non-interactive mode with security restrictions
#
# Security Notes:
# - Non-root user 'claude' for process isolation
# - Designed to run with:
#   - NetworkDisabled=true (no network access)
#   - ReadonlyRootfs=true (read-only filesystem except /workspace tmpfs)
#   - Memory limit: 512MB
#   - CPU limit: 1 core
#   - PIDs limit: 100

FROM node:20-slim

# Install system dependencies
# ca-certificates: Required for npm to work with HTTPS
# git: May be needed by Claude Code for some operations
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    git \
    && rm -rf /var/lib/apt/lists/*

# Install Claude Code CLI globally
# Using npm instead of bun because this is a standard Docker image without bun pre-installed
RUN npm install -g @anthropic-ai/claude-code

# Rename existing 'node' user to 'claude' for clarity
# The node:20-slim image already has a non-root user 'node' with UID 1000
# We rename it to 'claude' for semantic clarity while keeping the UID for volume permissions
RUN usermod -l claude -d /home/claude -m node && \
    groupmod -n claude node

# Create workspace directory with proper permissions
# This will be mounted as tmpfs for writable space in read-only rootfs
RUN mkdir -p /workspace && chown claude:claude /workspace

# Switch to non-root user
USER claude

# Set working directory to workspace
WORKDIR /workspace

# Note: ANTHROPIC_API_KEY must be provided at runtime via:
# docker run -e ANTHROPIC_API_KEY=sk-... ccphone-claude-code:latest

# Default command shows usage
CMD ["claude", "--version"]
