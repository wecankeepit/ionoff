import type { Words } from './look.js';
import type { Picture } from './pictures.js';

/** A change a visitor has on. `own` is what the site's own `take` gave. */
export interface Change<Own = unknown> { wish: string; css: string; pictures?: Picture[]; own?: Own }
export interface Wish<Own = unknown> {
  wish: string; page: string; target: string; css: string; changes: Change<Own>[];
  files: { name: string; text: string }[];
  messages: { role: 'user' | 'assistant'; content: string }[];
}
export interface Answer { say: string; css: string; later: boolean; pictures?: Picture[] }
export interface BoxAccount { line: { text: string; button: string; busy?: boolean }; act(typed: string): void; changed?: () => void }
export interface Options<Own = unknown, A extends Answer = Answer> {
  name: string;
  site?: string;
  ask: (wish: Wish<Own>) => Promise<A>;
  protect?: string[];
  room?: 'page' | 'site';
  answers?: string;
  attach?: boolean;
  mark?: boolean;
  suggestions?: string[];
  own?: { take: (from: A | Own) => Own | null; wear: (changes: Change<Own>[]) => void } | null;
  promptBox?: string;
  looksLikeWish?: (text: string) => boolean;
  note?: string;
  words?: Words;
  closed?: string;
  prompt?: string;
  home?: boolean;
  phone?: string;
  account?: BoxAccount | null;
  /** The public code, for "clone to elsewhere"; '' leaves it out. */ code?: string | (() => string);
  onEvent?: (kind: string, detail?: object) => void;
}
export interface Box { open(text?: string): void; close(focus?: boolean): void; tell(text: string): void; host: HTMLElement; answers: HTMLElement; /** An empty place under the box, for what a site shows there while it works. */ under: HTMLElement; place(): void }
export function mount<Own = unknown, A extends Answer = Answer>(options: Options<Own, A>): Box;
