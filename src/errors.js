export const ERROR_CODES = new Set([
  "forbidden",
  "not_found",
  "invalid_request",
  "needs_clarification",
]);

/**
 * Structured error returned to the AI assistant / HTTP client.
 */
export class ToolError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ToolError";
    if (!ERROR_CODES.has(code)) {
      throw new Error(`Unsupported tool error code: ${code}`);
    }
    this.code = code;
  }
}

export function okResponse(data) {
  return { ok: true, data };
}

export function errorResponse(code, message) {
  return {
    ok: false,
    error: {
      code,
      message,
    },
  };
}
