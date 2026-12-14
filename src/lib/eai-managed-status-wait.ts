import type { Ora } from "ora";
import { isManagedPublicRequestTimeout } from "./api.js";
import type { CliManagedSourceScope } from "./eai-managed-source-client-types.js";
import * as out from "./output.js";

/** Answers a later status read can outlast: rate limiting, or PublicAPI or its upstream restarting. */
const INTERRUPTED_READ_HTTP_STATUSES: ReadonlySet<number> = new Set([429, 500, 502, 503, 504]);
/** A failing PublicAPI is never read faster than a healthy one is polled. */
const INTERRUPTED_READ_FLOOR_MS = 2_000;
const INTERRUPTED_READ_JITTER_BASE_MS = 2_000;
const INTERRUPTED_READ_JITTER_CAP_MS = 30_000;

/** One status read that failed in a way the next read may not. */
export interface InterruptedStatusRead {
  readonly reason: "http" | "timeout" | "network";
  readonly httpStatus?: number;
}

/** How a waiting status poll rides out transient read failures before its own deadline. */
export interface StatusWaitOptions {
  /** Read-only command that continues observing the operation in the scope this run used. */
  readonly resumeCommand: string;
  readonly onInterruptedRead?: (read: InterruptedStatusRead) => void;
}

interface StatusWaitClock {
  now(): number;
  sleep(ms: number): Promise<void>;
  random(): number;
}

const SYSTEM_CLOCK: StatusWaitClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random: () => Math.random(),
};

function httpStatusOf(error: object): unknown {
  if ("httpStatus" in error && error.httpStatus !== undefined) return error.httpStatus;
  const details = "details" in error ? error.details : undefined;
  return typeof details === "object" && details !== null && "httpStatus" in details
    ? details.httpStatus
    : undefined;
}

/**
 * Only status reads are ever repeated, so this never decides whether a write is sent again.
 * Other 4xx answers stay final: the operation, scope or sign-in is wrong and another read will not change that.
 */
function interruptedStatusRead(error: unknown): InterruptedStatusRead | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  if (isManagedPublicRequestTimeout(error) || ("cause" in error && isManagedPublicRequestTimeout(error.cause))) {
    return { reason: "timeout" };
  }
  // Node's fetch reports a refused, reset or unresolvable connection this way; any other TypeError is a bug.
  if (error instanceof TypeError && error.message === "fetch failed") return { reason: "network" };
  const httpStatus = httpStatusOf(error);
  return typeof httpStatus === "number" && INTERRUPTED_READ_HTTP_STATUSES.has(httpStatus)
    ? { reason: "http", httpStatus }
    : undefined;
}

/** A floor plus full jitter that doubles with each consecutive failed read, never past the wait deadline. */
function interruptedReadDelayMs(
  consecutiveFailures: number,
  remainingMs: number,
  random: () => number = Math.random,
): number {
  const jitterCeiling = Math.min(
    INTERRUPTED_READ_JITTER_CAP_MS,
    INTERRUPTED_READ_JITTER_BASE_MS * 2 ** Math.max(0, consecutiveFailures - 1),
  );
  const delay = INTERRUPTED_READ_FLOOR_MS + Math.floor(random() * jitterCeiling);
  return Math.max(0, Math.min(delay, remainingMs));
}

function describeInterruptedStatusRead(read: InterruptedStatusRead): string {
  if (read.reason === "http") return `PublicAPI answered HTTP ${read.httpStatus}`;
  return read.reason === "timeout" ? "the status read timed out" : "PublicAPI could not be reached";
}

/** The read-only command that continues observing one EAI-maintained publication in the scope this run used. */
export function managedSourceResumeCommand(
  scope: Pick<CliManagedSourceScope, "tenantId" | "targetTenantId" | "appKey" | "environment">,
  operationId: string,
): string {
  return `eai deploy app ${scope.appKey} --target eai --tenant-id ${scope.tenantId} --target-tenant-id ${scope.targetTenantId} --environment ${scope.environment} --source eai-managed --resume ${operationId} --format json`;
}

/** Text output gets one line per failed read the wait repeats; JSON output stays a single document. */
export function reportStillWaiting(
  format: string,
  operationId: string,
  read: InterruptedStatusRead,
  spinner?: Ora | null,
): void {
  if (format === "json") return;
  const line = `Still waiting for operation ${operationId}: ${describeInterruptedStatusRead(read)}. Reading its status again shortly.`;
  if (spinner?.isSpinning) {
    const text = spinner.text;
    spinner.warn(line);
    spinner.start(text);
    return;
  }
  out.warn(line);
}

/** Repeats a waiting poll's failed status reads, with backoff, until the poll's own deadline. */
export class InterruptedStatusReads {
  private consecutiveFailures = 0;
  private lastFailure?: InterruptedStatusRead;

  constructor(
    private readonly deadlineMs: number,
    private readonly onInterruptedRead: (read: InterruptedStatusRead) => void = () => undefined,
    private readonly clock: StatusWaitClock = SYSTEM_CLOCK,
  ) {}

  /** The read's result, or `undefined` once a transient failure has been reported and waited out. */
  async read<T>(statusRead: () => Promise<T>): Promise<T | undefined> {
    try {
      const value = await statusRead();
      this.consecutiveFailures = 0;
      return value;
    } catch (error) {
      const failure = interruptedStatusRead(error);
      if (!failure) throw error;
      this.consecutiveFailures += 1;
      this.lastFailure = failure;
      this.onInterruptedRead(failure);
      await this.clock.sleep(interruptedReadDelayMs(
        this.consecutiveFailures, this.deadlineMs - this.clock.now(), () => this.clock.random(),
      ));
      return undefined;
    }
  }

  /** Names the failed read when the deadline arrives before another read succeeds. */
  deadlineNote(): string {
    return this.consecutiveFailures > 0 && this.lastFailure
      ? ` Its last status read failed: ${describeInterruptedStatusRead(this.lastFailure)}.`
      : "";
  }
}
