// The transcription of one recording, in the background: it goes on after the request that started
// it is answered, so the app or the browser tab that asked for it can go away.
import { WorkflowEntrypoint } from 'cloudflare:workers';
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import { SttError } from './elevenlabs.ts';
import type { AppEnv } from './http.ts';
import { transcribeNow, transcriptionFailed } from './recordings.ts';

/** The recording, and the address the worker was asked at (`https://mr.isaykin.com`). */
export interface TranscribeParams {
  id: string;
  origin: string;
}

export class TranscribeWorkflow extends WorkflowEntrypoint<AppEnv, TranscribeParams> {
  async run(event: WorkflowEvent<TranscribeParams>, step: WorkflowStep): Promise<void> {
    const { id, origin } = event.payload;
    try {
      // ElevenLabs answers when it is done, minutes for a long call. A failed attempt (ElevenLabs
      // down, a network error) is tried twice more.
      await step.do('transcribe', { retries: { limit: 2, delay: '1 minute', backoff: 'exponential' }, timeout: '45 minutes' }, async () => {
        try {
          await transcribeNow(this.env, id, origin);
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
