import React, { useEffect, useState } from 'react';
import { presetLabel } from '../main/FocusStrip';

// Conner Ward via Sonnet 5.6 2026
const asText = (presets: number[]) =>
  presets.map(sec => (sec % 60 ? presetLabel(sec) : `${sec / 60}`)).join(', ');

const FocusSection: React.FC = () => {
  const [focus, setFocus] = useState('');
  const [breaks, setBreaks] = useState('');
  const [sound, setSound] = useState(true);
  const [message, setMessage] = useState('');

  useEffect(() => {
    window.api?.getFocus().then(view => {
      setFocus(asText(view.focusPresets));
      setBreaks(asText(view.breakPresets));
      setSound(view.sound);
    }).catch(console.error);
  }, []);

  const save = async (nextSound = sound) => {
    const saved = await window.api.saveFocusSettings({ focus, breaks, sound: nextSound });
    setMessage(saved ? 'Saved' : 'Use numbers such as 25, 5m or 30s.');
  };

  return (
    <div className="section" id="focus">
      <h2>Focus</h2>
      <form onSubmit={e => { e.preventDefault(); save(); }}>
        <div className="form-group">
          <label htmlFor="focusLengths">Focus lengths (minutes)</label>
          <input id="focusLengths" type="text" value={focus} onChange={e => setFocus(e.target.value)} />
        </div>
        <div className="form-group">
          <label htmlFor="breakLengths">Break lengths (minutes)</label>
          <input id="breakLengths" type="text" value={breaks} onChange={e => setBreaks(e.target.value)} />
        </div>
        <button type="submit" className="btn btn-primary">Save</button>
        {message && <span className="help-text"> {message}</span>}
      </form>
      <div className="setting-row">
        <div className="setting-label">Sound when a countdown ends</div>
        <div
          className={`toggle-switch ${sound ? 'active' : ''}`}
          onClick={() => { setSound(!sound); save(!sound); }}
        />
      </div>
    </div>
  );
};

export default FocusSection;
