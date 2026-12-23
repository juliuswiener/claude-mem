/**
 * The Stop hook only wants the newest records, so it reads the END of the
 * transcript: the last 1 MiB first, then twice as much, until it has what it
 * came for or reaches the start of the file. Reading it whole cost 1.2-3.5 GB
 * on long sessions.
 */
import { describe, it, expect, spyOn, afterAll } from 'bun:test';
import * as fs from 'fs';
import { mkdtempSync, writeFileSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  extractLastAssistantModel,
  extractLastAssistantTurn,
  extractLastMessage,
} from '../../src/shared/transcript-parser.js';

const WINDOW = 1024 * 1024;

const dir = mkdtempSync(join(tmpdir(), 'tail-read-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function transcript(name: string, lines: string[]): string {
  const path = join(dir, name);
  writeFileSync(path, lines.join('\n') + '\n');
  return path;
}

const user = (content: unknown) =>
  JSON.stringify({ type: 'user', message: { role: 'user', content } });
const assistant = (text: string, model?: string) =>
  JSON.stringify({ type: 'assistant', message: { role: 'assistant', model, content: [{ type: 'text', text }] } });
const toolUse = (model: string) =>
  JSON.stringify({ type: 'assistant', message: { role: 'assistant', model, content: [{ type: 'tool_use' }] } });
/** At least `bytes` of tool results: lines none of the extractors wants. */
const filler = (bytes: number) =>
  Array<string>(Math.ceil(bytes / 65536)).fill(user([{ type: 'tool_result', content: 'x'.repeat(65536) }]));

/** Run `fn` and count the bytes it read from the transcript. */
function countingReads<T>(path: string, fn: () => T): { result: T; bytes: number } {
  const realReadSync = fs.readSync as (...args: unknown[]) => number;
  let calls = 0;
  const readFile = spyOn(fs, 'readFileSync');
  const read = spyOn(fs, 'readSync').mockImplementation(((...args: unknown[]) => {
    // A window that stops growing reads the same bytes forever: fail, don't hang.
    expect(++calls).toBeLessThan(50);
    return realReadSync(...args);
  }) as typeof fs.readSync);
  try {
    const result = fn();
    let bytes = 0;
    readFile.mock.calls.forEach(([target], i) => {
      if (target === path) bytes += Buffer.byteLength(readFile.mock.results[i].value as string);
    });
    for (const call of read.mock.results) bytes += call.value as number;
    return { result, bytes };
  } finally {
    readFile.mockRestore();
    read.mockRestore();
  }
}

describe('transcript tail read', () => {
  it('reads only the last 1 MiB when the answer is at the end', () => {
    const text = 'near the end ü€😀';
    const path = transcript('near.jsonl', [...filler(3 * WINDOW), assistant(text, 'claude-near')]);

    expect(countingReads(path, () => extractLastAssistantTurn(path))).toEqual({
      result: { text, model: 'claude-near' },
      bytes: WINDOW,
    });
    expect(countingReads(path, () => extractLastAssistantModel(path))).toEqual({ result: 'claude-near', bytes: WINDOW });
    expect(countingReads(path, () => extractLastMessage(path, 'assistant'))).toEqual({ result: text, bytes: WINDOW });
  });

  it('doubles the window until it finds the record', () => {
    // 2.5 MiB from the end: out of reach of the 1 MiB and of the 2 MiB window.
    const text = 'far back ü€😀';
    const path = transcript('far.jsonl', [
      ...filler(2 * WINDOW),
      assistant(text, 'claude-far'),
      ...filler(2.5 * WINDOW),
    ]);
    const bytes = (1 + 2 + 4) * WINDOW;

    expect(countingReads(path, () => extractLastAssistantTurn(path))).toEqual({
      result: { text, model: 'claude-far' },
      bytes,
    });
    expect(countingReads(path, () => extractLastAssistantModel(path))).toEqual({ result: 'claude-far', bytes });
    expect(countingReads(path, () => extractLastMessage(path, 'assistant'))).toEqual({ result: text, bytes });
  });

  it('keeps growing until it has both the text and the model', () => {
    // A tool-only turn at the end yields the model at once, the text is further back.
    const textFar = transcript('text-far.jsonl', [
      assistant('older text', 'claude-old'),
      ...filler(2 * WINDOW),
      toolUse('claude-new'),
    ]);
    expect(countingReads(textFar, () => extractLastAssistantTurn(textFar)).result)
      .toEqual({ text: 'older text', model: 'claude-new' });

    // And the other way round: a text without a model, the model further back.
    const modelFar = transcript('model-far.jsonl', [
      toolUse('claude-old'),
      ...filler(2 * WINDOW),
      assistant('newer text'),
    ]);
    expect(countingReads(modelFar, () => extractLastAssistantTurn(modelFar)).result)
      .toEqual({ text: 'newer text', model: 'claude-old' });
  });

  it('gets the record whole when the window edge cuts a multi-byte character', () => {
    const text = 'ü€😀'.repeat(100); // 9 bytes per repeat, all of them multi-byte
    // Put exactly so much after the record that the edge falls 451 bytes before the end of its text.
    const after = user('y'.repeat(WINDOW - 451 - '"}]}}\n'.length - (user('') + '\n').length));
    const path = transcript('split.jsonl', [...filler(WINDOW), assistant(text, 'claude-split'), after]);
    const bytes = fs.readFileSync(path);
    expect(bytes[bytes.length - WINDOW] & 0xc0).toBe(0x80); // a continuation byte

    expect(countingReads(path, () => extractLastAssistantTurn(path)).result)
      .toEqual({ text, model: 'claude-split' });
  });

  it('reads a file smaller than the window whole, first line included', () => {
    const text = 'first line ü€😀';
    const path = transcript('small.jsonl', [assistant(text, 'claude-small'), user('thanks')]);

    expect(countingReads(path, () => extractLastAssistantTurn(path))).toEqual({
      result: { text, model: 'claude-small' },
      bytes: statSync(path).size,
    });

    const empty = transcript('empty.jsonl', []);
    expect(extractLastAssistantTurn(empty)).toEqual({ text: '' });
    expect(extractLastMessage(empty, 'assistant')).toBe('');
    expect(extractLastAssistantModel(empty)).toBeUndefined();
  });
});
