// Conner Ward via Sonnet 5.6 2026
// Real TimerService and SimpleStore on a temp directory; only Google Calendar is faked.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import { app } from 'electron';
import { FocusService, parsePresets, formatClock } from './focusService';
import { TimerService } from './timerService';
import { SimpleStore } from './StorageService';

const T0 = Date.parse('2026-01-05T10:00:00Z');

describe('FocusService', () => {
  const createEvent = vi.fn();
  let timers: TimerService;
  let focus: FocusService;

  beforeEach(async () => {
    fs.rmSync(app.getPath('userData'), { recursive: true, force: true });
    createEvent.mockReset();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    timers = new TimerService({ createEvent } as any);
    timers.setCurrentUser('u');
    timers.addTimer('Chores', 'cal');
    timers.addTimer('Reading', 'cal');
    focus = new FocusService(new SimpleStore({ name: 'focus-test' }), timers);
    await focus.act('select', 25 * 60);
  });

  const start = async (name: string) => {
    await timers.startStopTimer(name);
    focus.taskStarted(name);
  };

  it('parses presets as minutes unless suffixed', () => {
    expect(parsePresets('25, 5m, 30s')).toEqual([1500, 300, 30]);
    expect(parsePresets('25, soon')).toBeNull();
    expect(parsePresets('0')).toBeNull();
    expect(formatClock(3723)).toBe('1:02:03');
  });

  it('counts down in the title, then shows elapsed time when off', async () => {
    await start('Chores');
    expect(focus.title(T0 + 60_000)).toBe('24:00');
    await focus.act('select', 0);
    focus.taskStarted('Chores');
    expect(focus.title(T0 + 90_000)).toBe('01:30');
  });

  it('stops the task at the end time even when noticed much later', async () => {
    await start('Chores');
    vi.setSystemTime(T0 + 3 * 3600_000);
    expect(await focus.tick()).toEqual({ phase: 'focus', taskName: 'Chores' });
    expect(timers.getActiveTimers()).toEqual({});
    expect(createEvent.mock.calls[0][1].end).toEqual(new Date(T0 + 25 * 60_000));
    expect(focus.get().phase).toBe('done');
    expect(await focus.tick()).toBeNull();
  });

  it('pause stops tracking and resume keeps the remaining time', async () => {
    await start('Chores');
    vi.setSystemTime(T0 + 10 * 60_000);
    await focus.act('pause');
    expect(timers.getActiveTimers()).toEqual({});
    expect(focus.title()).toBe('‖ 15:00');
    vi.setSystemTime(T0 + 60 * 60_000);
    expect(await focus.tick()).toBeNull();
    await focus.act('resume');
    expect(Object.keys(timers.getActiveTimers())).toEqual(['Chores']);
    expect(focus.get().endsAt).toBe(T0 + 75 * 60_000);
  });

  it('cancels when the task is stopped by another route', async () => {
    await start('Chores');
    await timers.startStopTimer('Chores');
    expect(await focus.tick()).toBeNull();
    expect(focus.get().phase).toBe('idle');
  });

  it('moves to the newest started task', async () => {
    await start('Chores');
    await start('Reading');
    expect(focus.get().taskName).toBe('Reading');
  });

  it('runs a break with no calendar event', async () => {
    await focus.act('break', 300);
    vi.setSystemTime(T0 + 300_000);
    expect(await focus.tick()).toEqual({ phase: 'break', taskName: null });
    expect(createEvent).not.toHaveBeenCalled();
  });

  it('leaves the countdown alone while signed out', async () => {
    await start('Chores');
    timers.setCurrentUser(null);
    expect(await focus.tick()).toBeNull();
    expect(focus.get().phase).toBe('focus');
  });
});
