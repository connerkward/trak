import type { FocusAction, FocusFinished, FocusSettingsInput, FocusView } from '../../shared/types';
import { parsePresets } from '../../shared/focusFormat';

// Conner Ward via Sonnet 5.6 2026
// The task you are on, its optional time limit, and breaks. A limit belongs to one
// running task; when it runs out or is paused that task stops, so the calendar
// event covers exactly the time worked.

export interface FocusStore {
  get<T = unknown>(key: string, defaultValue?: T): T;
  set(key: string, value: unknown): void;
}

export interface FocusTasks {
  getCurrentUserId(): string | null;
  getActiveTimers(): Record<string, string>;
  getAllTimers(): { name: string; calendarId: string }[];
  startStopTimer(name: string): Promise<unknown>;
  /** Stops and logs a running task; resolves to whether the calendar took it. */
  stopAt(name: string, endTime: Date): Promise<boolean>;
}

const IDLE = { phase: 'idle' as const, taskName: null, durationSec: 0, endsAt: null, pausedRemainingSec: null, logged: null };

const DEFAULTS: FocusView = {
  ...IDLE,
  focusPresets: [25 * 60, 50 * 60, 90 * 60],
  breakPresets: [5 * 60, 15 * 60],
  sound: true
};

export class FocusService {
  constructor(private store: FocusStore, private tasks: FocusTasks, private onChange: () => void = () => {}) {}

  get(): FocusView {
    return { ...DEFAULTS, ...this.store.get<Partial<FocusView>>('focus', {}) };
  }

  private update(patch: Partial<FocusView>): void {
    this.store.set('focus', { ...this.get(), ...patch });
    this.onChange();
  }

  /** The task shown at the top: the limited one, else the most recently started. */
  current(): { name: string; start: number } | null {
    const active = this.tasks.getActiveTimers();
    const { taskName } = this.get();
    if (taskName && taskName in active) return { name: taskName, start: Date.parse(active[taskName]) };
    const newest = Object.entries(active).sort((a, b) => Date.parse(b[1]) - Date.parse(a[1]))[0];
    return newest ? { name: newest[0], start: Date.parse(newest[1]) } : null;
  }

  /** Start a task. Whatever was running is stopped and logged: one task at a time. */
  async start(name: string, now = Date.now()): Promise<void> {
    const running = Object.keys(this.tasks.getActiveTimers());
    if (running.includes(name)) return;
    // Not awaited: the calendar write must not delay the start. stopAt reports its own errors.
    running.forEach(other => { void this.tasks.stopAt(other, new Date(now)); });
    await this.tasks.startStopTimer(name);
    this.update(IDLE);
  }

  /** Stop a task, log it, and leave a summary on screen. */
  private async finish(name: string, endTime: number, start: number): Promise<void> {
    const { endsAt, durationSec } = this.get();
    const worked = endsAt !== null ? durationSec - (endsAt - endTime) / 1000 : (endTime - start) / 1000;
    const logged = {
      taskName: name,
      calendarId: this.tasks.getAllTimers().find(t => t.name === name)?.calendarId ?? '',
      minutes: Math.max(1, Math.round(worked / 60)),
      limitSec: endsAt !== null ? durationSec : 0,
      status: 'saving' as const,
      at: endTime
    };
    const saving = this.tasks.stopAt(name, new Date(endTime));
    this.update({ ...IDLE, phase: 'done', logged });
    const saved = await saving;
    // The user may have moved on while the calendar was answering.
    if (this.get().logged?.at === endTime) this.update({ logged: { ...logged, status: saved ? 'saved' : 'failed' } });
  }

  async act(action: FocusAction, seconds = 0, now = Date.now()): Promise<void> {
    const state = this.get();
    const task = this.current();

    if (action === 'limit' && task && seconds > 0) {
      this.update({ ...IDLE, phase: 'focus', taskName: task.name, durationSec: seconds, endsAt: Math.max(task.start + seconds * 1000, now + 1000) });
    } else if (action === 'break') {
      this.update({ ...IDLE, phase: 'break', durationSec: seconds, endsAt: now + seconds * 1000 });
    } else if (action === 'pause' && state.endsAt !== null) {
      // State first: a tick during the calendar write must see a paused countdown.
      this.update({ endsAt: null, pausedRemainingSec: Math.max(1, Math.ceil((state.endsAt - now) / 1000)) });
      if (state.phase === 'focus' && task) await this.tasks.stopAt(state.taskName!, new Date(now));
    } else if (action === 'resume' && state.pausedRemainingSec !== null) {
      if (state.phase === 'focus') {
        const exists = this.tasks.getAllTimers().some(t => t.name === state.taskName);
        if (!exists) return this.update(IDLE);
        if (!(state.taskName! in this.tasks.getActiveTimers())) await this.tasks.startStopTimer(state.taskName!);
      }
      this.update({ endsAt: now + state.pausedRemainingSec * 1000, pausedRemainingSec: null });
    } else if (action === 'stop') {
      if (state.phase !== 'break' && task) await this.finish(task.name, now, task.start);
      else this.update(IDLE);
    } else if (action === 'again' && state.logged) {
      const { taskName, limitSec } = state.logged;
      await this.start(taskName, now);
      if (limitSec) await this.act('limit', limitSec, now);
    } else if (action === 'dismiss') {
      this.update(IDLE);
    }
  }

  /** Call once a second. Returns what finished, if anything did. */
  async tick(now = Date.now()): Promise<FocusFinished | null> {
    // Without a user the task list is empty, which would look like "task stopped".
    if (!this.tasks.getCurrentUserId()) return null;

    const { phase, taskName, endsAt } = this.get();
    if (endsAt === null) return null;
    const start = taskName ? this.tasks.getActiveTimers()[taskName] : undefined;

    if (phase === 'focus' && !start) {
      this.update(IDLE);
      return null;
    }
    if (now < endsAt) return null;

    if (phase === 'break') {
      this.update(IDLE);
      return { phase: 'break', taskName: null };
    }
    // endsAt, not now: the Mac may have slept or the app may have been closed.
    await this.finish(taskName!, endsAt, Date.parse(start!));
    return { phase: 'focus', taskName };
  }

  saveSettings(input: FocusSettingsInput): boolean {
    const focusPresets = parsePresets(input.focus);
    const breakPresets = parsePresets(input.breaks);
    if (!focusPresets || !breakPresets) return false;
    this.update({ focusPresets, breakPresets, sound: input.sound });
    return true;
  }

  /** Menu bar: minutes, plus how much of the limit is left (null = no limit, show the dog). */
  trayView(now = Date.now()): { text: string; left: number | null } {
    const { endsAt, pausedRemainingSec, durationSec } = this.get();
    if (pausedRemainingSec !== null) return { text: 'Paused', left: pausedRemainingSec / durationSec };
    if (endsAt !== null) {
      const sec = Math.max(0, Math.ceil((endsAt - now) / 1000));
      return { text: sec < 60 ? `${sec}s` : `${Math.ceil(sec / 60)}m`, left: Math.min(1, sec / durationSec) };
    }
    const task = this.current();
    return { text: task ? `${Math.max(0, Math.floor((now - task.start) / 60000))}m` : '', left: null };
  }
}
