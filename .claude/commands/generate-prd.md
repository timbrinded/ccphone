---
description: Generate a Ralph Wiggum-style PRD from a feature goal and save to plans/prd.json
argument-hint: [feature-goal]
allowed-tools: Bash(ls:*), Bash(cat:*), Bash(find:*), Read, Write, Glob, Grep
---

Using extended thinking and ultrathink, generate a Product Requirements Document (PRD) for the following goal. This will be saved to `plans/prd.json`.

**Goal:** $ARGUMENTS

---

## Phase 1: Gather Project Context

First, understand the existing project:

1. Read dependency manifest to understand tech stack:
   - Check for package.json, Cargo.toml, pyproject.toml, go.mod
2. Identify existing patterns:
   - Look at existing tests for verification patterns
   - Check for existing API routes/endpoints
   - Note authentication/security patterns in use
3. Review project structure to understand conventions

---

## Phase 2: Brainstorm Requirements

Based on the goal and project context, brainstorm ALL requirements across these categories:

### Security
- Authentication/authorization needs
- Input validation requirements
- Data protection considerations
- Access control patterns

### Functional
- Core feature requirements
- CRUD operations needed
- Business logic rules
- User-facing behaviors

### Performance
- Concurrency requirements
- Resource limits
- Caching needs
- Load considerations

### Reliability
- Error handling requirements
- Recovery scenarios
- Timeout handling
- Graceful degradation

### Observability
- Logging requirements
- Metrics to track
- Health check needs

---

## Phase 3: Decompose into Tasks

For EACH requirement from Phase 2, break it down into atomic tasks:

### Task Sizing Rules (Critical for Ralph Wiggum)
- Each task = 5-15 minutes of focused work
- One task = ONE logical change
- If you think "this task does X AND Y", split it
- Prefer too many small tasks over too few large ones

### Task Independence
- Each task should be independently verifiable
- Minimize dependencies between tasks
- Order tasks so dependencies come first

---

## Phase 4: Write Verification Steps

For each task, write SPECIFIC, TESTABLE verification steps:

### Bad Examples (Avoid)
- "Verify it works"
- "Check the feature functions correctly"
- "Ensure security"

### Good Examples (Use These Patterns)
- "Send POST /api/users with {email, password}, verify 201 Created"
- "Click 'Submit' button, verify loading spinner appears"
- "Run `npm test`, verify all tests pass"
- "Query database for user record, verify password is hashed"
- "Send request without auth header, verify 401 Unauthorized"

---

## Phase 5: Refine and Order

1. Review all tasks for:
   - Redundancy (merge similar tasks)
   - Gaps (missing edge cases, error conditions)
   - Size (split any task that feels "big")

2. Order tasks:
   - Security/foundation first
   - Core functional requirements next
   - Performance optimizations
   - Observability/polish last

---

## Output Format

Write the final PRD to `plans/prd.json` as a JSON array:

```json
[
  {
    "category": "security|functional|performance|reliability|observability",
    "description": "Clear one-line description of the requirement",
    "steps": [
      "Specific testable verification step 1",
      "Specific testable verification step 2"
    ],
    "passes": false
  }
]
```

---

## Quality Checklist

Before writing to file, verify:
- [ ] Every task is small (5-15 min work)
- [ ] Every step is specific and testable
- [ ] Edge cases and error conditions are covered
- [ ] Security is addressed before features
- [ ] Tasks align with existing project patterns
- [ ] No circular dependencies

---

Now execute all phases and generate the PRD for: **$ARGUMENTS**
