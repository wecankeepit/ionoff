/**
 * The conversation as a letter-size PDF, made in the visitor's own browser.
 *
 * The messages on the page are copied into a hidden frame as wide as the paper's text, laid out there by the
 * browser in the light theme, and each line is then written into the PDF where the browser put it. So the PDF
 * shows what the page shows (what is collapsed stays collapsed), but with real text and links, and with page
 * breaks between lines. Controls are left out.
 *
 * Marks in the page's own HTML:
 *   data-transcript="skip"         left out
 *   data-transcript="keep"         a button that is content, such as an AI's name
 *   data-transcript-text="words"   these words stand in its place ("" leaves it out)
 */
import type { PDFDocument, PDFFont, PDFImage, PDFPage, Color } from 'pdf-lib';

type PdfLib = typeof import('pdf-lib');

export interface TranscriptInfo {
  title: string;
  url: string;
  savedAt: Date;
}

// Letter paper, in points
const PAGE_WIDTH = 612;
const PAGE_HEIGHT = 792;
const MARGIN_X = 45;
const MARGIN_TOP = 45;
const MARGIN_BOTTOM = 54;

/** Width of the hidden frame. Its 16px text comes out at 11.4 points. */
export const FRAME_WIDTH = 731;
const SCALE = (PAGE_WIDTH - 2 * MARGIN_X) / FRAME_WIDTH;
/** What fits on one page, in the frame's pixels */
export const PAGE_PIXELS = (PAGE_HEIGHT - MARGIN_TOP - MARGIN_BOTTOM) / SCALE;

const FONT_FILES = {
  regular: 'Inter_400Regular.ttf',
  italic: 'Inter_400Regular_Italic.ttf',
  bold: 'Inter_700Bold.ttf',
  boldItalic: 'Inter_700Bold_Italic.ttf',
  mono: 'DejaVuSansMono.ttf',
  monoBold: 'DejaVuSansMono-Bold.ttf',
  symbols: 'DejaVuSans.ttf',
};
type FontKey = keyof typeof FONT_FILES;

interface LoadedFont {
  bytes: ArrayBuffer;
  has: (codePoint: number) => boolean;
  /** Share of the font size above the baseline */
  ascent: number;
}
type Fonts = Record<FontKey, LoadedFont>;

let fontsLoading: Promise<Fonts> | null = null;

async function loadFonts(): Promise<Fonts> {
  const fontkit = (await import('@pdf-lib/fontkit')).default;
  const entries = await Promise.all(
    (Object.keys(FONT_FILES) as FontKey[]).map(async key => {
      const response = await fetch(`${process.env.PUBLIC_URL || ''}/transcript-fonts/${FONT_FILES[key]}`);
      if (!response.ok) throw new Error(`Font ${FONT_FILES[key]}: ${response.status}`);
      const bytes = await response.arrayBuffer();
      const font = fontkit.create(new Uint8Array(bytes) as any) as any;
      return [key, {
        bytes,
        has: (codePoint: number) => font.hasGlyphForCodePoint(codePoint),
        ascent: font.ascent / font.unitsPerEm,
      }] as const;
    })
  );
  return Object.fromEntries(entries) as Fonts;
}

