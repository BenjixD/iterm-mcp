// @ts-nocheck
import { describe, expect, test } from '@jest/globals';
import { TIMEOUT_NOTE_PREFIX } from '../../src/CommandExecutor.js';
import { writeToTerminalReply } from '../../src/WriteResult.js';

const NOTE = `${TIMEOUT_NOTE_PREFIX}stopped waiting after 120s; the command may still be running. Read the terminal output to check.]`;

describe('writeToTerminalReply', () => {
  test('counts the lines the pane gained', () => {
    const reply = writeToTerminalReply('a\nb', 'a\nb\nc\nd\ne');
    expect(reply).toMatch(/^3 lines were output/);
    expect(reply).not.toMatch(/may still be running/);
  });

  test('says nothing new was seen when the screen redrew in place', () => {
    expect(writeToTerminalReply('a\nb', 'x\ny')).toMatch(/^No new lines were detected/);
  });

  test('cuts the timeout note off before counting, and says the command may still be running', () => {
    const reply = writeToTerminalReply('a\nb', `a\nb\nc\nd\n\n${NOTE}`);
    expect(reply).toMatch(/^2 lines were output/);
    expect(reply).toMatch(/The command may still be running/);
  });

  test('a timed-out command with no new output still gets the warning', () => {
    const reply = writeToTerminalReply('a\nb', `a\nb\n\n${NOTE}`);
    expect(reply).toMatch(/^No new lines were detected/);
    expect(reply).toMatch(/The command may still be running/);
  });

  test('text that merely contains the prefix mid-line is not taken for the note', () => {
    const reply = writeToTerminalReply('a', `a\nsaw ${TIMEOUT_NOTE_PREFIX}x] earlier\nb`);
    expect(reply).toMatch(/^2 lines were output/);
    expect(reply).not.toMatch(/may still be running/);
  });
});
