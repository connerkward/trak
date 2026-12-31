import React, { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { formatClock, presetLabel } from '../../shared/focusFormat';
import type { Calendar, FocusAction, Timer } from '../../shared/types';
import './App.css';

// Conner Ward via Sonnet 5.6 2026
type Focus = Awaited<ReturnType<typeof window.api.getFocus>>;
type Connection = 'loading' | 'out' | 'waiting' | 'in';

const act = (action: FocusAction, seconds?: number) => { window.api.focusAction(action, seconds).catch(console.error); };

const useNow = () => {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, []);
  return Math.max(now, Date.now());
};

const Dog = () => <div className="dog" aria-hidden="true" />;

const CalendarSelect: React.FC<{ calendars: Calendar[]; value: string; onChange: (id: string) => void }> = ({ calendars, value, onChange }) => (
  <select aria-label="Calendar" value={value} onChange={e => onChange(e.target.value)}>
    {calendars.map(cal => <option key={cal.id} value={cal.id}>{cal.name}</option>)}
  </select>
);

/** What you are doing now: running task, paused task, break, or the summary of what just ended. */
const Now: React.FC<{ focus: Focus; calendarName: (id: string) => string; timers: Timer[] }> = ({ focus, calendarName, timers }) => {
  const now = useNow();
  const { phase, current, endsAt, pausedRemainingSec, durationSec, logged } = focus;
  const paused = pausedRemainingSec !== null;
  const limited = endsAt !== null || paused;

  if (phase === 'break' || current || paused) {
    const name = phase === 'break' ? 'Break' : (current?.name ?? focus.taskName!);
    const calendarId = timers.find(t => t.name === name)?.calendarId;
    const left = paused ? pausedRemainingSec! : endsAt !== null ? Math.max(0, Math.ceil((endsAt - now) / 1000)) : 0;
    const elapsed = current ? (now - current.start) / 1000 : 0;
    const limits = focus.focusPresets.filter(sec => sec > elapsed);
    return (
      <div className="now">
        <div className="now-name">{name} <small>{phase === 'break' ? 'not logged' : calendarId && calendarName(calendarId)}</small></div>
        <div className={`clock ${paused ? 'paused' : ''}`}>{formatClock(limited ? left : elapsed)}</div>
        <small>{paused ? 'Paused' : limited ? `left of ${presetLabel(durationSec)}` : 'so far'}</small>
        {limited && <div className="track"><i style={{ width: `${(1 - left / durationSec) * 100}%` }} /></div>}
        <div className="buttons">
          {phase === 'break'
            ? <button onClick={() => act('stop')}>End break</button>
            : paused
              ? <button onClick={() => act('dismiss')}>Finish</button>
              : <button className="stop" onClick={() => act('stop')}>Stop and log</button>}
          {limited && <button className={paused ? 'primary' : ''} onClick={() => act(paused ? 'resume' : 'pause')}>{paused ? 'Resume' : 'Pause'}</button>}
        </div>
        {!limited && limits.length > 0 && (
          <div className="buttons">
            <small>Stop after</small>
            {limits.map(sec => <button key={sec} onClick={() => act('limit', sec)}>{presetLabel(sec)}</button>)}
          </div>
        )}
      </div>
    );
  }

  if (phase === 'done' && logged) {
    const place = calendarName(logged.calendarId);
    return (
      <div className="now">
        <div className="now-name">{logged.taskName}: {logged.minutes} min</div>
        <small className={logged.status === 'failed' ? 'error' : ''}>
          {logged.status === 'saved' ? `Saved to ${place}` : logged.status === 'saving' ? `Saving to ${place}…` : `Could not save to ${place}`}
        </small>
        <div className="buttons">
          {focus.breakPresets.map(sec => <button key={sec} onClick={() => act('break', sec)}>{presetLabel(sec)} break</button>)}
          <button onClick={() => act('again')}>Keep going</button>
          <button onClick={() => act('dismiss')}>Done</button>
        </div>
      </div>
    );
  }
  return null;
};

