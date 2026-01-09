# CCPhone

> Turn Claude Code CLI into a multi-tenant REST API with secure Docker execution

## Why CCPhone?

- **Remote Access** — Call Claude Code from CI/CD, servers, or apps — anywhere with HTTP
- **Multi-Tenant** — API key auth, per-tenant rate limits, isolated job queues
- **Production-Ready** — Queue backpressure, graceful shutdown, Prometheus metrics, health checks

## Architecture

```mermaid
flowchart LR
    Client -->|REST API| API[CCPhone API]
    API -->|Auth + Rate Limit| Queue[(SQLite Queue)]
    Queue --> Processor[Job Processor]
    Processor -->|Spawn| Container[Docker Container]
    Container -->|Claude Code| Result
    Result -->|Store| Queue
    Result -.->|Optional| Webhook[Webhook Callback]

    subgraph Sandboxed
        Container
    end
```

Containers run isolated: **no network**, read-only filesystem, 512MB memory, 1 CPU, 100 process limit.

## Quick Start

```bash
# Prerequisites: Docker, ANTHROPIC_API_KEY in environment

# Start the stack
docker-compose up -d

# Generate an API key (save the output!)
docker-compose exec app bun src/cli/generate-key.ts

# Submit a job
curl -X POST http://localhost:3000/api/v1/jobs \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"prompt": "Write a hello world function in Python"}'
```

## API Reference

| Endpoint                  | Method | Description                               |
| ------------------------- | ------ | ----------------------------------------- |
| `/api/v1/jobs`            | POST   | Submit a job                              |
| `/api/v1/jobs`            | GET    | List jobs (paginated, filterable)         |
| `/api/v1/jobs/:id`        | GET    | Get job status                            |
| `/api/v1/jobs/:id/result` | GET    | Get job result                            |
| `/api/v1/jobs/:id`        | DELETE | Cancel a job                              |
| `/health`                 | GET    | Health check                              |
| `/metrics`                | GET    | Prometheus metrics                        |

### Examples

**Submit a job:**

```bash
curl -X POST http://localhost:3000/api/v1/jobs \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"prompt": "Refactor this code", "timeout_seconds": 120}'

# Response: {"id": "uuid", "status": "QUEUED"}
```

**Check status and get result:**

```bash
# Poll status
curl http://localhost:3000/api/v1/jobs/$JOB_ID \
  -H "Authorization: Bearer $API_KEY"

# Get result when COMPLETED
curl http://localhost:3000/api/v1/jobs/$JOB_ID/result \
  -H "Authorization: Bearer $API_KEY"
```

**List your jobs:**

```bash
curl "http://localhost:3000/api/v1/jobs?status=COMPLETED&limit=10" \
  -H "Authorization: Bearer $API_KEY"
```

## Configuration

| Variable                 | Default    | Description                       |
| ------------------------ | ---------- | --------------------------------- |
| `DB_PATH`                | *required* | SQLite database path              |
| `ANTHROPIC_API_KEY`      | *required* | Claude API key for job execution  |
| `PORT`                   | 3000       | Server port                       |
| `MAX_CONCURRENCY`        | 5          | Parallel job limit                |
| `JOB_TIMEOUT_SECONDS`    | 300        | Default job timeout               |
| `MAX_QUEUE_DEPTH`        | 1000       | Queue backpressure limit          |
| `MAX_RESULT_SIZE`        | 10MB       | Result truncation threshold       |
| `RESULT_RETENTION_DAYS`  | 7          | Auto-cleanup after N days         |

## Development

```bash
bun install
bun run start        # Start server
bun test             # Run tests
bun run typecheck    # Type check
```

## Tech Stack

- **Runtime**: [Bun](https://bun.sh)
- **Framework**: [Effect](https://effect.website) — functional TypeScript
- **Database**: SQLite + [Drizzle ORM](https://orm.drizzle.team)
- **Containers**: Docker Engine API
