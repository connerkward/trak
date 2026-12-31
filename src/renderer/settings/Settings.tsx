import React, { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { presetText } from '../../shared/focusFormat';
import type { Calendar, Timer } from '../../shared/types';
import './Settings.css';

// Conner Ward via Sonnet 5.6 2026
const TABS = ['General', 'Tasks', 'Accounts'] as const;
type Tab = typeof TABS[number];

const General: React.FC = () => {
  const [login, setLogin] = useState(false);
  const [dock, setDock] = useState(false);
  const [limits, setLimits] = useState('');
  const [breaks, setBreaks] = useState('');
  const [sound, setSound] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    window.api.getOpenAtLogin().then(setLogin);
    window.api.getDockIconVisible().then(setDock);
    window.api.getFocus().then(view => {
      setLimits(view.focusPresets.map(presetText).join(', '));
      setBreaks(view.breakPresets.map(presetText).join(', '));
      setSound(view.sound);
    });
  }, []);

  const save = async (nextSound = sound) => {
    const saved = await window.api.saveFocusSettings({ focus: limits, breaks, sound: nextSound });
    setError(saved ? '' : 'Use minutes separated by commas, such as 25, 50. Add s for seconds: 30s.');
  };
  const onKeyDown = (e: React.KeyboardEvent) => { if (e.key === 'Enter') save(); };

  return (
    <>
      <label className="set"><span>Open when I log in</span>
        <input type="checkbox" checked={login} onChange={async e => setLogin(await window.api.setOpenAtLogin(e.target.checked))} /></label>
      <label className="set"><span>Show in Dock</span>
        <input type="checkbox" checked={dock} onChange={async e => setDock(await window.api.setDockIconVisible(e.target.checked))} /></label>
      <label className="set"><span>Time limits<small>Minutes</small></span>
        <input type="text" value={limits} onChange={e => setLimits(e.target.value)} onBlur={() => save()} onKeyDown={onKeyDown} /></label>
      <label className="set"><span>Break lengths<small>Minutes</small></span>
        <input type="text" value={breaks} onChange={e => setBreaks(e.target.value)} onBlur={() => save()} onKeyDown={onKeyDown} /></label>
      <label className="set"><span>Sound when time is up</span>
        <input type="checkbox" checked={sound} onChange={e => { setSound(e.target.checked); save(e.target.checked); }} /></label>
      {error && <p className="message error" role="alert">{error}</p>}
    </>
  );
};

const Task: React.FC<{ timer: Timer; calendars: Calendar[]; running: boolean }> = ({ timer, calendars, running }) => {
  const [draft, setDraft] = useState<Timer | null>(null);
  const [error, setError] = useState('');
  const calendarName = calendars.find(cal => cal.id === timer.calendarId)?.name ?? '';

  if (!draft) {
    return (
      <div className="set">
        <span>{timer.name}<small>{running ? 'Running now' : calendarName}</small></span>
        {!running && <button className="plain" onClick={() => setDraft(timer)}>Edit</button>}
      </div>
    );
  }
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = draft.name.trim();
    if (!name) return;
    try {
      await window.api.renameTimer(timer.name, name, draft.calendarId);
      setDraft(null);
    } catch {
      setError('That name is already used.');
    }
  };
  return (
    <form className="set" style={{ flexWrap: 'wrap' }} onSubmit={save}>
      <input type="text" autoFocus aria-label="Task name" value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} />
      <select aria-label="Calendar" value={draft.calendarId} onChange={e => setDraft({ ...draft, calendarId: e.target.value })}>
        {calendars.map(cal => <option key={cal.id} value={cal.id}>{cal.name}</option>)}
      </select>
      <span className="actions">
        <button className="plain">Save</button>
        <button type="button" className="plain" onClick={() => setDraft(null)}>Cancel</button>
        <button type="button" className="plain danger" onClick={() => {
          if (confirm(`Delete "${timer.name}"? Calendar events it made stay.`)) window.api.deleteTimer(timer.name);
        }}>Delete</button>
      </span>
      {error && <small className="error" role="alert">{error}</small>}
    </form>
  );
};

