/**
 * Result truncation utilities for job output handling.
 * Ensures job results don't exceed configured size limits.
 */

/**
 * Default configuration for result truncation
 */
export const RESULT_TRUNCATION_DEFAULTS = {
  /** Default max result size in bytes (10MB) */
  defaultMaxSize: 10 * 1024 * 1024,
  /** Truncation notice appended when result is truncated */
  truncationNotice: "\n\n[TRUNCATED: Result exceeded maximum size limit]",
} as const;

/**
 * Result of truncation operation
 */
export interface TruncateResultOutput {
  /** The (possibly truncated) result */
  readonly result: string;
  /** Whether the result was truncated */
  readonly wasTruncated: boolean;
  /** Original size in bytes */
  readonly originalSize: number;
  /** Final size in bytes */
  readonly finalSize: number;
}

/**
 * Truncate a result string if it exceeds the maximum size.
 * Adds a truncation notice when truncation occurs.
 *
 * @param result - The result string to potentially truncate
 * @param maxSize - Maximum size in bytes (defaults to 10MB)
 * @returns TruncateResultOutput with truncation details
 */
export function truncateResult(
  result: string,
  maxSize: number = RESULT_TRUNCATION_DEFAULTS.defaultMaxSize
): TruncateResultOutput {
  // Get the byte size of the string (UTF-8)
  const encoder = new TextEncoder();
  const originalBytes = encoder.encode(result);
  const originalSize = originalBytes.length;

  // If within limit, return as-is
  if (originalSize <= maxSize) {
    return {
      result,
      wasTruncated: false,
      originalSize,
      finalSize: originalSize,
    };
  }

  // Calculate how much space we have for the actual content
  const noticeBytes = encoder.encode(RESULT_TRUNCATION_DEFAULTS.truncationNotice);
  const availableForContent = maxSize - noticeBytes.length;

  if (availableForContent <= 0) {
    // Edge case: max size is smaller than the notice itself
    return {
      result: RESULT_TRUNCATION_DEFAULTS.truncationNotice.slice(0, maxSize),
      wasTruncated: true,
      originalSize,
      finalSize: maxSize,
    };
  }

  // Truncate at byte boundary, being careful with UTF-8 multi-byte characters
  // We need to find the last valid character boundary that fits within availableForContent
  const truncatedBytes = originalBytes.slice(0, availableForContent);

  // Decode may produce replacement character for incomplete multi-byte sequences
  // Re-encode and decode to find valid boundary
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let truncatedContent = decoder.decode(truncatedBytes);

  // Remove any trailing replacement characters that might have been added
  // These appear when we cut in the middle of a multi-byte sequence
  truncatedContent = truncatedContent.replace(/\uFFFD+$/, "");

  // Combine truncated content with notice
  const finalResult = truncatedContent + RESULT_TRUNCATION_DEFAULTS.truncationNotice;
  const finalBytes = encoder.encode(finalResult);

  return {
    result: finalResult,
    wasTruncated: true,
    originalSize,
    finalSize: finalBytes.length,
  };
}
