// Conner Ward via Sonnet 5.6 2026
/** "25, 5m, 30s" -> seconds. Bare numbers are minutes. Returns null if any entry is invalid. */
export function parsePresets(text: string): number[] | null {
  const seconds: number[] = [];
  for (const entry of text.split(/[,\s]+/).filter(Boolean)) {
    const match = /^(\d+)([ms]?)$/i.exec(entry);
    const value = match ? Number(match[1]) * (match[2].toLowerCase() === 's' ? 1 : 60) : 0;
    if (value <= 0) return null;
    if (!seconds.includes(value)) seconds.push(value);
  }
  return seconds.length ? seconds : null;
}

export const presetText = (sec: number) => (sec % 60 ? `${sec}s` : `${sec / 60}`);
export const presetLabel = (sec: number) => (sec % 60 ? `${sec} sec` : `${sec / 60} min`);

export function formatClock(totalSec: number): string {
  const sec = Math.max(0, Math.floor(totalSec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const ss = String(sec % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}
