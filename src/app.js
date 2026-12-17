import express from "express";
import { errorResponse, okResponse, ToolError } from "./errors.js";
import { authenticateCaller } from "./policy.js";
import { getToolSpecs, TOOLS_BY_NAME } from "./tools.js";

/**
 * Creates the Express app bound to a DataStore instance.
 * Exported separately from server.js so tests can invoke it directly via Supertest.
 */
export function createApp(store) {
  const app = express();
  app.use(express.json());

  // Handle malformed JSON request bodies cleanly in the standard envelope
  app.use((err, _req, res, next) => {
    if (err && err.type === "entity.parse.failed") {
      return res.status(400).json(errorResponse("invalid_request", "Malformed JSON request body."));
    }
    return next(err);
  });

  app.get("/tools", (_req, res) => {
    res.json({ tools: getToolSpecs() });
  });

  app.post("/reset", (_req, res) => {
    store.reset();
    res.json(okResponse({ reset: true }));
  });

  app.post("/tools/:toolName", (req, res) => {
    const { toolName } = req.params;
    const tool = TOOLS_BY_NAME.get(toolName);
    if (!tool) {
      return res
        .status(404)
        .json(errorResponse("not_found", `Unknown tool '${toolName}'.`));
    }

    const body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return res
        .status(400)
        .json(errorResponse("invalid_request", "Request body must be a JSON object."));
    }

    const { caller_id: callerId, role, args } = body;

    try {
      const caller = authenticateCaller(store, callerId, role);

      if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args))) {
        throw new ToolError("invalid_request", "'args' must be a JSON object.");
      }

      const parsedArgs = tool.schema.safeParse(args ?? {});
      if (!parsedArgs.success) {
        const details = parsedArgs.error.issues
          .map((issue) => `${issue.path.join(".") || "args"}: ${issue.message}`)
          .join("; ");
        throw new ToolError("invalid_request", `Invalid arguments: ${details}`);
      }

      const data = tool.handler(store, caller, parsedArgs.data);
      return res.json(okResponse(data));
    } catch (err) {
      if (err instanceof ToolError) {
        const statusCode =
          err.code === "forbidden"
            ? 403
            : err.code === "not_found"
            ? 404
            : 400;
        return res.status(statusCode).json(errorResponse(err.code, err.message));
      }
      return res
        .status(500)
        .json(errorResponse("invalid_request", "Unexpected internal error."));
    }
  });

  return app;
}
