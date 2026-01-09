# CCPhone Application Dockerfile
# Builds the main CCPhone API server using Bun runtime
#
# This container runs the CCPhone API server which:
# - Receives job submissions via REST API
# - Manages job queue in SQLite database
# - Orchestrates Docker containers for Claude Code execution
# - Provides health, metrics, and job status endpoints

FROM oven/bun:1

# Install curl for healthcheck
RUN apt-get update && apt-get install -y --no-install-recommends \
    curl \
    && rm -rf /var/lib/apt/lists/*

# Create app directory
WORKDIR /app

# Copy package files first for better layer caching
COPY package.json bun.lock* ./

# Install dependencies
RUN bun install --frozen-lockfile

# Copy source code
COPY . .

# Create data directory for SQLite database
RUN mkdir -p /data

# Expose the API port
EXPOSE 3000

# Default environment variables
ENV PORT=3000
ENV DB_PATH=/data/ccphone.db

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=10s --retries=3 \
    CMD curl -f http://localhost:3000/health || exit 1

# Run the application
CMD ["bun", "src/main.ts"]
