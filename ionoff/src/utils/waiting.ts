import { Message } from '../types';

const GIVEN_UP_MS = 10 * 60_000;

/**
 * What the visitor is waiting for, in words. Between the answers and the combined one lie 20 seconds or more in which nothing else moves.
 * null when the last prompt waits for nothing, or its combined answer has a place of its own already.
 */
export function waitingFor(messages: Message[], now = Date.now()): string | null {
  const current = messages.filter(m => !m.overwritten);
  const prompt = [...current].reverse().find(m => m.role === 'user');
  if (!prompt || prompt.status === 'failed' || prompt.stoppedBeforeEOP || prompt.eop) return null;
  const sent = prompt.timestamp.getTime();
  if (now - sent > GIVEN_UP_MS) return null;
  // Stopped, or gone wrong
  if (current.some(m => /^ionoff-(system|error)$/.test(m.modelUsed || '') && m.timestamp.getTime() >= sent)) return null;

  const replies = current.filter(m => m.userPromptMessageId === prompt.id);
  if (replies.some(m => m.isSynthesized && !m.synthesisVariant)) return null;
  const asked = prompt.sendConfig?.selectedModels?.length || 0;
  if (!asked) return null;
  const answers = replies.filter(m => m.isPromptResponse && !m.isHumanResponse).length;
  const ais = asked === 1 ? 'the AI' : `${asked} AIs`;
  if (prompt.gradingDone) return answers > 1 ? 'Combining the answers into one' : null;
  if (!answers) return prompt.searching ? `Searched the web for “${prompt.searching}”. Waiting for ${ais} to answer` : `Waiting for ${ais} to answer`;
  if (answers < asked) return `${answers} of ${ais} answered, waiting for the rest`;
  return asked === 1 ? null : `${asked === 2 ? 'Both' : `All ${asked}`} answered. Now the answers are graded`;
}
