// What runs in the background, after the request that started it is answered, so the app or the
// browser tab that asked for it can go away: the transcription of a recording, and its follow-up.
import { WorkflowEntrypoint } from 'cloudflare:workers';
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import { SttError } from './elevenlabs.ts';
import { FollowUpError, followUpFailed, writeFollowUp } from './followUp.ts';
import type { AppEnv } from './http.ts';
import { transcribeNow, transcriptionFailed } from './recordings.ts';

export class TranscribeWorkflow extends WorkflowEntrypoint<AppEnv, { id: string }> {
  async run(event: WorkflowEvent<{ id: string }>, step: WorkflowStep): Promise<void> {
    const { id } = event.payload;
    try {
      // ElevenLabs answers when it is done, minutes for a long call. A failed attempt (ElevenLabs
      // down, a network error) is tried twice more.
      await step.do('transcribe', { retries: { limit: 2, delay: '1 minute', backoff: 'exponential' }, timeout: '45 minutes' }, async () => {
        try {
          await transcribeNow(this.env, id);
        } catch (error) {
          if (error instanceof SttError && error.permanent) throw new NonRetryableError(error.message);
          throw error;
        }
      });
    } catch (error) {
      await step.do('mark as failed', async () => {
        await transcriptionFailed(this.env, id, error instanceof Error ? error.message : String(error));
      });
    }
  }
}

export class FollowUpWorkflow extends WorkflowEntrypoint<AppEnv, { id: string; to: string; requestedAt: string }> {
  async run(event: WorkflowEvent<{ id: string; to: string; requestedAt: string }>, step: WorkflowStep): Promise<void> {
    const { id, to, requestedAt } = event.payload;
    try {
      await step.do('write', { retries: { limit: 1, delay: '10 seconds' }, timeout: '12 minutes' }, async () => {
        try {
          await writeFollowUp(this.env, id, to, requestedAt);
        } catch (error) {
          if (error instanceof FollowUpError) throw new NonRetryableError(error.message);
          throw error;
        }
      });
    } catch (error) {
      await step.do('mark as failed', async () => {
        // A step's error arrives with its class in front of the message.
        const message = (error instanceof Error ? error.message : String(error)).replace(/^\w*Error: /, '');
        await followUpFailed(this.env, id, to, requestedAt, message);
      });
    }
  }
}
