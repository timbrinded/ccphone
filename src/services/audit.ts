/**
 * Audit Logging Service
 *
 * Provides structured audit logging for sensitive operations:
 * - API key creation
 * - Job submission
 * - Job cancellation
 *
 * Audit entries include: actor (api_key_id), action, resource_id, timestamp, ip_address
 */

import { Context, Effect, Layer } from "effect";

/**
 * Audit action types
 */
export const AuditAction = {
  API_KEY_CREATED: "API_KEY_CREATED",
  JOB_SUBMITTED: "JOB_SUBMITTED",
  JOB_CANCELLED: "JOB_CANCELLED",
} as const;

export type AuditAction = (typeof AuditAction)[keyof typeof AuditAction];

/**
 * Audit log entry structure
 */
export interface AuditLogEntry {
  /** ISO8601 timestamp */
  readonly timestamp: string;
  /** Action type being audited */
  readonly action: AuditAction;
  /** Actor performing the action (api_key_id, or "system" for CLI operations) */
  readonly actor: string;
  /** Resource ID affected by the action */
  readonly resourceId: string;
  /** Client IP address (if available) */
  readonly ipAddress: string | null;
  /** Additional context specific to the action */
  readonly metadata?: Record<string, unknown>;
}

/**
 * AuditService interface
 * Provides methods for logging sensitive operations
 */
export interface AuditServiceInterface {
  /**
   * Log an API key creation event
   */
  readonly logApiKeyCreation: (params: {
    apiKeyId: string;
    actor: string;
    userId: string;
    ipAddress?: string | null;
  }) => Effect.Effect<void>;

  /**
   * Log a job submission event
   */
  readonly logJobSubmission: (params: {
    jobId: string;
    actor: string;
    ipAddress?: string | null;
    prompt?: string;
  }) => Effect.Effect<void>;

  /**
   * Log a job cancellation event
   */
  readonly logJobCancellation: (params: {
    jobId: string;
    actor: string;
    ipAddress?: string | null;
    previousStatus: string;
  }) => Effect.Effect<void>;
}

/**
 * AuditService Context.Tag for dependency injection
 */
export class AuditService extends Context.Tag("AuditService")<
  AuditService,
  AuditServiceInterface
>() {}

/**
 * Internal helper to create an audit log entry and output it
 */
const logAuditEntry = (entry: AuditLogEntry): Effect.Effect<void> =>
  Effect.annotateLogs(
    Effect.log(`[Audit] ${entry.action}: ${entry.resourceId}`),
    {
      type: "audit",
      action: entry.action,
      actor: entry.actor,
      resource_id: entry.resourceId,
      ip_address: entry.ipAddress ?? "unknown",
      ...entry.metadata,
    }
  );

/**
 * Truncate prompt for audit logging (avoid huge log entries)
 */
const truncatePrompt = (prompt: string | undefined, maxLength = 100): string | undefined => {
  if (!prompt) return undefined;
  if (prompt.length <= maxLength) return prompt;
  return prompt.slice(0, maxLength) + "...";
};

/**
 * Live implementation of AuditService
 */
export const AuditServiceLive = Layer.succeed(
  AuditService,
  AuditService.of({
    logApiKeyCreation: ({ apiKeyId, actor, userId, ipAddress }) =>
      logAuditEntry({
        timestamp: new Date().toISOString(),
        action: AuditAction.API_KEY_CREATED,
        actor,
        resourceId: apiKeyId,
        ipAddress: ipAddress ?? null,
        metadata: { user_id: userId },
      }),

    logJobSubmission: ({ jobId, actor, ipAddress, prompt }) =>
      logAuditEntry({
        timestamp: new Date().toISOString(),
        action: AuditAction.JOB_SUBMITTED,
        actor,
        resourceId: jobId,
        ipAddress: ipAddress ?? null,
        metadata: prompt ? { prompt_preview: truncatePrompt(prompt) } : undefined,
      }),

    logJobCancellation: ({ jobId, actor, ipAddress, previousStatus }) =>
      logAuditEntry({
        timestamp: new Date().toISOString(),
        action: AuditAction.JOB_CANCELLED,
        actor,
        resourceId: jobId,
        ipAddress: ipAddress ?? null,
        metadata: { previous_status: previousStatus },
      }),
  })
);

/**
 * Default audit service configuration
 */
export const AUDIT_DEFAULTS = {
  /** Maximum prompt length to include in audit logs */
  maxPromptPreviewLength: 100,
} as const;