const FRAME_CSS = `
  ${[
    ['TranscriptSans', 'regular', 400, 'normal'],
    ['TranscriptSans', 'italic', 400, 'italic'],
    ['TranscriptSans', 'bold', 700, 'normal'],
    ['TranscriptSans', 'boldItalic', 700, 'italic'],
    ['TranscriptMono', 'mono', 400, 'normal'],
    ['TranscriptMono', 'monoBold', 700, 'normal'],
    ['TranscriptSymbols', 'symbols', 400, 'normal'],
  ].map(([family, key, weight, style]) =>
    `@font-face { font-family: ${family}; font-weight: ${weight}; font-style: ${style}; src: url("__FONTS__/${FONT_FILES[key as FontKey]}"); }`
  ).join('\n')}
  html, body { margin: 0 !important; padding: 0 !important; background: #fff !important; color-scheme: only light; }
  body { width: ${FRAME_WIDTH}px; }
  *, *::before, *::after {
    font-family: TranscriptSans, TranscriptSymbols, sans-serif !important;
    font-kerning: none !important;
    font-variant-ligatures: none !important;
    font-feature-settings: "calt" 0 !important;
    letter-spacing: 0 !important;
    text-transform: none !important;
    animation: none !important;
    transition: none !important;
    transform: none !important;
    -webkit-text-size-adjust: 100%;
    text-size-adjust: 100%;
  }
  pre, pre *, code, code *, .font-mono, .font-mono * { font-family: TranscriptMono, TranscriptSymbols, monospace !important; }
  /* Nothing scrolls on paper */
  .transcript * { max-height: none !important; overflow: visible !important; }
  .transcript pre, .transcript pre * { white-space: pre-wrap !important; overflow-wrap: anywhere; }
  .transcript { overflow-wrap: anywhere; padding: 3px; }
  .transcript > div { max-width: none !important; }
  .transcript table { max-width: 100%; border-collapse: collapse; margin: 12px 0; font-size: 13px; }
  .transcript th, .transcript td { border: 1px solid #d4d4d8; padding: 5px 8px; vertical-align: top; overflow-wrap: break-word; }
  .transcript th { background: #f4f4f5; }
  .transcript img { max-width: 100%; height: auto; }
  .transcript details[open] { margin-bottom: 12px; }
  .transcript .animate-spin { display: none !important; }
  /* A prompt is white on black on the page. On paper that would be whole pages of ink. */
  .transcript .user-prompt { background: #e8eaed !important; color: #000 !important; max-width: 92% !important; }
  .transcript .user-prompt a { color: #1d4ed8 !important; }
  /* The single AIs' answers stay lighter than the final one, but dark enough to read in print */
  .transcript [class~="text-foreground/50"], .transcript .markdown-content.text-muted-foreground { color: #4b5563 !important; }
`;

/** Turns the copied messages into what belongs on paper. Exported for its test. */
export function dropControls(root: HTMLElement): void {
  root.querySelectorAll<HTMLElement>('[data-transcript-text]').forEach(element => {
    const words = element.getAttribute('data-transcript-text');
    if (!words) {
      element.remove();
      return;
    }
    const span = element.ownerDocument.createElement('span');
    span.className = element.className;
    span.style.fontSize = '12px';
    span.textContent = words;
    element.replaceWith(span);
  });
  root.querySelectorAll('[data-transcript="skip"], script, style, textarea, input, select, svg, [role="tooltip"]')
    .forEach(element => element.remove());
  root.querySelectorAll('details').forEach(panel => {
    if (panel.open) {
      // On the page it is a narrow column at the right. Paper has no scrolling, so it gets the full width.
      const holder = panel.parentElement!;
      holder.style.width = '100%';
      holder.style.maxWidth = '100%';
      return;
    }
    // A closed panel shows its line only, but the browser still gives places to the text inside
    Array.from(panel.childNodes).forEach(child => {
      if (child.nodeName !== 'SUMMARY') child.remove();
    });
  });
  root.querySelectorAll('button').forEach(button => {
    if (button.getAttribute('data-transcript') !== 'keep') button.remove();
  });
}

function nextLoad(target: HTMLElement): Promise<void> {
  return new Promise(resolve => {
    const done = () => resolve();
    target.addEventListener('load', done, { once: true });
    target.addEventListener('error', done, { once: true });
    setTimeout(done, 15000);
  });
}