const Accounts: React.FC<{ connected: boolean; calendars: Calendar[] }> = ({ connected, calendars }) => {
  const [hidden, setHidden] = useState<string[]>(JSON.parse(localStorage.getItem('hiddenCalendars') || '[]'));
  const [message, setMessage] = useState('');

  const toggle = (id: string) => {
    const next = hidden.includes(id) ? hidden.filter(x => x !== id) : [...hidden, id];
    setHidden(next);
    localStorage.setItem('hiddenCalendars', JSON.stringify(next));
    window.api.notifyCalendarChange();
  };
  const connect = async () => {
    setMessage('Finish signing in with Google. This window updates when you\'re done.');
    const result = await window.api.startAuth();
    if (result.manualUrl) setMessage('Your browser did not open. The sign-in link is copied; paste it into your browser.');
    else if (!result.success) setMessage(result.cancelled ? '' : result.error || 'Sign-in did not start. Try again.');
  };
  useEffect(() => {
    window.api.onOAuthFailed((_event, text) => setMessage(text));
    return window.api.onOAuthSuccess(() => setMessage(''));
  }, []);

  return (
    <>
      <div className="set"><span>Google Calendar<small>{connected ? 'Connected' : 'Not connected'}</small></span>
        {connected
          ? <button className="plain" onClick={() => { if (confirm('Disconnect Google Calendar? You can connect again any time.')) window.api.logout(); }}>Disconnect</button>
          : <button className="plain" onClick={connect}>Connect</button>}</div>
      {message && <p className="message" role="status">{message}</p>}
      {connected && calendars.length > 0 && <p className="message">Calendars to offer for new tasks</p>}
      {connected && calendars.map(cal => (
        <label key={cal.id} className="set indent"><span>{cal.name}</span>
          <input type="checkbox" checked={!hidden.includes(cal.id)} onChange={() => toggle(cal.id)} /></label>
      ))}
      <div className="set"><span>Claude Desktop<small>Start and stop tasks by asking Claude</small></span>
        <button className="plain" onClick={() => window.api.generateMCPConfig().catch(() => setMessage('Could not create the Claude Desktop file.'))}>Connect</button></div>
    </>
  );
};

const Settings: React.FC = () => {
  const [tab, setTab] = useState<Tab>('General');
  const [connected, setConnected] = useState(false);
  const [timers, setTimers] = useState<Timer[]>([]);
  const [active, setActive] = useState<Record<string, string>>({});
  const [calendars, setCalendars] = useState<Calendar[]>([]);

  const refresh = useCallback(async () => {
    const [isIn, nextTimers, nextActive] = await Promise.all([window.api.isConnected(), window.api.getAllTimers(), window.api.getActiveTimers()]);
    setConnected(isIn);
    setTimers(nextTimers);
    setActive(nextActive);
  }, []);
  const loadCalendars = useCallback(() => window.api.getCalendars().then(setCalendars).catch(console.error), []);

  useEffect(() => {
    const all = () => { refresh().catch(console.error); loadCalendars(); };
    all();
    window.api.onDataChanged(() => { refresh().catch(console.error); });
    window.api.onOAuthSuccess(all);
    window.api.onLogoutSuccess(() => { setCalendars([]); refresh().catch(console.error); });
  }, [refresh, loadCalendars]);

  return (
    <div className="settings">
      <div className="tabs" role="tablist">
        {TABS.map(t => <button key={t} role="tab" aria-selected={t === tab} onClick={() => setTab(t)}>{t}</button>)}
      </div>
      <div className="panel" role="tabpanel">
        {tab === 'General' && <General />}
        {tab === 'Tasks' && (timers.length
          ? timers.map(t => <Task key={t.name} timer={t} calendars={calendars} running={t.name in active} />)
          : <p className="message">No tasks yet. Add one from the menu bar window.</p>)}
        {tab === 'Accounts' && <Accounts connected={connected} calendars={calendars} />}
      </div>
    </div>
  );
};

const container = document.getElementById('root');
if (!container) throw new Error('Root element not found');
createRoot(container).render(<Settings />);
