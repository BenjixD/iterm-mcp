import { describe, expect, test, beforeEach, afterEach } from '@jest/globals';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import MailBox, { mailText, pointerLabel } from '../../../src/tasks/MailBox.js';

let home: string;
let clock: number;
let mail: MailBox;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mailbox-'));
  mkdirSync(join(home, 'projects', 'team'), { recursive: true });
  clock = 1000;
  mail = new MailBox(home, () => clock);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('MailBox', () => {
  test('a change is unread until the member reads it', () => {
    mail.notify('team', 'api', 'T-1', 'S1');
    expect(mail.unread('team', 'api')).toEqual([expect.objectContaining({ taskId: 'T-1', sessionId: 'S1', pushes: 0, changedAt: 1000 })]);
    mail.markRead('team', 'api', ['T-1']);
    expect(mail.unread('team', 'api')).toEqual([]);
  });

  test('reading is per member and per task', () => {
    mail.notify('team', 'api', 'T-1');
    mail.notify('team', 'api', 'T-2');
    mail.notify('team', 'web', 'T-1');
    mail.markRead('team', 'api', ['T-1']);
    expect(mail.unread('team', 'api').map(i => i.taskId)).toEqual(['T-2']);
    expect(mail.unread('team', 'web').map(i => i.taskId)).toEqual(['T-1']);
  });

  test('a change after the read is unread again and starts a new episode', () => {
    mail.notify('team', 'api', 'T-1');
    mail.pushed('team', 'api', ['T-1']);
    mail.raised('team', 'api', ['T-1']);
    mail.markRead('team', 'api', ['T-1']);
    clock = 2000;
    mail.notify('team', 'api', 'T-1');
    expect(mail.unread('team', 'api')).toEqual([expect.objectContaining({ pushes: 0, changedAt: 2000 })]);
    expect(mail.unread('team', 'api')[0].raised).toBeUndefined();
  });

  test('a second change before any read is one unread item', () => {
    mail.notify('team', 'api', 'T-1');
    mail.pushed('team', 'api', ['T-1']);
    mail.notify('team', 'api', 'T-1');
    expect(mail.unread('team', 'api')).toHaveLength(1);
    expect(mail.unread('team', 'api')[0].pushes).toBe(0);
  });

  test('lists the oldest change first', () => {
    mail.notify('team', 'api', 'T-3');
    mail.notify('team', 'api', 'T-1');
    mail.notify('team', 'api', 'T-3');
    expect(mail.unread('team', 'api').map(i => i.taskId)).toEqual(['T-1', 'T-3']);
  });

  test('pushes and the raised flag are counted per task', () => {
    mail.notify('team', 'api', 'T-1');
    mail.notify('team', 'api', 'T-2');
    clock = 5000;
    mail.pushed('team', 'api', ['T-1']);
    mail.pushed('team', 'api', ['T-1', 'T-2']);
    mail.raised('team', 'api', ['T-1']);
    const [t1, t2] = mail.unread('team', 'api');
    expect(t1).toMatchObject({ taskId: 'T-1', pushes: 2, lastPushAt: 5000, raised: true });
    expect(t2).toMatchObject({ taskId: 'T-2', pushes: 1 });
    expect(t2.raised).toBeUndefined();
  });

  test('two objects on one home see each other\'s changes at once', () => {
    const other = new MailBox(home, () => clock);
    mail.notify('team', 'api', 'T-1', 'S1');
    expect(other.unread('team', 'api')).toHaveLength(1);
    other.markRead('team', 'api', ['T-1']);
    expect(mail.unread('team', 'api')).toEqual([]);
    other.notify('team', 'api', 'T-2', 'S1');
    mail.pushed('team', 'api', ['T-2']);
    expect(other.unread('team', 'api')[0].pushes).toBe(1);
  });

  test('unread for one pane leaves out the items of another pane', () => {
    mail.notify('team', 'api', 'T-1', 'OLD');
    mail.notify('team', 'api', 'T-2', 'NEW');
    mail.notify('team', 'api', 'T-3');
    expect(mail.unread('team', 'api', 'NEW').map(i => i.taskId)).toEqual(['T-2', 'T-3']);
    expect(mail.unread('team', 'api').map(i => i.taskId)).toEqual(['T-1', 'T-2', 'T-3']);
  });

  test('is kept in mail.json and read back by a new instance', () => {
    mail.notify('team', 'api', 'T-1', 'S1');
    mail.pushed('team', 'api', ['T-1']);
    expect(JSON.parse(readFileSync(join(home, 'projects', 'team', 'mail.json'), 'utf8')).items.api['T-1'].pushes).toBe(1);
    expect(new MailBox(home).unread('team', 'api')).toEqual([expect.objectContaining({ taskId: 'T-1', pushes: 1 })]);
  });

  test('a deleted project is not brought back by a late write', () => {
    rmSync(join(home, 'projects', 'team'), { recursive: true });
    mail.notify('team', 'api', 'T-1');
    expect(() => readFileSync(join(home, 'projects', 'team', 'mail.json'))).toThrow();
  });

  test('an unreadable file starts empty', () => {
    writeFileSync(join(home, 'projects', 'team', 'mail.json'), '{nope');
    expect(new MailBox(home).unread('team', 'api')).toEqual([]);
  });

  test('reading what was never recorded does nothing', () => {
    mail.markRead('team', 'ghost', ['T-1']);
    mail.pushed('team', 'ghost', ['T-1']);
    expect(mail.unread('team', 'ghost')).toEqual([]);
  });
});

describe('pointer text', () => {
  test('is ids only, and says how many', () => {
    expect(mailText(['T-7'])).toBe('[iterm-mcp] 1 task needs you (T-7): task_list');
    expect(mailText(['T-7', 'T-9'])).toBe('[iterm-mcp] 2 tasks need you (T-7, T-9): task_list');
  });

  test('shows at most 5 ids and counts the rest', () => {
    expect(mailText(['T-1', 'T-2', 'T-3', 'T-4', 'T-5', 'T-6', 'T-7'])).toBe('[iterm-mcp] 7 tasks need you (T-1, T-2, T-3, T-4, T-5 +2 more): task_list');
  });

  test('has a short label for opencode', () => {
    expect(pointerLabel(1)).toBe('iterm-mcp: 1 task needs you');
    expect(pointerLabel(3)).toBe('iterm-mcp: 3 tasks need you');
  });

  test('the stall reminder names the open tasks', () => {
    expect(mailText([], ['T-20'])).toBe('[iterm-mcp] T-20 is open and you stopped: task_update it');
    expect(mailText([], ['T-20', 'T-21'])).toBe('[iterm-mcp] T-20, T-21 are open and you stopped: task_update each');
  });
});
