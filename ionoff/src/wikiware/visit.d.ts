export function visitWatch(post: (message: unknown) => void, options?: { words?: 'all' | 'public' }): () => void;
export function visitRecorder(send: (part: object, leaving: boolean) => void): { take(where: 'page' | 'box', message: unknown): void; count(what: 'undo' | 'reset'): void };
