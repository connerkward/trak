// Conner Ward via Sonnet 5.6 2026
// Real TimerService and SimpleStore on a temp directory; only Google Calendar is faked.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import { app } from 'electron';
import { FocusService } from './focusService';
import { parsePresets, formatClock } from '../../shared/focusFormat';
import { TimerService } from './timerService';
import { SimpleStore } from './StorageService';

const T0 = Date.parse('2026-01-05T10:00:00Z');
const MIN = 60_000;

describe('FocusService', () => {
  const createEvent = vi.fn();
  let timers: TimerService;
  let focus: FocusService;
  const at = (min: number) => vi.setSystemTime(T0 + min * MIN);

  beforeEach(() => {
    fs.rmSync(app.getPath('userData'), { recursive: true, force: true });
    createEvent.mockReset();
    vi.useFakeTimers({ toFake: ['Date'] });
    at(0);
    timers = new TimerService({ createEvent } as any);
    timers.setCurrentUser('u');
    timers.addTimer('Chores', 'cal');
    timers.addTimer('Reading', 'cal');
    focus = new FocusService(new SimpleStore({ name: 'focus-test' }), timers);
  });

  it('parses lengths as minutes unless suffixed', () => {
    expect(parsePresets('25, 5m, 30s')).toEqual([1500, 300, 30]);
    expect(parsePresets('25, soon')).toBeNull();
    expect(parsePresets('0')).toBeNull();
    expect(formatClock(3723)).toBe('1:02:03');
  });

  it('shows minutes so far, then minutes left once limited, counted from the start', async () => {
    await focus.start('Chores');
    at(5);
    expect(focus.trayView()).toEqual({ text: '5m', left: null });
    await focus.act('limit', 25 * 60);
    expect(focus.trayView()).toEqual({ text: '20m', left: 0.8 });
    expect(focus.trayView(T0 + 24.5 * MIN).text).toBe('30s');
  });

  it('stops the task at the end time even when noticed much later', async () => {
    await focus.start('Chores');
    await focus.act('limit', 25 * 60);
    at(180);
    expect(await focus.tick()).toEqual({ phase: 'focus', taskName: 'Chores' });
    expect(timers.getActiveTimers()).toEqual({});
    expect(createEvent.mock.calls[0][1].end).toEqual(new Date(T0 + 25 * MIN));
    expect(focus.get().logged).toMatchObject({ minutes: 25, status: 'saved', calendarId: 'cal' });
    expect(await focus.tick()).toBeNull();
  });

  it('says so when the calendar refuses the event', async () => {
    createEvent.mockRejectedValue(new Error('offline'));
    await focus.start('Chores');
    at(3);
    await focus.act('stop');
    expect(focus.get().logged).toMatchObject({ minutes: 3, status: 'failed' });
  });

  it('pause stops tracking and resume keeps the remaining time', async () => {
    await focus.start('Chores');
    await focus.act('limit', 25 * 60);
    at(10);
    await focus.act('pause');
    expect(timers.getActiveTimers()).toEqual({});
    at(60);
    expect(await focus.tick()).toBeNull();
    await focus.act('resume');
    expect(Object.keys(timers.getActiveTimers())).toEqual(['Chores']);
    expect(focus.get().endsAt).toBe(T0 + 75 * MIN);
    at(75);
    await focus.tick();
    expect(focus.get().logged?.minutes).toBe(25);
  });

  it('starting another task logs the current one', async () => {
    await focus.start('Chores');
    await focus.act('limit', 25 * 60);
    at(4);
    await focus.start('Reading');
    expect(Object.keys(timers.getActiveTimers())).toEqual(['Reading']);
    expect(createEvent.mock.calls[0][1].summary).toBe('Chores');
    expect(focus.get().endsAt).toBeNull();
  });

  it('drops the limit when the task is stopped by another route', async () => {
    await focus.start('Chores');
    await focus.act('limit', 25 * 60);
    await timers.startStopTimer('Chores');
    expect(await focus.tick()).toBeNull();
    expect(focus.get().phase).toBe('idle');
  });

  it('keep going restarts the task with the same limit', async () => {
    await focus.start('Chores');
    await focus.act('limit', 25 * 60);
    at(25);
    await focus.tick();
    await focus.act('again');
    expect(focus.get()).toMatchObject({ phase: 'focus', taskName: 'Chores', endsAt: T0 + 50 * MIN });
  });

  it('runs a break with no calendar event', async () => {
    await focus.act('break', 300);
    at(5);
    expect(await focus.tick()).toEqual({ phase: 'break', taskName: null });
    expect(createEvent).not.toHaveBeenCalled();
  });

  it('leaves the limit alone while signed out', async () => {
    await focus.start('Chores');
    await focus.act('limit', 25 * 60);
    timers.setCurrentUser(null);
    expect(await focus.tick()).toBeNull();
    expect(focus.get().phase).toBe('focus');
  });
});
