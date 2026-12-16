/** Isolate and bundle the official, in-memory session data implementation.
 * Don't create a persisted DSH conversation for a panel recording. */
import { randomUUID } from 'node:crypto';
import { buildSessionHeader, checkSessionLog, type SessionId } from '@deepseek-ai/dsh-session';
import { ArraySessionData } from '@deepseek-ai/dsh-session-data';
import { createUserMessage } from '@deepseek-ai/dsh-llm/message';

export function recordingData(service: any) {
  const id = randomUUID() as SessionId;
  return new ArraySessionData(checkSessionLog(id, buildSessionHeader(id), [], undefined, 'snapshot'), service);
}

export const message = (content: any[]) => createUserMessage({ source: { kind: 'user' }, content });
