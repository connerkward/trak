import type { FocusAction, FocusFinished, FocusSettingsInput, FocusView } from '../../shared/types';

// Conner Ward via Sonnet 5.6 2026
// Focus and break countdowns layered over the task timers. A focus countdown
// belongs to one task; finishing or pausing it stops that task, so the calendar
// event covers exactly the time worked.

export interface FocusStore {
  get<T = unknown>(key: string, defaultValue?: T): T;
  set(key: string, value: unknown): void;
}

export interface FocusTasks {
  getCurrentUserId(): string | null;
  getActiveTimers(): Record<string, string>;
  startStopTimer(name: string): Promise<unknown>;
  stopAt(name: string, endTime: Date): Promise<void>;
}

const IDLE = { phase: 'idle' as const, taskName: null, durationSec: 0, endsAt: null, pausedRemainingSec: null };

const DEFAULTS: FocusView = {
  ...IDLE,
  selectedSec: 0,
  focusPresets: [25 * 60, 50 * 60, 90 * 60],
  breakPresets: [5 * 60, 15 * 60],
  sound: true
};

/** "25, 5m, 30s" -> seconds. Bare numbers are minutes. Returns null if any entry is invalid. */
export function parsePresets(text: string): number[] | null {
  const entries = text.split(/[,\s]+/).filter(Boolean);
  const seconds: number[] = [];
  for (const entry of entries) {
    const match = /^(\d+)([ms]?)$/i.exec(entry);
    const value = match ? Number(match[1]) * (match[2].toLowerCase() === 's' ? 1 : 60) : 0;
    if (value <= 0) return null;
    if (!seconds.includes(value)) seconds.push(value);
  }
  return seconds.length ? seconds : null;
}

export function formatClock(totalSec: number): string {
  const sec = Math.max(0, Math.floor(totalSec));
  const h = Math.floor(sec / 3600);
  const mm = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
  const ss = String(sec % 60).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export class FocusService {
  constructor(private store: FocusStore, private tasks: FocusTasks) {}

  get(): FocusView {
    return { ...DEFAULTS, ...this.store.get<Partial<FocusView>>('focus', {}) };
  }

  private update(patch: Partial<FocusView>): void {
    this.store.set('focus', { ...this.get(), ...patch });
  }

  private begin(phase: 'focus' | 'break', taskName: string | null, durationSec: number, now: number): void {
    this.update({ phase, taskName, durationSec, endsAt: now + durationSec * 1000, pausedRemainingSec: null });
  }

  /** A task was started from the app: run the selected countdown on it. */
  taskStarted(name: string, now = Date.now()): void {
    const { selectedSec } = this.get();
    if (selectedSec > 0) this.begin('focus', name, selectedSec, now);
    else this.update(IDLE);
  }

  async act(action: FocusAction, seconds = 0, now = Date.now()): Promise<void> {
    const state = this.get();
    const running = state.endsAt !== null;
    const taskActive = !!state.taskName && state.taskName in this.tasks.getActiveTimers();

    if (action === 'select') {
      this.update({ selectedSec: seconds });
    } else if (action === 'break') {
      this.begin('break', null, seconds, now);
    } else if (action === 'pause' && running) {
      // State first: a tick during the calendar write must see a paused countdown.
      this.update({ endsAt: null, pausedRemainingSec: Math.max(1, Math.ceil((state.endsAt! - now) / 1000)) });
      if (state.phase === 'focus' && taskActive) await this.tasks.startStopTimer(state.taskName!);
    } else if (action === 'resume' && state.pausedRemainingSec !== null) {
      if (state.phase === 'focus' && !taskActive) await this.tasks.startStopTimer(state.taskName!);
      this.update({ endsAt: now + state.pausedRemainingSec * 1000, pausedRemainingSec: null });
    } else if (action === 'stop') {
      this.update(IDLE);
      if (state.phase === 'focus' && taskActive) await this.tasks.startStopTimer(state.taskName!);
    }
  }

  /** Call once a second. Returns what finished, if anything did. */
  async tick(now = Date.now()): Promise<FocusFinished | null> {
    // Without a user the task list is empty, which would look like "task stopped".
    if (!this.tasks.getCurrentUserId()) return null;

    const state = this.get();
    if (state.endsAt === null) return null;
    const { phase, taskName, endsAt } = state;

    if (phase === 'focus' && !(taskName! in this.tasks.getActiveTimers())) {
      this.update(IDLE);
      return null;
    }
    if (now < endsAt) return null;

    if (phase === 'break') {
      this.update(IDLE);
      return { phase: 'break', taskName: null };
    }
    this.update({ ...IDLE, phase: 'done', taskName });
    // endsAt, not now: the Mac may have slept or the app may have been closed.
    await this.tasks.stopAt(taskName!, new Date(endsAt));
    return { phase: 'focus', taskName };
  }

  saveSettings(input: FocusSettingsInput): boolean {
    const focusPresets = parsePresets(input.focus);
    const breakPresets = parsePresets(input.breaks);
    if (!focusPresets || !breakPresets) return false;
    const { selectedSec } = this.get();
    this.update({
      focusPresets,
      breakPresets,
      sound: input.sound,
      selectedSec: focusPresets.includes(selectedSec) ? selectedSec : 0
    });
    return true;
  }

  /** Menu bar text: countdown, else elapsed time of the newest task, else nothing. */
  title(now = Date.now()): string {
    const { endsAt, pausedRemainingSec } = this.get();
    if (endsAt !== null) return formatClock(Math.ceil((endsAt - now) / 1000));
    if (pausedRemainingSec !== null) return `‖ ${formatClock(pausedRemainingSec)}`;
    const starts = Object.values(this.tasks.getActiveTimers()).map(start => Date.parse(start));
    return starts.length ? formatClock((now - Math.max(...starts)) / 1000) : '';
  }
}
