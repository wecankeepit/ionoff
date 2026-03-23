declare module 'howler' {
  export class Howl {
    constructor(options: {
      src: string | string[];
      volume?: number;
      html5?: boolean;
      preload?: boolean | 'metadata' | 'auto' | 'none';
      autoplay?: boolean;
      loop?: boolean;
      rate?: number;
      sprite?: { [name: string]: [number, number] | [number, number, boolean] };
      pool?: number;
      format?: string | string[];
      xhr?: {
        method?: string;
        headers?: { [key: string]: string };
        withCredentials?: boolean;
      };
      onload?: () => void;
      onloaderror?: (id: number, error: unknown) => void;
      onplayerror?: (id: number, error: unknown) => void;
      onplay?: (id: number) => void;
      onend?: (id: number) => void;
      onpause?: (id: number) => void;
      onstop?: (id: number) => void;
      onmute?: (id: number) => void;
      onvolume?: (id: number) => void;
      onrate?: (id: number) => void;
      onseek?: (id: number) => void;
      onfade?: (id: number) => void;
      onunlock?: () => void;
    });
    play(spriteOrId?: string | number): number;
    pause(id?: number): this;
    stop(id?: number): this;
    mute(): boolean;
    mute(muted: boolean, id?: number): this;
    volume(): number;
    volume(volume: number, id?: number): this;
    fade(from: number, to: number, duration: number, id?: number): this;
    rate(): number;
    rate(rate: number, id?: number): this;
    seek(): number;
    seek(seek: number, id?: number): this;
    loop(): boolean;
    loop(loop: boolean, id?: number): this;
    playing(id?: number): boolean;
    duration(id?: number): number;
    state(): 'unloaded' | 'loading' | 'loaded';
    load(): this;
    unload(): void;
    on(event: string, listener: (...args: any[]) => void, id?: number): this;
    off(event: string, listener?: (...args: any[]) => void, id?: number): this;
    once(event: string, listener: (...args: any[]) => void, id?: number): this;
  }

  export class Howler {
    static volume(): number;
    static volume(volume: number): Howler;
    static mute(): boolean;
    static mute(muted: boolean): Howler;
    static codecs(ext: string): boolean;
    static ctx: AudioContext | null;
  }
}