async function layOut(messages: HTMLElement): Promise<{ frame: HTMLIFrameElement; root: HTMLElement }> {
  const frame = document.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.style.cssText = `position:fixed;left:-10000px;top:0;width:${FRAME_WIDTH}px;height:1000px;border:0;visibility:hidden`;
  document.body.appendChild(frame);
  try {
    const page = frame.contentDocument!;
    page.open();
    page.write('<!DOCTYPE html><html lang="en"><head></head><body></body></html>');
    page.close();

    const waits: Promise<unknown>[] = [];
    document.querySelectorAll<HTMLElement>('style, link[rel="stylesheet"]').forEach(sheet => {
      // Another site's sheet here is only the web font, which the PDF's own font replaces
      if (sheet instanceof HTMLLinkElement && new URL(sheet.href).origin !== window.location.origin) return;
      const copy = page.importNode(sheet, true);
      if (copy instanceof HTMLLinkElement || copy.tagName === 'LINK') waits.push(nextLoad(copy));
      page.head.appendChild(copy);
    });
    const style = page.createElement('style');
    style.textContent = FRAME_CSS.replace(/__FONTS__/g, `${window.location.origin}${process.env.PUBLIC_URL || ''}/transcript-fonts`);
    page.head.appendChild(style);

    const root = page.createElement('div');
    root.className = 'transcript';
    Array.from(messages.childNodes).forEach(node => root.appendChild(page.importNode(node, true)));
    dropControls(root);
    page.body.appendChild(root);

    root.querySelectorAll('img').forEach(image => {
      image.loading = 'eager';
      if (!image.complete) waits.push(nextLoad(image));
    });
    await Promise.all(waits);
    await Promise.all([
      ...['400', '700', 'italic 400', 'italic 700'].map(look => page.fonts.load(`${look} 16px TranscriptSans`)),
      ...['400', '700'].map(look => page.fonts.load(`${look} 16px TranscriptMono`)),
      page.fonts.load('16px TranscriptSymbols', '→'),
    ]);
    await page.fonts.ready;
    return { frame, root };
  } catch (error) {
    frame.remove();
    throw error;
  }
}

interface Rgba { r: number; g: number; b: number; a: number }
interface Box { x: number; y: number; width: number; height: number }
type Shape =
  | (Box & { kind: 'fill'; color: Rgba; radius: number })
  | (Box & { kind: 'outline'; color: Rgba; radius: number; line: number })
  | (Box & { kind: 'text'; text: string; font: FontKey; size: number; baseline: number; color: Rgba; heading: boolean })
  | (Box & { kind: 'drawnText'; text: string; css: string; baseline: number; color: Rgba; heading: boolean })
  | (Box & { kind: 'image'; source: HTMLImageElement })
  | (Box & { kind: 'link'; href: string });

