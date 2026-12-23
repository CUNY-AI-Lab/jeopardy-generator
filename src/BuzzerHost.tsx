import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { GameState } from './jeopardyTypes';
import { BuzzerRoom, buzzerPollDelay, buzzerRequest, readPreference, writePreference } from './buzzerClient';
import { applyBuzzerSnapshot, attachBuzzerRoom } from './buzzerState';
import { createCueGate, playBuzzerCue } from './buzzerSound';

type Selection = { categoryIndex: number; questionIndex: number } | null;
type Setter = React.Dispatch<React.SetStateAction<GameState>>;

export function useBuzzerHost(state: GameState, setState: Setter, selected: Selection) {
  const [room, setRoom] = useState<BuzzerRoom | null>(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [connected, setConnected] = useState(false);
  const [muted, setMuted] = useState(true);
  const [available, setAvailable] = useState<boolean | null>(null);
  const [showSetup, setShowSetup] = useState(false);
  const audio = useRef<AudioContext | null>(null);
  const credentials = useRef<Record<string, string>>({});
  const gate = useRef<ReturnType<typeof createCueGate> | null>(null);
  const liveRoom = useRef<BuzzerRoom | null>(null);
  const commandQueue = useRef<Promise<unknown>>(Promise.resolve());
  const pendingCommands = useRef(0);
  const code = state.buzzerRoomCode;
  const codeRef = useRef(code);
  codeRef.current = code;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const clueKey = selected ? `${selected.categoryIndex}:${selected.questionIndex}` : null;
  const question = selected ? state.categories[selected.categoryIndex]?.questions[selected.questionIndex] : undefined;
  const value = question?.value;
  const dailyDouble = Boolean(question?.dailyDouble);

  useEffect(() => {
    setMuted(readPreference('jeopardy.buzzer.muted') !== 'false');
    buzzerRequest('status').then(() => setAvailable(true)).catch(() => setAvailable(false));
    return () => { void audio.current?.close(); };
  }, []);

  const accept = useCallback((next: BuzzerRoom) => {
    if (next.code !== codeRef.current) return;
    if (liveRoom.current?.code === next.code && liveRoom.current.version > next.version) return;
    liveRoom.current = next;
    setRoom(next);
    setConnected(true);
    setState(current => applyBuzzerSnapshot(current, next));
    if (gate.current?.(next.round?.firstBuzzId, mutedRef.current) && audio.current) playBuzzerCue(audio.current);
  }, [setState]);

  useEffect(() => {
    setRoom(null);
    liveRoom.current = null;
    setConnected(false);
    if (!code) return;
    gate.current = createCueGate({ getItem: readPreference, setItem: writePreference }, code);
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const token = credentials.current[code] || readPreference(`jeopardy.buzzer.host.${code}`);
        if (!token) throw new Error('Host controls belong to the browser that created this room.');
        const result = await buzzerRequest(`rooms/${code}`, token);
        if (!stopped) accept(result.room);
      } catch (err) {
        if (!stopped) { setConnected(false); setError((err as Error).message); }
      } finally { if (!stopped) timer = setTimeout(poll, buzzerPollDelay(liveRoom.current)); }
    };
    void poll();
    return () => { stopped = true; clearTimeout(timer); };
  }, [code, accept]);

  const command = useCallback((action: string, data: object | (() => object) = {}) => {
    if (!code) return Promise.resolve(false);
    pendingCommands.current += 1;
    setPending(true);
    const task = commandQueue.current.then(async () => {
      try {
        if (codeRef.current !== code) return false;
        const token = credentials.current[code] || readPreference(`jeopardy.buzzer.host.${code}`);
        if (!token) throw new Error('Use the browser that created this room.');
        setError('');
        const result = await buzzerRequest(`rooms/${code}/${action}`, token, typeof data === 'function' ? data() : data);
        if (result.room) accept(result.room);
        return true;
      } catch (err) { setError((err as Error).message); return false; }
      finally { pendingCommands.current -= 1; setPending(pendingCommands.current > 0); }
    });
    commandQueue.current = task;
    return task;
  }, [code, accept]);

  const dismissClue = useCallback(() => {
    if (!code || !clueKey || dailyDouble) return Promise.resolve(true);
    // Queued after prepare/score, including an immediate dismissal during preparation.
    return command('dismiss', () => ({ clueKey, roundId: liveRoom.current?.round?.id }));
  }, [code, clueKey, dailyDouble, command]);

  // A new clue starts locked and clears its buzz order; participant identities remain.
  useEffect(() => {
    if (!code) return;
    if (clueKey && value && !dailyDouble) {
      void command('prepare', { clueKey, value });
    } else {
      const round = liveRoom.current?.round;
      if (round) void command('dismiss', { clueKey: round.clueKey, roundId: round.id });
    }
  }, [code, clueKey, value, dailyDouble, command]);

  const armAudio = () => {
    if (!audio.current && typeof AudioContext !== 'undefined') audio.current = new AudioContext();
    if (audio.current?.state === 'suspended') void audio.current.resume().catch(() => {});
  };
  const start = async () => {
    setPending(true); setError(''); armAudio();
    try {
      const result = await buzzerRequest('rooms', undefined, {});
      credentials.current[result.room.code] = result.hostToken!;
      writePreference(`jeopardy.buzzer.host.${result.room.code}`, result.hostToken!);
      setState(current => attachBuzzerRoom(current, result.room.code));
    } catch (err) { setError((err as Error).message); }
    finally { setPending(false); }
  };
  const end = async () => {
    // Only this ephemeral room is ended. Scores and board content remain local/saved.
    if (await command('close')) {
      setState(current => ({ ...current, buzzerRoomCode: undefined }));
      setRoom(null); setConnected(false);
    }
  };
  const disconnect = () => { setState(current => ({ ...current, buzzerRoomCode: undefined })); setRoom(null); setError(''); };
  const previewSound = async () => {
    armAudio();
    try { if (audio.current?.state === 'suspended') await audio.current.resume(); } catch { return; }
    if (audio.current) playBuzzerCue(audio.current);
  };
  const toggleMute = () => { armAudio(); setMuted(!muted); writePreference('jeopardy.buzzer.muted', String(!muted)); };
  const ready = connected && room?.round?.clueKey === clueKey && !dailyDouble;
  const round = room?.round;
  const next = round?.order.find(buzz => !round.judged.includes(buzz.participantId));
  const nextPlayer = room?.participants.find(player => player.id === next?.participantId);
  const open = () => { armAudio(); return command('open', { roundId: round?.id }); };
  const lock = (answerRevealed = false) => command('lock', { roundId: round?.id, answerRevealed });
  const score = (correct: boolean) => command('score', { roundId: round?.id, participantId: next?.participantId, correct });
  return { code, room, error, pending, connected, muted, available, showSetup, setShowSetup,
    start, end, disconnect, toggleMute, previewSound, ready, round, nextPlayer, open, lock, score, dailyDouble, dismissClue };
}

