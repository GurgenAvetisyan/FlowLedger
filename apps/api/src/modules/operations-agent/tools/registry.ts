import {
  operationalEvidenceSchema,
  operationsToolNameSchema,
  type OperationalEvidence,
  type OperationsToolName,
} from "@flowledger/shared";
import type { z } from "zod";
import { sanitizeUnknownValue, truncateUtf8Json } from "../sanitize.js";
import type {
  AgentToolDescriptor,
  OperationsToolDefinition,
  ToolAuthorizationScope,
  ToolExecutionContext,
} from "../types.js";

export type ToolInvocationOutcome =
  | {
      ok: true;
      evidence: OperationalEvidence;
      sanitizedArgs: Record<string, unknown>;
      truncated: boolean;
      durationMs: number;
    }
  | {
      ok: false;
      errorCode:
        | "unknown_tool"
        | "unauthorized_scope"
        | "invalid_arguments"
        | "tool_timeout"
        | "tool_execution_error"
        | "invalid_tool_output"
        | "cancelled";
      message: string;
      sanitizedArgs: Record<string, unknown> | null;
      durationMs: number;
    };

export class OperationsToolRegistry {
  private readonly tools = new Map<OperationsToolName, OperationsToolDefinition>();

  register<TInput extends z.ZodTypeAny, TOutput extends z.ZodTypeAny>(
    tool: OperationsToolDefinition<TInput, TOutput>,
  ): void {
    const parsedName = operationsToolNameSchema.parse(tool.name);
    if (this.tools.has(parsedName)) {
      throw new Error(`Duplicate operations tool registration: ${parsedName}`);
    }
    this.tools.set(parsedName, tool as unknown as OperationsToolDefinition);
  }

  listNames(): OperationsToolName[] {
    return Array.from(this.tools.keys());
  }

