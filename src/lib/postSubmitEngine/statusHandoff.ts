import { readPostSubmitFlags, withPostSubmitFlag } from './resolveResumePhase';

const PRE_QUALIFY_PHASES = new Set(['resolving', 'qualify', 'co_qualify']);
const SIGNING_SENT_KEY = '_meta.signing.sentAt';

export function localDateStamp(now = new Date()): string {
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

/** First entry only. A later Qualified write supersedes this status. */
export function submittedStatusWrite(
  formData: Record<string, unknown>,
  phase: string,
  today: string
): { fields: Record<string, unknown>; next: Record<string, unknown> } | null {
  if (!PRE_QUALIFY_PHASES.has(phase)) return null;
  if (readPostSubmitFlags(formData).submittedStampWritten === true) return null;
  return {
    fields: { Status: 'Submitted', 'Submitted Date': today },
    next: withPostSubmitFlag(formData, 'submittedStampWritten'),
  };
}

/**
 * Status is written only when signing completion is stamped for the first time.
 * A file that already has sentAt (DO Issued / Disbursed) is left alone.
 */
export function signingStatusWrite(
  formData: Record<string, unknown>,
  sentAt: string
): { fields: Record<string, unknown>; next: Record<string, unknown>; wroteStatus: boolean } {
  if (String(formData[SIGNING_SENT_KEY] || '').trim()) {
    return { fields: {}, next: formData, wroteStatus: false };
  }
  const stamped = { ...formData, [SIGNING_SENT_KEY]: sentAt };
  return {
    fields: { Status: 'Under Finance Review' },
    next: withPostSubmitFlag(stamped, 'signingsentWritten'),
    wroteStatus: true,
  };
}
