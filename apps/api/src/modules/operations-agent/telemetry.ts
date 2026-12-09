import {
  recordAiRequest,
  recordOperationsInvestigation,
  recordOperationsTool,
} from "../observability/index.js";

export interface OperationsTelemetrySnapshot {
  investigationsCreated: number;
  investigationsCompleted: number;
  investigationsFallbacks: number;
  investigationsCancelled: number;
  investigationsTimedOut: number;
  investigationsFailed: number;
  toolCallsExecuted: number;
  toolCallsRejected: number;
  concurrencyRejections: number;
}

export class OperationsTelemetry {
  private investigationsCreated = 0;
  private investigationsCompleted = 0;
  private investigationsFallbacks = 0;
  private investigationsCancelled = 0;
  private investigationsTimedOut = 0;
  private investigationsFailed = 0;
  private toolCallsExecuted = 0;
  private toolCallsRejected = 0;
  private concurrencyRejections = 0;

  recordCreated(): void {
    this.investigationsCreated += 1;
  }

  recordCompleted(fallbackUsed: boolean): void {
    this.investigationsCompleted += 1;
    if (fallbackUsed) this.investigationsFallbacks += 1;
    recordOperationsInvestigation({
      outcome: fallbackUsed ? "completed_with_fallback" : "completed",
    });
    recordAiRequest({
      surface: "operations",
      provider: "operations",
      outcome: fallbackUsed ? "fallback" : "completed",
      durationSeconds: 0,
      fallbackUsed,
    });
  }

  recordCancelled(): void {
    this.investigationsCancelled += 1;
    recordOperationsInvestigation({ outcome: "cancelled" });
  }

  recordTimedOut(): void {
    this.investigationsTimedOut += 1;
    recordOperationsInvestigation({ outcome: "timed_out" });
  }

  recordFailed(): void {
    this.investigationsFailed += 1;
    recordOperationsInvestigation({ outcome: "failed" });
  }

  recordToolExecuted(): void {
    this.toolCallsExecuted += 1;
    recordOperationsTool("executed");
  }

  recordToolRejected(): void {
    this.toolCallsRejected += 1;
    recordOperationsTool("rejected");
  }

  recordConcurrencyRejection(): void {
    this.concurrencyRejections += 1;
  }

  snapshot(): OperationsTelemetrySnapshot {
    return {
      investigationsCreated: this.investigationsCreated,
      investigationsCompleted: this.investigationsCompleted,
      investigationsFallbacks: this.investigationsFallbacks,
      investigationsCancelled: this.investigationsCancelled,
      investigationsTimedOut: this.investigationsTimedOut,
      investigationsFailed: this.investigationsFailed,
      toolCallsExecuted: this.toolCallsExecuted,
      toolCallsRejected: this.toolCallsRejected,
      concurrencyRejections: this.concurrencyRejections,
    };
  }
}
