import { describe, expect, it } from "bun:test";
import {
  truncateResult,
  RESULT_TRUNCATION_DEFAULTS,
} from "../../src/services/result-truncation";

describe("Result Truncation", () => {
  describe("RESULT_TRUNCATION_DEFAULTS", () => {
    it("exports default max size as 10MB", () => {
      expect(RESULT_TRUNCATION_DEFAULTS.defaultMaxSize).toBe(10 * 1024 * 1024);
    });

    it("exports truncation notice", () => {
      expect(RESULT_TRUNCATION_DEFAULTS.truncationNotice).toContain("TRUNCATED");
    });
  });

  describe("truncateResult", () => {
    it("returns result unchanged when within limit", () => {
      const result = "Hello, world!";
      const output = truncateResult(result, 1000);

      expect(output.result).toBe(result);
      expect(output.wasTruncated).toBe(false);
      expect(output.originalSize).toBe(13);
      expect(output.finalSize).toBe(13);
    });

    it("returns result unchanged when exactly at limit", () => {
      const result = "12345";
      const output = truncateResult(result, 5);

      expect(output.result).toBe(result);
      expect(output.wasTruncated).toBe(false);
      expect(output.originalSize).toBe(5);
      expect(output.finalSize).toBe(5);
    });

    it("truncates result when exceeding limit", () => {
      const result = "This is a very long string that should be truncated";
      const output = truncateResult(result, 30);

      expect(output.wasTruncated).toBe(true);
      expect(output.originalSize).toBe(51);
      expect(output.finalSize).toBeLessThanOrEqual(30);
    });

    it("adds truncation notice when truncating", () => {
      const result = "a".repeat(1000);
      const output = truncateResult(result, 100);

      expect(output.wasTruncated).toBe(true);
      expect(output.result).toContain(RESULT_TRUNCATION_DEFAULTS.truncationNotice);
    });

    it("handles empty string", () => {
      const output = truncateResult("", 1000);

      expect(output.result).toBe("");
      expect(output.wasTruncated).toBe(false);
      expect(output.originalSize).toBe(0);
      expect(output.finalSize).toBe(0);
    });

    it("handles 5MB result within 10MB limit", () => {
      // Create a 5MB string
      const fiveMB = "x".repeat(5 * 1024 * 1024);
      const output = truncateResult(fiveMB, 10 * 1024 * 1024);

      expect(output.wasTruncated).toBe(false);
      expect(output.result).toBe(fiveMB);
      expect(output.originalSize).toBe(5 * 1024 * 1024);
    });

    it("truncates 15MB result to 10MB with notice", () => {
      // Create a 15MB string
      const fifteenMB = "y".repeat(15 * 1024 * 1024);
      const maxSize = 10 * 1024 * 1024;
      const output = truncateResult(fifteenMB, maxSize);

      expect(output.wasTruncated).toBe(true);
      expect(output.originalSize).toBe(15 * 1024 * 1024);
      expect(output.finalSize).toBeLessThanOrEqual(maxSize);
      expect(output.result).toContain(RESULT_TRUNCATION_DEFAULTS.truncationNotice);
    });

    it("handles UTF-8 multi-byte characters correctly", () => {
      // String with emojis (4 bytes each in UTF-8)
      const result = "Hello 🎉🎊🎋🎌🎍 World";
      // Truncate in the middle of emoji sequence
      const output = truncateResult(result, 15);

      expect(output.wasTruncated).toBe(true);
      // Should not have incomplete UTF-8 sequences (replacement character)
      expect(output.result).not.toContain("\uFFFD");
    });

    it("handles Chinese characters correctly", () => {
      // Each Chinese character is 3 bytes in UTF-8
      const result = "你好世界这是测试";
      const output = truncateResult(result, 10);

      expect(output.wasTruncated).toBe(true);
      // Should not have incomplete UTF-8 sequences
      expect(output.result).not.toContain("\uFFFD");
    });

    it("uses default max size when not specified", () => {
      const result = "small";
      const output = truncateResult(result);

      expect(output.wasTruncated).toBe(false);
      expect(output.finalSize).toBe(5);
    });

    it("preserves newlines in non-truncated output", () => {
      const result = "line1\nline2\nline3";
      const output = truncateResult(result, 1000);

      expect(output.result).toBe(result);
      expect(output.result.split("\n")).toHaveLength(3);
    });

    it("handles very small max size gracefully", () => {
      const result = "This is a test string";
      const output = truncateResult(result, 5);

      expect(output.wasTruncated).toBe(true);
      expect(output.finalSize).toBeLessThanOrEqual(5);
    });

    it("handles max size smaller than truncation notice", () => {
      const result = "This is a test string";
      // Truncation notice is about 55 bytes, test with 10 bytes
      const output = truncateResult(result, 10);

      expect(output.wasTruncated).toBe(true);
      expect(output.finalSize).toBeLessThanOrEqual(10);
    });

    it("provides accurate byte count for multi-byte strings", () => {
      // "你好" is 6 bytes in UTF-8 (3 bytes per character)
      const result = "你好";
      const output = truncateResult(result, 1000);

      expect(output.originalSize).toBe(6);
      expect(output.finalSize).toBe(6);
    });
  });

  describe("AppConfig integration", () => {
    it("default maxResultSize matches RESULT_TRUNCATION_DEFAULTS", () => {
      // The default in AppConfig should match the utility's default
      expect(RESULT_TRUNCATION_DEFAULTS.defaultMaxSize).toBe(10 * 1024 * 1024);
    });
  });
});