type Host = ReturnType<typeof useBuzzerHost>;
function BuzzerSoundControls({ host }: { host: Host }) {
  return <div className="buzzer-sound-controls" role="group" aria-label="Buzzer sound">
    <button className="btn-ghost" aria-pressed={!host.muted} onClick={host.toggleMute}>Sound {host.muted ? 'off' : 'on'}</button>
    <button className="btn-ghost" onClick={host.previewSound}>Test sound</button>
  </div>;
}
export function BuzzerSetup({ host }: { host: Host }) {
  if (!host.showSetup) return null;
  const joinUrl = typeof window === 'undefined' ? '' : `${window.location.origin}/buzz/?room=${host.code}`;
  return <section className="buzzer-setup" aria-label="Remote buzzer setup">
    <div className="buzzer-heading"><h2>Remote buzzers</h2><button onClick={() => host.setShowSetup(false)} className="btn-ghost">Close</button></div>
    <BuzzerSoundControls host={host} />
    {!host.code ? <>
      <button className="btn-primary" disabled={host.pending || host.available !== true} onClick={host.start}>Start room</button>
      {host.available === false && <p role="status">Remote buzzing is unavailable on this host.</p>}
    </> : <>
      <p>Room <strong className="buzzer-code">{host.code}</strong></p>
      <label htmlFor="buzzer-join-link">Contestant join link</label><input id="buzzer-join-link" readOnly value={joinUrl} onFocus={e => e.currentTarget.select()} />
      <p role="status">{host.connected ? `${host.room?.participants.length || 0} contestants joined` : 'Connecting…'}</p>
      <ul>{host.room?.participants.map(player => <li key={player.id}>{player.name}</li>)}</ul>
      <button className="btn-ghost" onClick={host.end} disabled={host.pending}>End room</button>
      {!host.connected && <button className="btn-ghost" onClick={host.disconnect}>Leave room</button>}
    </>}
    {host.error && <p role="alert">{host.error}</p>}
  </section>;
}