export function parseColor(value: string): Rgba {
  const numbers = value.match(/[\d.]+/g)?.map(Number) || [];
  if (!/^rgba?\(/.test(value) || numbers.length < 3) return { r: 0, g: 0, b: 0, a: 0 };
  return { r: numbers[0] / 255, g: numbers[1] / 255, b: numbers[2] / 255, a: numbers[3] ?? 1 };
}

/**
 * Which font draws each stretch of a text: its own, the symbols font, or none (null) for emoji and for scripts
 * neither font has. Those stretches are drawn by the browser and go into the PDF as small pictures.
 */
export function splitByFont(
  text: string,
  own: FontKey,
  has: (font: FontKey, codePoint: number) => boolean
): { text: string; font: FontKey | null; start: number }[] {
  const Segmenter = (Intl as any).Segmenter;
  const characters: string[] = Segmenter
    ? Array.from(new Segmenter().segment(text), (part: any) => part.segment)
    : Array.from(text);
  const runs: { text: string; font: FontKey | null; start: number }[] = [];
  let start = 0;
  characters.forEach(character => {
    const codePoints = Array.from(character, c => c.codePointAt(0)!);
    // Right-to-left and joined scripts need shaping, and U+FE0F asks for the colored emoji
    const needsShaping = codePoints.some(c =>
      (c >= 0x590 && c <= 0x8ff) || (c >= 0xfb1d && c <= 0xfeff) || c === 0xfe0f || c === 0x200d || c >= 0x1f000);
    const font = needsShaping ? null
      : codePoints.every(c => has(own, c)) ? own
      : codePoints.every(c => has('symbols', c)) ? 'symbols'
      : null;
    const last = runs[runs.length - 1];
    if (last && (last.font === font || (last.font === null && character === ' '))) last.text += character;
    else runs.push({ text: character, font, start });
    start += character.length;
  });
  return runs;
}

/** Reads the laid-out copy: every line of text, ground, border, picture and link, with its place. */
function readShapes(root: HTMLElement, fonts: Fonts): Shape[] {
  const page = root.ownerDocument;
  const view = page.defaultView!;
  const range = page.createRange();
  const shapes: Shape[] = [];
  const has = (font: FontKey, codePoint: number) => fonts[font].has(codePoint);
  const box = (rect: DOMRect): Box =>
    ({ x: rect.left + view.scrollX, y: rect.top + view.scrollY, width: rect.width, height: rect.height });

  const readText = (node: Text, style: CSSStyleDeclaration, opacity: number, heading: boolean) => {
    const text = node.data;
    const mono = style.fontFamily.includes('TranscriptMono');
    const bold = Number(style.fontWeight) >= 600;
    const italic = style.fontStyle !== 'normal';
    const own: FontKey = mono ? (bold ? 'monoBold' : 'mono')
      : bold ? (italic ? 'boldItalic' : 'bold') : (italic ? 'italic' : 'regular');
    const size = parseFloat(style.fontSize);
    const color = parseColor(style.color);
    color.a *= opacity;
    if (color.a === 0) return;

    const rectsOf = (from: number, to: number) => {
      range.setStart(node, from);
      range.setEnd(node, to);
      return Array.from(range.getClientRects()).filter(rect => rect.width > 0);
    };
    let line: { from: number; to: number; rect: Box } | null = null;
    const finishLine = () => {
      if (!line) return;
      const { from, to, rect } = line;
      line = null;
      const baseline = rect.y + fonts[own].ascent * size;
      splitByFont(text.slice(from, to).replace(/\s/g, ' '), own, has).forEach((run, index) => {
        if (!run.text.trim()) return;
        const start = from + run.start;
        const first = index === 0 ? null : rectsOf(start, start + run.text.length)[0];
        const place = { ...rect, x: first ? box(first).x : rect.x };
        const common = { ...place, text: run.text, baseline, color, heading };
        if (run.font) {
          shapes.push({ kind: 'text', font: run.font, size, ...common });
        } else {
          const width = rectsOf(start, start + run.text.length).reduce((sum, r) => sum + r.width, 0);
          shapes.push({
            kind: 'drawnText',
            css: `${style.fontStyle} ${style.fontWeight} ${size}px TranscriptSans, TranscriptSymbols, sans-serif`,
            ...common,
            width,
          });
        }
      });
    };
    const add = (from: number, to: number, rect: Box) => {
      // The same line goes on, with nothing but a plain space in between
      if (line && Math.abs(line.rect.y - rect.y) < 2 && line.to === from
        && Math.abs(line.rect.x + line.rect.width - rect.x) < 0.6) {
        line.to = to;
        line.rect.width = rect.x + rect.width - line.rect.x;
      } else {
        finishLine();
        line = { from, to, rect: { ...rect } };
      }
    };
    const words = /[^\S\u00a0]|(?:\S|\u00a0)+/g;
    for (let word = words.exec(text); word; word = words.exec(text)) {
      const from = word.index;
      const to = from + word[0].length;
      if (word[0] === '\n' || word[0] === '\t') {
        finishLine();
        continue;
      }
      const rects = rectsOf(from, to);
      if (rects.length === 0) continue;
      if (rects.length === 1) {
        add(from, to, box(rects[0]));
        continue;
      }
      // A long word broken over lines, or one with a stretch in another direction
      let at = from;
      for (const character of Array.from(word[0])) {
        const rect = rectsOf(at, at + character.length)[0];
        if (rect) add(at, at + character.length, box(rect));
        else if (line) (line as { to: number }).to = at + character.length;
        at += character.length;
      }
    }
    finishLine();
  };

  const readMarker = (item: HTMLElement, style: CSSStyleDeclaration, opacity: number) => {
    const list = item.parentElement;
    if (!list || style.display !== 'list-item' || style.listStyleType === 'none') return;
    const size = parseFloat(style.fontSize);
    const lineHeight = parseFloat(style.lineHeight) || size * 1.5;
    // The first line's place: the first text in the item, which may stand in a paragraph
    const walker = page.createTreeWalker(item, view.NodeFilter.SHOW_TEXT);
    let first: DOMRect | undefined;
    while (!first && walker.nextNode()) {
      range.selectNodeContents(walker.currentNode);
      first = Array.from(range.getClientRects()).find(rect => rect.width > 0);
    }
    const itemBox = box(item.getBoundingClientRect());
    const ownHeight = size * 1.21;
    // Beside smaller text, such as code, in the middle of it; beside plain text on its line
    const y = first ? box(first).y + (Math.abs(first.height - ownHeight) < 3 ? 0 : (first.height - ownHeight) / 2) : itemBox.y + (lineHeight - ownHeight) / 2;
    const color = parseColor(style.color);
    color.a *= opacity;
    const baseline = y + fonts.regular.ascent * size;
    if (list.tagName === 'OL') {
      const items = Array.from(list.children).filter(child => child.tagName === 'LI') as HTMLLIElement[];
      let number = (list as HTMLOListElement).start || 1;
      for (const other of items) {
        if (other.hasAttribute('value')) number = other.value;
        if (other === item) break;
        number += 1;
      }
      const text = `${number}.`;
      const pen = (page.createElement('canvas') as HTMLCanvasElement).getContext('2d')!;
      pen.font = `${size}px TranscriptSans`;
      const width = pen.measureText(text).width;
      shapes.push({
        kind: 'text', text, font: 'regular', size, baseline, color, heading: true,
        x: itemBox.x - width - size * 0.35, y, width, height: ownHeight,
      });
    } else {
      shapes.push({
        kind: 'text', text: '•', font: 'regular', size, baseline, color, heading: true,
        x: itemBox.x - size, y, width: size * 0.6, height: ownHeight,
      });
    }
  };

  const visit = (element: HTMLElement, parentOpacity: number, inHeading: boolean) => {
    const style = view.getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden') return;
    const opacity = parentOpacity * parseFloat(style.opacity || '1');
    const heading = inHeading || /^(H[1-6]|TH)$/.test(element.tagName);
    const rects = Array.from(element.getClientRects()).map(box).filter(rect => rect.width > 0);
    const radius = parseFloat(style.borderTopLeftRadius) || 0;

    const ground = parseColor(style.backgroundColor);
    ground.a *= opacity;
    if (ground.a > 0) rects.forEach(rect => shapes.push({ kind: 'fill', ...rect, color: ground, radius }));

    const sides = (['Top', 'Right', 'Bottom', 'Left'] as const).map(side => {
      const color = parseColor((style as any)[`border${side}Color`]);
      color.a *= opacity;
      const drawn = (style as any)[`border${side}Style`] !== 'none' && color.a > 0;
      return { side, color, line: drawn ? parseFloat((style as any)[`border${side}Width`]) || 0 : 0 };
    });
    rects.forEach(rect => {
      if (radius > 0 && sides.every(side => side.line > 0 && side.line === sides[0].line)) {
        shapes.push({ kind: 'outline', ...rect, radius, color: sides[0].color, line: sides[0].line });
        return;
      }
      sides.forEach(({ side, color, line }) => {
        if (!line) return;
        const strip = side === 'Top' ? { ...rect, height: line }
          : side === 'Bottom' ? { ...rect, y: rect.y + rect.height - line, height: line }
          : side === 'Left' ? { ...rect, width: line }
          : { ...rect, x: rect.x + rect.width - line, width: line };
        shapes.push({ kind: 'fill', ...strip, color, radius: 0 });
      });
      // A ring, such as the one around the final answer, is a shadow that only spreads
      const rings = style.boxShadow.matchAll(/(rgba?\([^)]*\)) 0px 0px 0px (\d+(?:\.\d+)?)px(?! inset)/g);
      for (const ring of Array.from(rings)) {
        const color = parseColor(ring[1]);
        const line = parseFloat(ring[2]);
        if (line > 0 && color.a > 0 && color.r + color.g + color.b < 3) {
          shapes.push({
            kind: 'outline', radius, color, line,
            x: rect.x - line, y: rect.y - line, width: rect.width + 2 * line, height: rect.height + 2 * line,
          });
        }
      }
    });

    if (element.tagName === 'IMG') {
      const image = element as HTMLImageElement;
      if (rects[0] && image.naturalWidth > 0) shapes.push({ kind: 'image', ...rects[0], source: image });
      return;
    }
    if (element.tagName === 'A') {
      const href = (element as HTMLAnchorElement).href;
      if (/^(https?|mailto):/.test(href)) rects.forEach(rect => shapes.push({ kind: 'link', ...rect, href }));
    }
    if (element.tagName === 'LI') readMarker(element, style, opacity);
    element.childNodes.forEach(child => {
      if (child.nodeType === 3) readText(child as Text, style, opacity, heading);
      else if (child.nodeType === 1) visit(child as HTMLElement, opacity, heading);
    });
  };
  visit(root, 1, false);
  return shapes;
}