const App: React.FC = () => {
  const [connection, setConnection] = useState<Connection>('loading');
  const [timers, setTimers] = useState<Timer[]>([]);
  const [calendars, setCalendars] = useState<Calendar[]>([]);
  const [focus, setFocus] = useState<Focus | null>(null);
  const [hidden, setHidden] = useState<string[]>([]);
  const [calendarId, setCalendarId] = useState(localStorage.getItem('lastUsedCalendar') || '');
  const [name, setName] = useState('');
  const [openAtLogin, setOpenAtLogin] = useState(false);
  const [manualUrl, setManualUrl] = useState('');
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    const [connected, nextTimers, nextFocus] = await Promise.all([
      window.api.isConnected(), window.api.getAllTimers(), window.api.getFocus()
    ]);
    setTimers(nextTimers);
    setFocus(nextFocus);
    setHidden(JSON.parse(localStorage.getItem('hiddenCalendars') || '[]'));
    // Signing in stays "waiting" until main says it finished, not when a token first appears.
    setConnection(prev => (prev === 'waiting' ? prev : connected ? 'in' : 'out'));
  }, []);

  const loadCalendars = useCallback(async () => {
    try {
      setCalendars(await window.api.getCalendars());
    } catch (err) {
      console.error('Failed to load calendars:', err);
    }
  }, []);

  useEffect(() => {
    refresh().catch(console.error);
    loadCalendars();
    window.api.onDataChanged(() => { refresh().catch(console.error); });
    window.api.onOAuthSuccess(() => {
      setManualUrl('');
      setError('');
      setConnection('in');
      loadCalendars();
      refresh().catch(console.error);
    });
    window.api.onOAuthFailed((_event, message) => {
      setManualUrl('');
      setError(message);
      setConnection('out');
    });
    window.api.onLogoutSuccess(() => {
      setCalendars([]);
      setConnection('out');
      refresh().catch(console.error);
    });
  }, [refresh, loadCalendars]);

  const connect = async () => {
    setError('');
    setConnection('waiting');
    const result = await window.api.startAuth();
    if (result.manualUrl) setManualUrl(result.manualUrl);
    if (!result.success) {
      setConnection('out');
      if (!result.cancelled) setError(result.error || 'Sign-in did not start. Try again.');
    }
  };

  const cancel = async () => {
    await window.api.cancelAuth();
    setManualUrl('');
    setConnection('out');
  };

  const visible = calendars.filter(cal => !hidden.includes(cal.id));
  const chosen = visible.find(cal => cal.id === calendarId) ?? visible.find(cal => cal.primary) ?? visible[0];
  const calendarName = (id: string) => calendars.find(cal => cal.id === id)?.name ?? '';
  const chooseCalendar = (id: string) => {
    localStorage.setItem('lastUsedCalendar', id);
    setCalendarId(id);
  };

  const start = (task: string) => window.api.startStopTimer(task).catch((err: unknown) => {
    console.error('Failed to start:', err);
    setError('Could not start that task.');
  });

  const addAndStart = async (e: React.FormEvent) => {
    e.preventDefault();
    const task = name.trim();
    if (!task || !chosen) return;
    setError('');
    if (!timers.some(t => t.name === task)) await window.api.addTimer(task, chosen.id);
    if (focus?.current?.name !== task) await start(task);
    setName('');
  };

  let body: React.ReactNode = null;
  if (connection === 'out') {
    body = (
      <div className="welcome">
        <Dog />
        <h1>Track time into your calendar</h1>
        <p>Start a task. When you stop, it becomes a calendar event.</p>
        <button className="primary" onClick={connect}>Connect Google Calendar</button>
        {error && <p className="error" role="alert">{error}</p>}
      </div>
    );
  } else if (connection === 'waiting') {
    body = (
      <div className="welcome" role="status">
        <Dog />
        <h1>Finish signing in with Google</h1>
        {manualUrl
          ? <><p>Your browser did not open. The link is copied; paste it into your browser.</p>
              <input readOnly value={manualUrl} aria-label="Sign-in link" onFocus={e => e.target.select()} /></>
          : <p>This window updates when you're done.</p>}
        <button onClick={cancel}>Cancel</button>
      </div>
    );
  } else if (connection === 'in' && focus && timers.length === 0) {
    body = (
      <form className="welcome first" onSubmit={async e => {
        if (openAtLogin) await window.api.setOpenAtLogin(true);
        await addAndStart(e);
      }}>
        <h1>Connected. What are you working on?</h1>
        <input autoFocus value={name} onChange={e => setName(e.target.value)} placeholder="Deep work" aria-label="First task" />
        <label>Save to {chosen
          ? <CalendarSelect calendars={visible} value={chosen.id} onChange={chooseCalendar} />
          : <button type="button" onClick={loadCalendars}>Load calendars</button>}</label>
        <label><input type="checkbox" checked={openAtLogin} onChange={e => setOpenAtLogin(e.target.checked)} /> Open when I log in</label>
        <button className="primary" disabled={!name.trim() || !chosen}>Start first task</button>
      </form>
    );
  } else if (connection === 'in' && focus) {
    const top = focus.current?.name ?? (focus.pausedRemainingSec !== null ? focus.taskName : null);
    body = (
      <>
        <Now focus={focus} calendarName={calendarName} timers={timers} />
        <div className="tasks">
          {timers.filter(t => t.name !== top).map(t => (
            <button key={t.name} className="task" onClick={() => start(t.name)} aria-label={`Start ${t.name}`}>
              <span className="grow"><b>{t.name}</b><small>{calendarName(t.calendarId)}</small></span>
              <span className="play" aria-hidden="true">
                <svg width="9" height="10" viewBox="0 0 9 10"><path d="M1 0l8 5-8 5z" fill="currentColor" /></svg>
              </span>
            </button>
          ))}
        </div>
        {error && <p className="error pad" role="alert">{error}</p>}
        <form className="add" onSubmit={addAndStart}>
          <input value={name} onChange={e => setName(e.target.value)} placeholder="New task, Enter to start" aria-label="New task" />
          {chosen && <CalendarSelect calendars={visible} value={chosen.id} onChange={chooseCalendar} />}
        </form>
      </>
    );
  }

  return (
    <div className="app">
      <div className="body">{body}</div>
      <div className="footer">
        <button onClick={() => window.api.openSettings()}>Settings</button>
        <button onClick={() => window.api.quitApp()}>Quit</button>
      </div>
    </div>
  );
};

const container = document.getElementById('root');
if (!container) throw new Error('Root element not found');
createRoot(container).render(<App />);