export function BuzzerClueControls({ host, onFinish }: { host: Host; onFinish: () => void }) {
  if (!host.code) return null;
  if (host.dailyDouble) return <p className="buzzer-status">Buzzers are locked for this Daily Double.</p>;
  const resolved = host.round?.state === 'resolved';
  const isOpen = host.round?.state === 'open';
  return <section className="buzzer-clue" aria-label="Host buzzer controls">
    <div className="buzzer-heading"><h3>Room {host.code}</h3><BuzzerSoundControls host={host} /></div>
    {!resolved && <button className="buzzer-main-action" disabled={!host.ready || host.pending || host.round?.answerRevealed || !host.room?.participants.length}
      onClick={() => isOpen ? host.lock() : host.open()}>{isOpen ? 'Lock buzzers' : 'Open buzzers'}</button>}
    <ol aria-label="Ring-in order">{host.round?.order.map(buzz => <li key={buzz.id}>
      {host.room?.participants.find(player => player.id === buzz.participantId)?.name}
      {host.round?.judged.includes(buzz.participantId) ? ' — judged' : ''}
    </li>)}</ol>
    {host.nextPlayer && !resolved && <div className="buzzer-judge">
      <p className="buzzer-respondent">{host.nextPlayer.name}</p>
      <div className="buzzer-score-actions">
      <button className="correct-button" aria-label={`Correct: ${host.nextPlayer.name} +$${host.round?.value}`} disabled={!host.ready || host.pending} onClick={() => host.score(true)}>Correct +${host.round?.value}</button>
      <button className="incorrect-button" aria-label={`Incorrect: ${host.nextPlayer.name} −$${host.round?.value}`} disabled={!host.ready || host.pending} onClick={() => host.score(false)}>Incorrect −${host.round?.value}</button>
      </div>
    </div>}
    {resolved && <button className="btn-primary" onClick={onFinish}>Return to board</button>}
    {host.error && <p role="alert">{host.error}</p>}
    {!host.connected && <button className="btn-ghost" onClick={host.disconnect}>Leave room</button>}
  </section>;
}

export function BuzzerDock({ host, clueOpen, onFinish, hidden = false }: { host: Host; clueOpen: boolean; onFinish: () => void; hidden?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  useEffect(() => { setExpanded(readPreference('jeopardy.buzzer.expanded') === 'true'); }, []);
  const dock = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const element = dock.current;
    const game = element?.closest<HTMLElement>('.jeopardy-game');
    if (!element || !game || hidden || !host.code) return;
    const measure = () => {
      const box = element.getBoundingClientRect();
      game.style.setProperty('--buzzer-dock-height', `${Math.ceil(box.height)}px`);
      game.style.setProperty('--buzzer-dock-width', `${Math.ceil(box.width)}px`);
    };
    game.classList.add('has-buzzer-dock'); measure();
    const observer = new ResizeObserver(measure); observer.observe(element);
    return () => { observer.disconnect(); game.classList.remove('has-buzzer-dock');
      game.style.removeProperty('--buzzer-dock-height'); game.style.removeProperty('--buzzer-dock-width'); };
  }, [host.code, hidden]);
  if (!host.code || hidden) return null;
  const first = host.room?.participants.find(player => player.id === host.round?.order[0]?.participantId);
  const status = !host.connected ? 'Reconnecting' : !clueOpen ? 'Waiting for a clue' : host.dailyDouble ? 'Daily Double · locked' :
    !host.ready ? 'Preparing clue' : host.round?.state === 'resolved' ? 'Scored · locked' : host.round?.state === 'open' ? 'Open' : 'Locked';
  const toggle = () => { writePreference('jeopardy.buzzer.expanded', String(!expanded)); setExpanded(!expanded); };
  return <aside ref={dock} className={`buzzer-dock${expanded ? ' buzzer-dock-expanded' : ''}`} aria-label="Buzzer dock">
    {expanded && <div id="buzzer-dock-panel" className="buzzer-dock-panel">
      {clueOpen ? <BuzzerClueControls host={host} onFinish={onFinish} /> : <div className="buzzer-dock-lobby">
        <h2>Room {host.code}</h2><BuzzerSoundControls host={host} /><p>{host.room?.participants.length || 0} contestants joined</p>
        <ul>{host.room?.participants.map(player => <li key={player.id}>{player.name}</li>)}</ul>
        <button className="btn-ghost" onClick={() => host.setShowSetup(true)}>Invite contestants</button>
        {host.error && <p role="alert">{host.error}</p>}
      </div>}
    </div>}
    <button className="buzzer-dock-toggle" aria-expanded={expanded} aria-controls="buzzer-dock-panel" onClick={toggle}>
      <span className="buzzer-dock-title">Buzzers <span aria-hidden="true">{expanded ? '⌄' : '⌃'}</span></span>
      <span className="buzzer-dock-live" role="status" aria-live="polite">{status}{clueOpen && first ? ` · First to ring in: ${first.name}` : ''}</span>
      {clueOpen && host.nextPlayer && host.nextPlayer.id !== first?.id && <span className="buzzer-dock-next">Next: {host.nextPlayer.name}</span>}
    </button>
  </aside>;
}