/**
 * Where each page starts, given the stretches that must not be cut (lines of text, pictures) in any order.
 * A heading that would end a page moves to the next one.
 */
export function pageStarts(
  pieces: { y: number; height: number; heading?: boolean }[],
  firstPage: number,
  otherPages: number
): number[] {
  const sorted = [...pieces].sort((a, b) => a.y - b.y || a.height - b.height);
  if (sorted.length === 0) return [0];
  const hasTextBetween = (top: number, bottom: number) =>
    sorted.some(piece => !piece.heading && piece.y >= top && piece.y + piece.height <= bottom);
  const starts = [0];
  const end = Math.max(...sorted.map(piece => piece.y + piece.height));
  let start = 0;
  let room = firstPage;
  while (start + room < end) {
    let cut = start + room;
    // Up, until the cut goes through nothing
    for (let i = sorted.length - 1; i >= 0; i--) {
      const piece = sorted[i];
      if (piece.y < cut && piece.y + piece.height > cut) cut = piece.y;
      else if (piece.y < cut && piece.heading && !hasTextBetween(piece.y, cut)) cut = piece.y;
    }
    // A single piece taller than a page is cut after all
    if (cut <= start + 1) cut = start + room;
    // Straight to the next piece, so that no page starts with a gap
    start = cut;
    const next = sorted.find(piece => piece.y + piece.height > cut);
    if (next && next.y > cut) start = Math.max(cut, next.y - 12);
    starts.push(start);
    room = otherPages;
  }
  return starts;
}

