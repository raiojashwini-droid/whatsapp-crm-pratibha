/** Saved on a message that never reached the send queue, so a late job for it sends nothing. */
export const NOT_QUEUED_REASON = 'The message could not be queued for sending. Please retry.';

/**
 * Held in errorReason while a message is still 'queued' and one sender has it. Taking it is a
 * single conditional update, so two jobs, or a job and the queue-failure handler, never both act.
 */
export const SENDING_MARKER = 'sending';
