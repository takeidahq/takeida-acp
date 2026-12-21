'use strict';
/*
 * ACP Test Phone page: one socket to the test phone server (/ui), LiveKit for
 * audio. The server decides which tab owns a call (the one that placed or
 * answered it) and gives the media token to that tab only.
 */
(() => {
  const LK = window.LivekitClient;
  const $ = (id) => document.getElementById(id);
  const state = {
    ws: null, me: null, agents: [], agentId: null, creds: null,
    call: null, owner: false, room: null, muted: false, held: false,
    timer: null, meterTimer: null, threads: new Map(), tone: null, audio: null,
  };

  const END_TEXT = {
    completed: 'Call ended', declined: 'Call declined', busy: 'Agent busy', cancelled: 'Call cancelled',
    missed: 'No answer', failed: 'Call failed to connect', disconnected: 'Connection lost', unavailable: 'Agent unavailable',
  };

  // ── socket ────────────────────────────────────────────────────────────
  function connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ui`);
    state.ws = ws;
    ws.onopen = () => { setLink(true); if (state.creds) send({ t: 'login', ...state.creds }); };
    ws.onmessage = (e) => onMessage(JSON.parse(e.data));
    ws.onclose = () => { setLink(false); log('page socket closed, reconnecting', 'err'); setTimeout(connect, 1500); };
  }
  function send(msg) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(msg));
  }
  function setLink(ok) {
    $('link-state').textContent = ok ? '● connected to test phone' : '○ reconnecting…';
    $('link-state').classList.toggle('ok', ok);
  }

  function onMessage(msg) {
    switch (msg.t) {
      case 'ready':
        state.me = msg.me;
        $('login').hidden = true; $('app').hidden = false;
        $('me').textContent = msg.me.name;
        setAgents(msg.agents);
        return;
      case 'agents': return setAgents(msg.agents);
      case 'call': return void onCall(msg);
      case 'chat': {
        const mine = msg.from.kind === 'user';
        addMessage(msg.agentId, { text: msg.text, mine, at: msg.at });
        log(`${mine ? '→' : '←'} chat.message ${mine ? 'to' : 'from'} ${msg.agentId}: ${msg.text.slice(0, 60)}`, mine ? 'out' : 'in');
        return;
      }
      case 'error':
        if (!state.me) { $('login-error').textContent = msg.message; $('login-error').hidden = false; state.creds = null; return; }
        showBanner(msg.message);
        log(`error: ${msg.message}`, 'err');
        return;
    }
  }

  // ── agents ────────────────────────────────────────────────────────────
  const initials = (name) => (name.match(/[A-Za-z0-9]+/g) || ['?']).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
  const agentOf = (id) => state.agents.find((a) => a.id === id) || { id, name: id, online: false };

  function setAgents(agents) {
    state.agents = agents;
    $('agent-list').replaceChildren(...agents.map((a) => {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('aria-current', String(a.id === state.agentId));
      const av = document.createElement('span');
      av.className = 'avatar small';
      av.textContent = initials(a.name);
      const dot = document.createElement('i');
      dot.className = `dot${a.online ? ' on' : ''}`;
      av.append(dot);
      const meta = document.createElement('span');
      meta.className = 'meta';
      const name = document.createElement('span');
      name.textContent = a.name;
      const sub = document.createElement('small');
      sub.textContent = a.online ? 'online' : 'offline';
      meta.append(name, sub);
      b.append(av, meta);
      b.onclick = () => selectAgent(a.id);
      li.append(b);
      return li;
    }));
    if (!state.agentId && agents.length) selectAgent(agents[0].id);
    render();
  }

  function selectAgent(id) {
    if (activeCall()) return; // stay on the agent you are talking to
    state.agentId = id;
    setAgents(state.agents);
    renderThread();
    $('chat-text').disabled = false; $('chat-send').disabled = false;
  }

  // ── calls ─────────────────────────────────────────────────────────────
  const activeCall = () => (state.call && state.call.state !== 'ended' ? state.call : null);

  async function onCall({ event, call, media, owner }) {
    const agent = call.caller.kind === 'agent' ? call.caller : call.callee;
    const short = call.callId.slice(0, 10);
    log(`← ${event} ${short}… (${call.state}${call.endReason ? `: ${call.endReason}` : ''})${owner ? '' : ' [other tab]'}`, 'in');
    if (call.state !== 'ended' && agent.id !== state.agentId) { state.agentId = agent.id; setAgents(state.agents); renderThread(); }

    state.call = call;
    // The server marks every event for the tab that placed or answered the call.
    state.owner = owner === true;

    const incoming = call.state === 'ringing' && call.caller.kind === 'agent';
    $('incoming').hidden = !incoming;
    if (incoming) {
      $('incoming-title').textContent = `${agentOf(agent.id).name} is calling`;
      $('incoming-avatar').textContent = initials(agentOf(agent.id).name);
      playTone('ring');
    } else if (call.state === 'ringing' && state.owner) {
      playTone('ringback');
    } else {
      stopTone();
    }

    if (event === 'call.connecting' && media) await joinMedia(media, call.callId);
    if (event === 'call.connected') { startTimer(call.updatedAt); hideBanner(); }
    // A tab that logs in mid-call learns about it through a resync.
    if (event === 'resync' && (call.state === 'connected' || call.state === 'held') && !state.timer) startTimer(call.updatedAt);
    if (event === 'call.held' || event === 'call.resumed') applyHold(call.state === 'held');
    if (call.state === 'ended') {
      stopTone();
      const secs = state.timerStart ? Math.round((Date.now() - state.timerStart) / 1000) : 0;
      await leaveMedia();
      addMessage(agent.id, { note: `${END_TEXT[call.endReason] || 'Call ended'}${secs > 0 ? ` · ${fmt(secs)}` : ''}` });
      state.owner = false;
    }
    render();
  }

  async function joinMedia(media, callId) {
    const room = new LK.Room({ audioCaptureDefaults: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    state.room = room;
    room.on(LK.RoomEvent.TrackSubscribed, (track) => {
      if (track.kind !== 'audio') return;
      const el = track.attach();
      $('audio-sink').append(el);
      el.play().catch(() => showBanner('Your browser blocked audio playback: click anywhere on the page to hear the agent.'));
      log('agent audio is playing', 'in');
    });
    room.on(LK.RoomEvent.TrackUnsubscribed, (track) => track.detach().forEach((el) => el.remove()));
    room.on(LK.RoomEvent.Disconnected, () => log('media disconnected'));
    try {
      await room.connect(media.url, media.token);
      log(`joined media room as ${state.me.id}`, 'out');
      await room.localParticipant.setMicrophoneEnabled(true);
      state.muted = false;
      startMeters();
    } catch (err) {
      const reason = err && err.message ? err.message : String(err);
      log(`media join failed: ${reason}`, 'err');
      showBanner(/denied/i.test(reason)
        ? 'Microphone blocked. In Windows: Settings → Privacy & security → Microphone → turn on "Let desktop apps access your microphone", then reload this page. In the browser, allow the microphone for this site.'
        : /pc connection|ice/i.test(reason)
          ? 'Could not reach the media server (LiveKit) from this browser. Check that this computer can reach the LiveKit server on TCP 7881 and UDP 50000–50100.'
          : `Could not join the call audio: ${reason}`);
      if (state.room === room) state.room = null;
      await room.disconnect().catch(() => undefined);
      send({ t: 'cmd', callId, type: 'call.hangup' });
    }
  }

  async function leaveMedia() {
    stopTimer(); stopMeters();
    state.held = false; state.muted = false;
    if (state.room) { const r = state.room; state.room = null; await r.disconnect().catch(() => undefined); }
    $('audio-sink').replaceChildren();
  }

  function applyHold(held) {
    state.held = held;
    if (state.room) state.room.localParticipant.setMicrophoneEnabled(!held && !state.muted).catch(() => undefined);
    $('audio-sink').querySelectorAll('audio').forEach((el) => { el.muted = held; });
  }

  // ── meters and timer ──────────────────────────────────────────────────
  function startMeters() {
    stopMeters();
    state.meterTimer = setInterval(() => {
      const room = state.room;
      if (!room) return;
      const mine = room.localParticipant.audioLevel || 0;
      let theirs = 0;
      room.remoteParticipants.forEach((p) => { theirs = Math.max(theirs, p.audioLevel || 0); });
      $('meter-me').style.width = `${Math.min(100, Math.sqrt(mine) * 140)}%`;
      $('meter-agent').style.width = `${Math.min(100, Math.sqrt(theirs) * 140)}%`;
      document.querySelector('#stage .pulse-wrap').classList.toggle('speaking', theirs > 0.02);
    }, 100);
  }
  function stopMeters() {
    if (state.meterTimer) clearInterval(state.meterTimer);
    state.meterTimer = null;
    $('meter-me').style.width = '0'; $('meter-agent').style.width = '0';
  }
  const fmt = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  function startTimer(since) {
    stopTimer();
    state.timerStart = Math.min(since, Date.now());
    const tick = () => { $('stage-timer').textContent = fmt(Math.max(0, Math.floor((Date.now() - state.timerStart) / 1000))); };
    tick();
    state.timer = setInterval(tick, 1000);
  }
  function stopTimer() {
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
    state.timerStart = 0;
  }

  // ── tones (Web Audio; unlocked by the login click) ────────────────────
  function audioCtx() {
    if (!state.audio) state.audio = new (window.AudioContext || window.webkitAudioContext)();
    if (state.audio.state === 'suspended') state.audio.resume().catch(() => undefined);
    return state.audio;
  }
  function playTone(kind) {
    if (state.tone === kind) return;
    stopTone();
    const ctx = audioCtx();
    const gain = ctx.createGain();
    gain.gain.value = 0;
    gain.connect(ctx.destination);
    const freqs = kind === 'ring' ? [880, 660] : [440, 480];
    const oscs = freqs.map((f) => { const o = ctx.createOscillator(); o.frequency.value = f; o.connect(gain); o.start(); return o; });
    // ringback: 2 s on / 4 s off. ring: two short bursts every 3 s.
    const pattern = kind === 'ring' ? [[0, .4], [.6, 1]] : [[0, 2]];
    const period = kind === 'ring' ? 3 : 6;
    const schedule = () => {
      const t = ctx.currentTime;
      for (const [a, b] of pattern) {
        gain.gain.setValueAtTime(0.08, t + a);
        gain.gain.setValueAtTime(0, t + b);
      }
    };
    schedule();
    const timer = setInterval(schedule, period * 1000);
    state.tone = kind;
    state.toneStop = () => { clearInterval(timer); gain.gain.cancelScheduledValues(0); gain.gain.value = 0; oscs.forEach((o) => o.stop()); gain.disconnect(); };
  }
  function stopTone() {
    if (state.toneStop) state.toneStop();
    state.toneStop = null; state.tone = null;
  }

  // ── rendering ─────────────────────────────────────────────────────────
  function render() {
    const call = activeCall();
    const agent = agentOf(state.agentId || '');
    $('agent-name').textContent = state.agentId ? agent.name : 'Pick an agent';
    $('agent-presence').textContent = state.agentId ? (agent.online ? 'Online · ready for calls' : 'Offline') : '—';
    $('idle-avatar').textContent = state.agentId ? initials(agent.name) : '?';
    $('btn-call').disabled = !state.agentId || !agent.online;

    $('idle-bar').hidden = !!call;
    $('stage').hidden = !call;
    if (!call) return;

    const outgoing = call.caller.kind === 'user';
    const s = call.state;
    const stageState = s === 'ringing' && !outgoing ? 'incoming' : s;
    $('stage').dataset.state = stageState;
    $('stage-avatar').textContent = initials(agent.name);
    $('stage-name').textContent = agent.name;
    $('stage-direction').textContent = outgoing ? 'Outgoing call' : 'Incoming call';
    $('stage-status').textContent = {
      ringing: outgoing ? 'Calling… waiting for the agent to answer' : 'Ringing',
      connecting: 'Connecting audio…',
      connected: 'Connected',
      held: 'On hold',
    }[s] || s;
    $('stage-timer').hidden = !(s === 'connected' || s === 'held');
    const live = state.owner && (s === 'connected' || s === 'held');
    $('meters').hidden = !live;
    $('meter-agent-label').textContent = agent.name.split(' ')[0];
    $('btn-mute').hidden = !live;
    $('btn-hold').hidden = !live;
    $('btn-mute').setAttribute('aria-pressed', String(state.muted));
    $('btn-mute').querySelector('span').textContent = state.muted ? 'Unmute' : 'Mute';
    $('btn-hold').setAttribute('aria-pressed', String(s === 'held'));
    $('btn-hold').querySelector('span').textContent = s === 'held' ? 'Resume' : 'Hold';
    $('btn-hangup').querySelector('span').textContent = s === 'ringing' && outgoing ? 'Cancel' : 'Hang up';
    const note = !state.owner ? 'This call is on another tab or window. You can still hang up from here.' : '';
    $('stage-note').hidden = !note;
    $('stage-note').textContent = note;
  }

  function addMessage(agentId, item) {
    const list = state.threads.get(agentId) || [];
    state.threads.set(agentId, [...list, { at: Date.now(), ...item }]);
    if (agentId === state.agentId) renderThread();
  }
  function renderThread() {
    const items = state.threads.get(state.agentId) || [];
    $('thread').replaceChildren(...items.map((m) => {
      const li = document.createElement('li');
      if (m.note) { li.className = 'note'; li.textContent = m.note; return li; }
      li.className = m.mine ? 'mine' : '';
      li.textContent = m.text;
      const t = document.createElement('span');
      t.className = 'time';
      t.textContent = new Date(m.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      li.append(t);
      return li;
    }));
    $('thread').scrollTop = $('thread').scrollHeight;
  }
  function showBanner(text) { $('banner').textContent = text; $('banner').hidden = false; }
  function hideBanner() { $('banner').hidden = true; }

  function log(text, kind = '') {
    const li = document.createElement('li');
    if (kind) li.className = kind;
    const t = document.createElement('time');
    t.textContent = new Date().toLocaleTimeString();
    li.append(t, document.createTextNode(text));
    $('log').prepend(li);
  }

  function cmd(type) {
    const call = activeCall();
    if (call) { send({ t: 'cmd', callId: call.callId, type }); log(`→ ${type}`, 'out'); }
  }

  // ── controls ──────────────────────────────────────────────────────────
  $('login-form').addEventListener('submit', (e) => {
    e.preventDefault();
    audioCtx(); // the click unlocks audio for ring tones
    state.creds = { user: $('login-user').value.trim(), secret: $('login-secret').value };
    $('login-error').hidden = true;
    send({ t: 'login', ...state.creds });
  });
  $('btn-call').onclick = () => {
    if (!state.agentId) return;
    audioCtx();
    hideBanner();
    send({ t: 'call', agentId: state.agentId });
    log(`→ call ${state.agentId}`, 'out');
  };
  $('btn-hangup').onclick = () => cmd(activeCall() && activeCall().state === 'ringing' ? 'call.cancel' : 'call.hangup');
  $('btn-hold').onclick = () => cmd(activeCall() && activeCall().state === 'held' ? 'call.resume' : 'call.hold');
  $('btn-mute').onclick = () => {
    state.muted = !state.muted;
    if (state.room) state.room.localParticipant.setMicrophoneEnabled(!state.muted && !state.held).catch(() => undefined);
    render();
  };
  $('btn-accept').onclick = () => { audioCtx(); stopTone(); hideBanner(); cmd('call.accept'); };
  $('btn-decline').onclick = () => { stopTone(); cmd('call.reject'); };
  $('btn-clear-log').onclick = () => $('log').replaceChildren();
  $('chat-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = $('chat-text').value.trim();
    if (!text || !state.agentId) return;
    send({ t: 'chat', agentId: state.agentId, text });
    $('chat-text').value = '';
  });
  document.addEventListener('click', () => {
    $('audio-sink').querySelectorAll('audio').forEach((el) => el.paused && el.play().catch(() => undefined));
  });

  if (!window.isSecureContext) showBanner('This page is not on https or localhost, so the browser will block the microphone. Open it through the SSH tunnel at http://localhost:8790.');
  connect();
})();
