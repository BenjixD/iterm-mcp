import { describe, expect, test } from '@jest/globals';
import { renderBrief } from '../../../src/agents/brief.js';

describe('renderBrief', () => {
  // Not every placeholder has a value here, on purpose.
  const values = { label: 'p2', sessionId: 'S-2', projectId: 'guess-game', projectName: 'Guess Game', workingDirectory: '/w' } as Parameters<typeof renderBrief>[1];

  test('fills known placeholders and ignores briefs without any', () => {
    expect(renderBrief('You are {{label}} in {{ projectName }} ({{projectId}}) at {{workingDirectory}}, pane {{sessionId}}.', values))
      .toBe('You are p2 in Guess Game (guess-game) at /w, pane S-2.');
    expect(renderBrief('no placeholders here', values)).toBeNull();
  });

  test('rejects unknown placeholders', () => {
    expect(() => renderBrief('Hi {{lable}} and {{name}}', values)).toThrow('Unknown placeholder(s) in brief: {{lable}}, {{name}}');
  });
});
