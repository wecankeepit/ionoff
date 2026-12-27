import { Message } from '../types';
import { waitingFor } from './waiting';

const at = new Date('2026-12-26T12:00:00Z');
const now = at.getTime() + 5000;
const prompt = (more = {}, asked = 3) => ({
  id: 'p', role: 'user', content: 'hello', timestamp: at, sendConfig: { selectedModels: Array(asked).fill({ openrouterId: 'x' }) }, ...more,
}) as unknown as Message;
const reply = (id: string, more = {}) => ({
  id, role: 'assistant', content: 'hi', timestamp: at, modelUsed: 'x', isPromptResponse: true, userPromptMessageId: 'p', ...more,
}) as unknown as Message;
const three = [reply('1'), reply('2'), reply('3')];

test('says what is going on, from the prompt to the combined answer', () => {
  expect(waitingFor([], now)).toBeNull();
  expect(waitingFor([prompt()], now)).toBe('Waiting for 3 AIs to answer');
  expect(waitingFor([prompt({ searching: 'basil light' })], now)).toBe('Searched the web for “basil light”. Waiting for 3 AIs to answer');
  expect(waitingFor([prompt(), reply('1')], now)).toBe('1 of 3 AIs answered, waiting for the rest');
  expect(waitingFor([prompt(), ...three], now)).toBe('All 3 answered. Now the answers are graded');
  expect(waitingFor([prompt({ sendConfig: { selectedModels: ['a', 'b'] } as any }), ...three.slice(0, 2)], now)).toBe('Both answered. Now the answers are graded');
  expect(waitingFor([prompt({ gradingDone: true }), ...three], now)).toBe('Combining the answers into one');
  expect(waitingFor([prompt({ gradingDone: true }), ...three, reply('4', { isPromptResponse: false, isSynthesized: true, synthesizing: true })], now)).toBeNull();
});

test('a single AI is not graded', () => {
  expect(waitingFor([prompt({}, 1)], now)).toBe('Waiting for the AI to answer');
  expect(waitingFor([prompt({}, 1), reply('1')], now)).toBeNull();
});

test('says nothing after a failure, a stop or ten minutes', () => {
  expect(waitingFor([prompt({ status: 'failed' })], now)).toBeNull();
  expect(waitingFor([prompt({ stoppedBeforeEOP: true })], now)).toBeNull();
  expect(waitingFor([prompt(), reply('s', { modelUsed: 'ionoff-system', isPromptResponse: false })], now)).toBeNull();
  expect(waitingFor([prompt()], now + 600_000)).toBeNull();
});