  listDescriptors(): AgentToolDescriptor[] {
    return Array.from(this.tools.values()).map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.jsonSchemaParameters,
    }));
  }

  has(name: string): name is OperationsToolName {
    return (
      operationsToolNameSchema.safeParse(name).success && this.tools.has(name as OperationsToolName)
    );
  }

  validateCall(params: {
    toolName: string;
    rawArgs: unknown;
    grantedScopes: ReadonlySet<ToolAuthorizationScope>;
  }):
    | {
        ok: true;
        toolName: OperationsToolName;
        validatedArgs: unknown;
        sanitizedArgs: Record<string, unknown>;
      }
    | {
        ok: false;
        errorCode: "unknown_tool" | "unauthorized_scope" | "invalid_arguments";
        message: string;
        sanitizedArgs: Record<string, unknown> | null;
      } {
    const parsedName = operationsToolNameSchema.safeParse(params.toolName);
    if (!parsedName.success) {
      return {
        ok: false,
        errorCode: "unknown_tool",
        message: "Requested tool is not registered in the allowlisted tool registry.",
        sanitizedArgs: null,
      };
    }

    const definition = this.tools.get(parsedName.data);
    if (!definition) {
      return {
        ok: false,
        errorCode: "unknown_tool",
        message: "Requested tool is not enabled in this runtime.",
        sanitizedArgs: null,
      };
    }

    if (!params.grantedScopes.has(definition.requiredScope)) {
      return {
        ok: false,
        errorCode: "unauthorized_scope",
        message: "Caller does not hold the required platform operator authorization scope.",
        sanitizedArgs: null,
      };
    }

    const normalizedRaw =
      params.rawArgs === undefined || params.rawArgs === null ? {} : params.rawArgs;
    if (typeof normalizedRaw !== "object" || Array.isArray(normalizedRaw)) {
      return {
        ok: false,
        errorCode: "invalid_arguments",
        message: "Tool arguments must be a JSON object.",
        sanitizedArgs: null,
      };
    }

    const validatedArgs = definition.inputSchema.safeParse(normalizedRaw);
    if (!validatedArgs.success) {
      return {
        ok: false,
        errorCode: "invalid_arguments",
        message: `Tool arguments failed schema validation: ${validatedArgs.error.issues
          .slice(0, 3)
          .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
          .join("; ")}`,
        sanitizedArgs: sanitizeUnknownValue(normalizedRaw) as Record<string, unknown>,
      };
    }

    return {
      ok: true,
      toolName: definition.name,
      validatedArgs: validatedArgs.data,
      sanitizedArgs: sanitizeUnknownValue(validatedArgs.data) as Record<string, unknown>,
    };
  }

  async invoke(params: {
    toolName: string;
    rawArgs: unknown;
    grantedScopes: ReadonlySet<ToolAuthorizationScope>;
    context: ToolExecutionContext;
    evidenceSequence: number;
  }): Promise<ToolInvocationOutcome> {
    const started = Date.now();

    if (params.context.signal.aborted) {
      return {
        ok: false,
        errorCode: "cancelled",
        message: "Investigation was cancelled before tool execution.",
        sanitizedArgs: null,
        durationMs: 0,
      };
    }

    const parsedName = operationsToolNameSchema.safeParse(params.toolName);
    if (!parsedName.success) {
      return {
        ok: false,
        errorCode: "unknown_tool",
        message: "Requested tool is not registered in the allowlisted tool registry.",
        sanitizedArgs: null,
        durationMs: Date.now() - started,
      };
    }

    const definition = this.tools.get(parsedName.data);
    if (!definition) {
      return {
        ok: false,
        errorCode: "unknown_tool",
        message: "Requested tool is not enabled in this runtime.",
        sanitizedArgs: null,
        durationMs: Date.now() - started,
      };
    }

    if (!params.grantedScopes.has(definition.requiredScope)) {
      return {
        ok: false,
        errorCode: "unauthorized_scope",
        message: "Caller does not hold the required platform operator authorization scope.",
        sanitizedArgs: null,
        durationMs: Date.now() - started,
      };
    }

    const normalizedRaw =
      params.rawArgs === undefined || params.rawArgs === null ? {} : params.rawArgs;
    if (typeof normalizedRaw !== "object" || Array.isArray(normalizedRaw)) {
      return {
        ok: false,
        errorCode: "invalid_arguments",
        message: "Tool arguments must be a JSON object.",
        sanitizedArgs: null,
        durationMs: Date.now() - started,
      };
    }

    const validatedArgs = definition.inputSchema.safeParse(normalizedRaw);
    if (!validatedArgs.success) {
      return {
        ok: false,
        errorCode: "invalid_arguments",
        message: `Tool arguments failed schema validation: ${validatedArgs.error.issues
          .slice(0, 3)
          .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
          .join("; ")}`,
        sanitizedArgs: sanitizeUnknownValue(normalizedRaw) as Record<string, unknown>,
        durationMs: Date.now() - started,
      };
    }

    const sanitizedArgs = sanitizeUnknownValue(validatedArgs.data) as Record<string, unknown>;

    const timeoutController = new AbortController();
    const onParentAbort = () => timeoutController.abort();
    params.context.signal.addEventListener("abort", onParentAbort, { once: true });

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        definition.execute(validatedArgs.data, {
          ...params.context,
          signal: timeoutController.signal,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timeoutController.abort();
            reject(new Error("TOOL_TIMEOUT"));
          }, definition.timeoutMs);
        }),
      ]);

      const outputCheck = definition.outputSchema.safeParse(result.data);
      if (!outputCheck.success) {
        return {
          ok: false,
          errorCode: "invalid_tool_output",
          message: "Tool returned an observation that failed output schema validation.",
          sanitizedArgs,
          durationMs: Date.now() - started,
        };
      }

      const sanitizedData = sanitizeUnknownValue(outputCheck.data) as Record<string, unknown>;
      const bounded = truncateUtf8Json(sanitizedData, definition.maxOutputBytes);
      const finalData = bounded.truncated
        ? (JSON.parse(bounded.serialized) as Record<string, unknown>)
        : sanitizedData;

      const evidenceId = `ev_${definition.name}_${params.evidenceSequence}`;
      const evidence = operationalEvidenceSchema.parse({
        id: evidenceId,
        investigationId: params.context.investigationId,
        toolName: definition.name,
        collectedAt: new Date().toISOString(),
        scope: result.scope,
        availability: result.availability,
        source: result.source,
        freshness: result.freshness,
        limitations: bounded.truncated
          ? [
              ...result.limitations,
              "Observation payload exceeded size limit and was truncated.",
            ].slice(0, 8)
          : result.limitations.slice(0, 8),
        summary: result.summary.slice(0, 400),
        data: finalData,
      });

      return {
        ok: true,
        evidence,
        sanitizedArgs,
        truncated: bounded.truncated,
        durationMs: Date.now() - started,
      };
    } catch (error) {
      if (params.context.signal.aborted) {
        return {
          ok: false,
          errorCode: "cancelled",
          message: "Tool execution was cancelled.",
          sanitizedArgs,
          durationMs: Date.now() - started,
        };
      }
      if (error instanceof Error && error.message === "TOOL_TIMEOUT") {
        return {
          ok: false,
          errorCode: "tool_timeout",
          message: `Tool exceeded its ${definition.timeoutMs}ms execution timeout.`,
          sanitizedArgs,
          durationMs: Date.now() - started,
        };
      }
      return {
        ok: false,
        errorCode: "tool_execution_error",
        message: "Tool failed while collecting operational data.",
        sanitizedArgs,
        durationMs: Date.now() - started,
      };
    } finally {
      if (timer) clearTimeout(timer);
      params.context.signal.removeEventListener("abort", onParentAbort);
    }
  }
}
