import React, { useEffect, useState } from 'react';
import { formatClock } from '../../main/services/focusService';
import type { FocusAction, FocusView } from '../../shared/types';

// Conner Ward via Sonnet 5.6 2026
export const presetLabel = (sec: number) => (sec % 60 ? `${sec}s` : `${sec / 60}`);

const FocusStrip: React.FC = () => {
  const [focus, setFocus] = useState<FocusView | null>(null);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const load = () => window.api.getFocus().then(setFocus).catch(console.error);
    load();
    window.api.onDataChanged(load);
    const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, []);

  if (!focus) return null;

  const act = (action: FocusAction, seconds?: number) =>
    window.api.focusAction(action, seconds).catch(console.error);

  if (focus.endsAt !== null || focus.pausedRemainingSec !== null) {
    const paused = focus.endsAt === null;
    const left = paused ? focus.pausedRemainingSec! : Math.ceil((focus.endsAt! - Math.max(now, Date.now())) / 1000);
    return (
      <div className="focus-strip">
        <span className={`focus-clock ${paused ? 'paused' : ''}`}>{formatClock(left)}</span>
        <span className="focus-label">{focus.phase === 'break' ? 'Break' : focus.taskName}</span>
        <button className="task-button" onClick={() => act(paused ? 'resume' : 'pause')}>
          {paused ? 'Resume' : 'Pause'}
        </button>
        <button className="task-button stop" onClick={() => act('stop')}>End</button>
      </div>
    );
  }

  if (focus.phase === 'done') {
    return (
      <div className="focus-strip">
        <span className="focus-label">Break</span>
        {focus.breakPresets.map(sec => (
          <button key={sec} className="focus-chip" onClick={() => act('break', sec)}>{presetLabel(sec)}</button>
        ))}
        <button className="focus-chip" onClick={() => act('stop')}>Skip</button>
      </div>
    );
  }

  return (
    <div className="focus-strip">
      <span className="focus-label">Focus</span>
      {[0, ...focus.focusPresets].map(sec => (
        <button
          key={sec}
          className={`focus-chip ${focus.selectedSec === sec ? 'selected' : ''}`}
          onClick={() => act('select', sec)}
        >
          {sec ? presetLabel(sec) : 'Off'}
        </button>
      ))}
    </div>
  );
};

export default FocusStrip;
