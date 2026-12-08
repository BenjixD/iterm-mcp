import { describe, expect, test } from '@jest/globals';
import { TaskFollower, type FollowerOptions } from '../../../src/a2a/TaskFollower.js';

describe('TaskFollower', () => {
  test('keeps following when reporting a failure itself throws, and done does not reject', async () => {
    let attempts = 0;
    let failures = 0;
    // A test double: the follower only asks whether the local task is finished.
    const mirror = { localTerminal: () => attempts >= 3 } as unknown as FollowerOptions['mirror'];
    const follower = new TaskFollower({
      mirror,
      remoteTaskId: 'r1',
      client: async () => { attempts++; throw new Error('remote unreachable'); },
      onFailure: () => { failures++; throw new Error('tasks file is being replaced'); },
      onSuccess: () => {},
      minDelayMs: 1,
      maxDelayMs: 2,
    });
    await expect(follower.done).resolves.toBeUndefined();
    expect(attempts).toBe(3);
    expect(failures).toBe(3);
  });
});
