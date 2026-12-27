import { looksLikeWish } from './start';

jest.mock('../firebase/config', () => ({ functions: {} }));
jest.mock('firebase/functions', () => ({ httpsCallable: () => async () => ({ data: {} }) }));

test('offers to change ionoff only for prompts about the page', () => {
  ['make the buttons bigger', 'Can you hide the dots', 'please make this page darker', 'change the font of ionoff'].forEach((t) =>
    expect(looksLikeWish(t)).toBe(true));
  ['make this shorter', 'what is the best app for tides?', 'add salt to the soup recipe', 'write about the page of a book', ''].forEach((t) =>
    expect(looksLikeWish(t)).toBe(false));
});
