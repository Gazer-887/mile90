import type { ExternalCliEvent, ExternalCliService } from '../main/external-cli-service.js';

const MAX_DIFF_MANIFEST_LINES = 40;
const MAX_LAST_LINE_CHARS = 300;

/**
 * Format an internal wakeup prompt for a finished `delivery: 'worker'` task.
 *
 * Keeps output strictly internal (summary + changed file list only, never full diffs
 * or raw logs) so the parent main session can decide the next step without polluting chat.
 */
export function formatExternalCliWorkerWakeupPrompt(event: ExternalCliEvent): string {
  const { task } = event;
  const lines = [
    `[External CLI Worker Completed] (internal notification — do NOT echo raw logs or treat as user input)`,
    `taskId: ${task.taskId}`,
    `profile: ${task.name} (${task.profileId})`,
    `mode: ${task.mode}`,
    `status: ${task.status}`,
    `durationMs: ${task.durationMs}`,
  ];
  if (task.error) {
    lines.push(`error: ${task.error}`);
  }
  if (event.internalSummary) {
    lines.push(`summary: ${event.internalSummary}`);
  }
  if (task.lastLine) {
    lines.push(`lastLine: ${task.lastLine.slice(-MAX_LAST_LINE_CHARS)}`);
  }
  if (task.mode === 'worktree') {
    const files = event.diffManifest ?? [];
    lines.push(`changedFiles: ${files.length}`);
    for (const file of files.slice(0, MAX_DIFF_MANIFEST_LINES)) {
      lines.push(`  - [${file.status}] ${file.path} (+${file.additions}/-${file.deletions})`);
    }
    if (files.length > MAX_DIFF_MANIFEST_LINES) {
      lines.push(`  - ... (+${files.length - MAX_DIFF_MANIFEST_LINES} more files)`);
    }
    lines.push('note: Worktree changes remain isolated and unapplied until the user reviews and manually clicks Apply.');
  }
  return lines.join('\n');
}

/**
 * Subscribe to `ExternalCliService` completion events and wake the owning main session
 * when a `delivery === 'worker'` task finishes.
 */
export function wireExternalCliWorkerWakeup(
  service: Pick<ExternalCliService, 'subscribe'>,
  dispatchInternalWakeup: (input: { sessionId: string; prompt: string; timerId: string }) => boolean,
): () => void {
  return service.subscribe((event) => {
    if (event.type !== 'completed') return;
    if (event.task.delivery !== 'worker') return;
    const sessionId = event.task.sessionId?.trim();
    if (!sessionId) return;
    dispatchInternalWakeup({
      sessionId,
      prompt: formatExternalCliWorkerWakeupPrompt(event),
      timerId: `ext_worker_${event.task.taskId}`,
    });
  });
}
