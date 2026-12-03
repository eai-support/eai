import process from 'node:process';
import { findGuidance } from './error-guidance/match.js';
import { formatGuidanceText } from './error-guidance/render.js';
import { recordSupportError } from './support-context.js';
import { isMachineReadableInvocation } from './update-check.js';

/** PublicAPI's out-of-credits answer (#3502): HTTP 402 with `error: "CREDITS_EXHAUSTED"`. */
export const CREDITS_EXHAUSTED_STATUS = 402;
export const CREDITS_EXHAUSTED_CODE = 'CREDITS_EXHAUSTED';

let explained = false;

/**
 * Explain an out-of-credits refusal once per run, whichever command made the request.
 *
 * Every command reports its own failure afterwards; this adds the plain reason and what to do.
 * Machine-readable runs (`--format json`, `--json`) keep stderr for their JSON envelope, so they
 * only record the guidance code for `eai support`. Reads a clone, so the caller's body is untouched.
 */
export async function explainCreditsExhausted(
  response: Response,
  args: readonly string[] = process.argv.slice(2),
): Promise<boolean> {
  if (explained || response.status !== CREDITS_EXHAUSTED_STATUS) return false;
  let body: unknown;
  try {
    body = await response.clone().json();
  } catch {
    return false;
  }
  if (typeof body !== 'object' || body === null || (body as { error?: unknown }).error !== CREDITS_EXHAUSTED_CODE) {
    return false;
  }
  const guidance = findGuidance({ status: CREDITS_EXHAUSTED_STATUS, serverCode: CREDITS_EXHAUSTED_CODE });
  if (!guidance) return false;
  explained = true;
  recordSupportError({ code: guidance.code, reasonCode: guidance.reasonCode });
  if (!isMachineReadableInvocation(args)) console.error(`✗ ${formatGuidanceText(guidance)}`);
  return true;
}

/** Test hook: allow the explanation to show again. */
export function resetCreditsExhaustedExplanation(): void {
  explained = false;
}
