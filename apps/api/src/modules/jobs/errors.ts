import { UnrecoverableError } from "bullmq";

export class PermanentJobError extends UnrecoverableError {
  constructor(message: string) {
    super(message);
    this.name = "PermanentJobError";
  }
}

export function isTransientJobError(error: unknown): boolean {
  if (error instanceof PermanentJobError || error instanceof UnrecoverableError) {
    return false;
  }
  if (!(error instanceof Error)) return true;
  const message = error.message.toLowerCase();
  if (
    message.includes("validation") ||
    message.includes("unsupported job") ||
    message.includes("invalid") ||
    message.includes("malformed")
  ) {
    return false;
  }
  return true;
}