function pngOf(canvas: HTMLCanvasElement): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => (blob ? blob.arrayBuffer().then(resolve, reject) : reject(new Error('No picture'))), 'image/png');
  });
}

async function pictureOf(source: HTMLImageElement, width: number): Promise<ArrayBuffer> {
  // Fetched again, because a picture from another site can be shown but not read
  const blob = await (await fetch(source.src)).blob();
  const address = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = address;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(Math.min(image.naturalWidth || width * 2, width * 2.5)));
    canvas.height = Math.max(1, Math.round((canvas.width * image.naturalHeight) / (image.naturalWidth || 1)));
    canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await pngOf(canvas);
  } finally {
    URL.revokeObjectURL(address);
  }
}

/** Text no embedded font has, drawn at four times its size by the browser */
function drawText(shape: Extract<Shape, { kind: 'drawnText' }>, page: Document): Promise<ArrayBuffer> {
  const canvas = page.createElement('canvas');
  canvas.width = Math.ceil((shape.width + 4) * 4);
  canvas.height = Math.ceil((shape.height + 4) * 4);
  const pen = canvas.getContext('2d')!;
  pen.scale(4, 4);
  pen.font = shape.css;
  const { r, g, b, a } = shape.color;
  pen.fillStyle = `rgba(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)}, ${a})`;
  pen.fillText(shape.text, 2, shape.baseline - shape.y + 2);
  return pngOf(canvas);
}

function roundedPath({ width, height }: Box, wanted: number): string {
  const r = Math.min(wanted, width / 2, height / 2);
  return `M ${r} 0 H ${width - r} A ${r} ${r} 0 0 1 ${width} ${r} V ${height - r} A ${r} ${r} 0 0 1 ${width - r} ${height} `
    + `H ${r} A ${r} ${r} 0 0 1 0 ${height - r} V ${r} A ${r} ${r} 0 0 1 ${r} 0 Z`;
}

function addLink(lib: PdfLib, pdf: PDFDocument, page: PDFPage, x: number, y: number, width: number, height: number, href: string) {
  const link = pdf.context.obj({
    Type: 'Annot',
    Subtype: 'Link',
    Rect: [x, y, x + width, y + height],
    Border: [0, 0, 0],
    A: { Type: 'Action', S: 'URI', URI: lib.PDFString.of(encodeURI(decodeURISafe(href))) },
  });
  page.node.addAnnot(pdf.context.register(link));
}

function decodeURISafe(address: string): string {
  try {
    return decodeURI(address);
  } catch {
    return address;
  }
}

