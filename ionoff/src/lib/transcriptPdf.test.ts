import { dropControls, pageStarts, parseColor, splitByFont, transcriptFileName } from './transcriptPdf';

const lines = (count: number, height = 20) =>
  Array.from({ length: count }, (_, i) => ({ y: i * height, height }));

describe('pageStarts', () => {
  test('one page when everything fits', () => {
    expect(pageStarts(lines(5), 100, 100)).toEqual([0]);
  });

  test('cuts between lines, never through one', () => {
    const starts = pageStarts(lines(12), 110, 110);
    expect(starts).toEqual([0, 100, 200]);
  });

  test('a heading at the end of a page moves to the next', () => {
    const pieces = lines(8).map((line, i) => ({ ...line, heading: i === 4 }));
    expect(pageStarts(pieces, 100, 100)[1]).toBe(80);
  });

  test('a picture taller than a page is cut, and the pages go on', () => {
    expect(pageStarts([{ y: 0, height: 250 }], 100, 100)).toEqual([0, 100, 200]);
  });
});

test('splitByFont keeps plain text whole and sets emoji and right-to-left text apart', () => {
  const has = (font: string, c: number) => (font === 'symbols' ? c === 0x2234 : c < 0x250);
  expect(splitByFont('so ∴ yes 🎉 ok', 'regular', has)).toEqual([
    { text: 'so ', font: 'regular', start: 0 },
    { text: '∴', font: 'symbols', start: 3 },
    { text: ' yes ', font: 'regular', start: 4 },
    { text: '🎉 ', font: null, start: 9 },
    { text: 'ok', font: 'regular', start: 12 },
  ]);
  expect(splitByFont('שלום', 'regular', () => true)[0].font).toBeNull();
});

test('dropControls leaves the words and the names of the AIs, and no controls', () => {
  const root = document.createElement('div');
  root.innerHTML = `
    <button data-transcript="keep">google</button><button>markdown</button>
    <button data-transcript-text="collapsed"><svg></svg></button><div data-transcript-text=""><button>★</button></div>
    <p>The answer</p><textarea>draft</textarea>`;
  dropControls(root);
  expect(root.textContent!.replace(/\s+/g, ' ').trim()).toBe('google collapsed The answer');
});

test('dropControls prints a closed panel as its line only, and an opened one whole', () => {
  const root = document.createElement('div');
  root.innerHTML = `
    <div><details><summary>View Details</summary><div>Prioritize: Balance</div></details></div>
    <div><details open><summary>API Call</summary><div>model: x</div></details></div>`;
  dropControls(root);
  expect(root.textContent!.replace(/\s+/g, ' ').trim()).toBe('View Details API Callmodel: x');
  expect(root.querySelector<HTMLElement>('div > details[open]')!.parentElement!.style.width).toBe('100%');
});

test('file names say what and when', () => {
  const day = new Date(2026, 11, 27, 20, 30);
  expect(transcriptFileName('Café: OSS harnesses?', day)).toBe('ionoff-cafe-oss-harnesses-2026-12-27.pdf');
  expect(transcriptFileName('???', day)).toBe('ionoff-2026-12-27.pdf');
});

test('parseColor reads what browsers compute', () => {
  expect(parseColor('rgba(255, 0, 0, 0.5)')).toEqual({ r: 1, g: 0, b: 0, a: 0.5 });
  expect(parseColor('transparent').a).toBe(0);
});
