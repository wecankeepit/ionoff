export interface Picture { url: string; width?: number; height?: number; alt: string; by: string; license: string; page: string; beside: string; where: 'before' | 'after' | 'inside' }
export const HOSTS: string[];
export const CREDIT: string;
export function safePictures(list: unknown): Picture[] | null;
export function pictureKeeper(options?: { protect?: string[]; host?: Element | null }): { show(list: Picture[]): number };
