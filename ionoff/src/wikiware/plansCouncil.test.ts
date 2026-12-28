/** What a page carries between ionoff's server and onebrowser's window, with both played here. */
import { carry } from './plansCouncil';

let mockServer: (data: any) => any;
let mockCouncil: (prompt: string, how: any) => Promise<any>;
jest.mock('firebase/functions', () => ({ httpsCallable: () => async (data: any) => ({ data: await mockServer(data.council) }) }));
jest.mock('../firebase/config', () => ({ functions: {} }));
jest.mock('./ionoffAccount', () => ({ chatsOn: () => 'plans', own: { council: (prompt: string, how: any) => mockCouncil(prompt, how) } }));

jest.mock('./tabCouncil', () => ({ tab: {} }));

const posts: any[] = [];
const plays = (say: (data: any) => any) => {
  posts.length = 0;
  mockServer = (data) => { posts.push(data); return say(data); };
};
const asks = (data: any) => (data.said || data.alive ? {} : { ask: 'hi', ais: 3 });
const council = { stage: 'grading', seats: [{ seat: 's1', name: 'Codex', model: 'm' }], answers: [{ seat: 's1', text: 'One' }], grades: [] };

test('the prompt goes to the window, and what comes back goes to the server, the newest last', async () => {
  plays(asks);
  mockCouncil = async (prompt, how) => {
    expect([prompt, how.ais]).toEqual(['hi', 3]);
    how.heard({ ...council, stage: 'answering' });
    how.heard(council);
    await new Promise((resolve) => setTimeout(resolve, 20));
    how.heard(council);
    return { text: 'Both', by: 'Codex, m', council: { ...council, stage: 'combining', writer: 's1' } };
  };
  await carry('c', 'p', Promise.resolve());
  expect(posts[0]).toEqual({ conversationId: 'c', promptId: 'p' });
  expect(posts.filter((p) => p.said).map((p) => [p.said.stage, p.said.text])).toEqual([['grading', undefined], ['done', 'Both']]);
});

test('one answer without a council is a council of one', async () => {
  plays(asks);
  mockCouncil = async () => ({ text: 'Alone', by: 'Claude Code' });
  await carry('c', 'p', Promise.resolve());
  expect(posts[posts.length - 1].said).toMatchObject({ stage: 'done', seats: [{ seat: 'own', name: 'Claude Code', model: '' }], answers: [{ seat: 'own', text: 'Alone' }] });
});

test('a failure is told with what there was before it; a stopped prompt ends in the window and is not told again', async () => {
  plays(asks);
  mockCouncil = async (_, how) => { how.heard(council); throw new Error('The window was closed.'); };
  await carry('c', 'p', Promise.resolve());
  expect(posts[posts.length - 1].said).toMatchObject({ failed: 'The window was closed.', answers: council.answers });
  plays((data) => (data.alive ? { over: true } : asks(data)));
  mockCouncil = (_, how) => new Promise((_yes, no) => how.stop.addEventListener('abort', () => no(new Error('Stopped.'))));
  await carry('c', 'p', Promise.resolve());
  expect(posts.some((p) => p.said)).toBe(false);
});

test('nothing is asked when the server needs nothing', async () => {
  plays(() => ({ over: true }));
  mockCouncil = async () => { throw new Error('asked'); };
  await carry('c', 'p', Promise.resolve());
  expect(posts).toHaveLength(1);
});

test('free AI in this browser is carried the same way, with its ticket', async () => {
  plays((data) => (data.said || data.alive ? {} : { ask: 'hi', ais: 3, ticket: 't' }));
  await carry('c', 'p', Promise.resolve(), async (prompt, { ais, ticket }) => ({ text: `${prompt} ${ais} ${ticket}`, by: 'maker/a', council: council as any }));
  expect(posts[posts.length - 1].said).toMatchObject({ stage: 'done', text: 'hi 3 t' });
});