export async function makeTranscript(messages: HTMLElement, info: TranscriptInfo): Promise<Uint8Array> {
  if (!fontsLoading) {
    fontsLoading = loadFonts();
    fontsLoading.catch(() => { fontsLoading = null; });
  }
  // The copy is taken at once: it shows the conversation as it is when the button is pressed
  const snapshot = messages.cloneNode(true) as HTMLElement;
  const [lib, fontkit, fonts] = await Promise.all([
    import('pdf-lib'),
    import('@pdf-lib/fontkit').then(module => module.default),
    fontsLoading,
  ]);
  const { frame, root } = await layOut(snapshot);
  try {
    // The heading of the first page, laid out like the rest
    const head = root.ownerDocument.createElement('div');
    head.style.cssText = 'padding:0 24px 14px;border-bottom:1px solid #d4d4d8';
    const title = root.ownerDocument.createElement('div');
    title.style.cssText = 'font-size:22px;font-weight:700;line-height:1.3;color:#000';
    title.textContent = info.title;
    const source = root.ownerDocument.createElement('div');
    source.style.cssText = 'font-size:12px;line-height:1.5;color:#4b5563;margin-top:4px';
    const address = root.ownerDocument.createElement('a');
    address.href = info.url;
    address.textContent = info.url.replace(/^https?:\/\//, '');
    const saved = info.savedAt.toLocaleString('en-US', { dateStyle: 'long', timeStyle: 'short' });
    source.append(address, ` · saved ${saved}`);
    head.append(title, source);
    root.prepend(head);

    const shapes = readShapes(root, fonts);
    const pdf = await lib.PDFDocument.create();
    pdf.registerFontkit(fontkit as any);
    pdf.setTitle(info.title, { showInWindowTitleBar: true });
    pdf.setCreator('ionoff');
    pdf.setProducer('ionoff');
    pdf.setCreationDate(info.savedAt);
    pdf.setLanguage('en');

    const used = new Set<FontKey>(['regular']);
    shapes.forEach(shape => { if (shape.kind === 'text') used.add(shape.font); });
    const embedded = {} as Record<FontKey, PDFFont>;
    for (const key of Array.from(used)) {
      embedded[key] = await pdf.embedFont(fonts[key].bytes, {
        subset: true,
        features: { liga: false, clig: false, calt: false, kern: false } as any,
      });
    }

    const pieces: (Box & { heading?: boolean })[] = [];
    shapes.forEach(shape => {
      if (shape.kind === 'text' || shape.kind === 'drawnText' || shape.kind === 'image') pieces.push(shape);
      // Nor through the ground of an AI's name or the lines of a table's row, which are a little taller than the words
      // in them. They are no text of their own, so they don't keep a heading at the foot of a page.
      else if (shape.kind !== 'link' && shape.height > 6 && shape.height < 60) pieces.push({ ...shape, heading: true });
    });
    const starts = pageStarts(pieces, PAGE_PIXELS, PAGE_PIXELS);
    const color = (value: Rgba): Color => lib.rgb(value.r, value.g, value.b);
    const drawn = new Map<string, Promise<PDFImage>>();

    for (let index = 0; index < starts.length; index++) {
      const top = starts[index];
      const nextTop = starts[index + 1] ?? Infinity;
      const bottom = Math.min(top + PAGE_PIXELS, nextTop);
      const page = pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
      const toX = (x: number) => MARGIN_X + x * SCALE;
      const toY = (y: number) => PAGE_HEIGHT - MARGIN_TOP - (y - top) * SCALE;

      page.pushOperators(
        lib.pushGraphicsState(),
        lib.rectangle(0, toY(bottom) - 1, PAGE_WIDTH, (bottom - top) * SCALE + 2),
        lib.clip(),
        lib.endPath(),
      );
      for (const shape of shapes) {
        const isPiece = shape.kind === 'text' || shape.kind === 'drawnText';
        // A line belongs to the page its middle is on, everything else to each page it touches
        const middle = shape.y + shape.height / 2;
        if (isPiece ? middle < top || middle >= bottom : shape.y + shape.height <= top || shape.y >= bottom) continue;
        const x = toX(shape.x);
        const y = toY(shape.y + shape.height);
        const width = shape.width * SCALE;
        const height = shape.height * SCALE;
        if (shape.kind === 'fill') {
          if (shape.radius > 0) {
            page.drawSvgPath(roundedPath(shape, shape.radius), {
              x, y: toY(shape.y), scale: SCALE, color: color(shape.color), opacity: shape.color.a, borderWidth: 0,
            });
          } else {
            page.drawRectangle({ x, y, width, height, color: color(shape.color), opacity: shape.color.a });
          }
        } else if (shape.kind === 'outline') {
          const inner = {
            x: 0, y: 0, width: shape.width - shape.line, height: shape.height - shape.line,
          };
          page.drawSvgPath(roundedPath(inner, shape.radius), {
            x: toX(shape.x + shape.line / 2), y: toY(shape.y + shape.line / 2), scale: SCALE,
            borderColor: color(shape.color), borderOpacity: shape.color.a, borderWidth: shape.line,
          });
        } else if (shape.kind === 'text') {
          page.drawText(shape.text, {
            x, y: toY(shape.baseline), size: shape.size * SCALE, font: embedded[shape.font],
            color: color(shape.color), opacity: shape.color.a,
          });
        } else if (shape.kind === 'drawnText') {
          const key = `${shape.css}|${JSON.stringify(shape.color)}|${shape.text}`;
          if (!drawn.has(key)) drawn.set(key, drawText(shape, root.ownerDocument).then(bytes => pdf.embedPng(bytes)));
          const image = await drawn.get(key)!;
          // The words behind the picture, for copying, searching and readers
          page.pushOperators(lib.PDFOperator.of('BDC' as any, [
            lib.PDFName.of('Span'),
            pdf.context.obj({ ActualText: lib.PDFHexString.fromText(shape.text) }) as any,
          ]));
          page.drawImage(image, {
            x: toX(shape.x - 2), y: toY(shape.y - 2) - (image.height / 4) * SCALE,
            width: (image.width / 4) * SCALE, height: (image.height / 4) * SCALE,
          });
          page.pushOperators(lib.PDFOperator.of('EMC' as any));
        } else if (shape.kind === 'image') {
          try {
            const key = `image|${shape.source.src}|${shape.width}`;
            if (!drawn.has(key)) drawn.set(key, pictureOf(shape.source, shape.width).then(bytes => pdf.embedPng(bytes)));
            page.drawImage(await drawn.get(key)!, { x, y, width, height });
          } catch {
            // A site that lets its picture be shown but not copied: its address stands in the picture's place
            page.drawRectangle({ x, y, width, height, borderColor: lib.rgb(0.8, 0.8, 0.8), borderWidth: 0.5 });
            const words = `Picture: ${shape.source.alt || shape.source.src}`.replace(/[^\x20-\x7e]/g, '');
            page.drawText(words.slice(0, Math.max(10, Math.floor(width / 4))), {
              x: x + 4, y: toY(shape.y) - 11, size: 7, font: embedded.regular, color: lib.rgb(0.3, 0.3, 0.3),
            });
            addLink(lib, pdf, page, x, y, width, height, shape.source.src);
          }
        } else {
          addLink(lib, pdf, page, x, y, width, height, shape.href);
        }
      }
      page.pushOperators(lib.popGraphicsState());

      const footer = { y: 30, size: 7.5, font: embedded.regular, color: lib.rgb(0.42, 0.45, 0.5) };
      page.drawText(info.url, { x: MARGIN_X, ...footer });
      const count = `${index + 1} / ${starts.length}`;
      page.drawText(count, {
        x: PAGE_WIDTH - MARGIN_X - embedded.regular.widthOfTextAtSize(count, footer.size), ...footer,
      });
    }
    return await pdf.save();
  } finally {
    frame.remove();
  }
}

export function transcriptFileName(title: string, savedAt: Date): string {
  const words = title.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
  const short = words.length > 60 ? words.slice(0, 60).replace(/-[^-]*$/, '') : words;
  const two = (n: number) => String(n).padStart(2, '0');
  const day = `${savedAt.getFullYear()}-${two(savedAt.getMonth() + 1)}-${two(savedAt.getDate())}`;
  return `ionoff-${short ? `${short}-` : ''}${day}.pdf`;
}

/** Makes the PDF and hands it to the browser as a download. */
export async function downloadTranscript(messages: HTMLElement, info: TranscriptInfo): Promise<void> {
  const bytes = await makeTranscript(messages, info);
  const address = URL.createObjectURL(new Blob([bytes as any], { type: 'application/pdf' }));
  const link = document.createElement('a');
  link.href = address;
  link.download = transcriptFileName(info.title, info.savedAt);
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(address), 60000);
}
