import { noteName, parseChord, parseKey, splitSymbol } from './chords.js';

const TICKS_PER_BEAT = 96; // quarter notes, as the tempo counts them
const GROUNDS = 5;
const $ = (id) => document.getElementById(id);

let song = { current: null, next: null, channels: [], clock: 'sequencer', dawRunning: false, position: null, take: null };
let library = [];
let connected = false;
let problem = '';
let bpm = null;
let heard = { tick: null, at: 0 }; // the last position the server sent, and when it arrived
let drawn = {}; // what is on screen, so each part only redraws when it changes

const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

/** Runs `draw` only when `key` differs from last time. */
function once(name, key, draw) {
  const json = JSON.stringify(key);
  if (drawn[name] === json) return;
  drawn[name] = json;
  draw();
}

function chordNodes(symbol) {
  const { root, rest } = splitSymbol(symbol);
  return rest ? [root, el('span', { className: 'quality', textContent: rest })] : [root];
}

// Server updates

function takePosition(position) {
  song.position = position;
  if (position.bpm) bpm = position.bpm;
  heard = { tick: position.tick, at: performance.now() };
}

const events = new EventSource('/api/events');
events.onopen = () => { connected = true; };
events.onerror = () => { connected = false; };
events.addEventListener('library', (e) => { library = JSON.parse(e.data); });
events.addEventListener('song', (e) => {
  song = JSON.parse(e.data);
  takePosition(song.position);
});
events.addEventListener('position', (e) => takePosition(JSON.parse(e.data)));

async function send(route, body) {
  try {
    const res = await fetch(route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    problem = res.ok ? '' : (await res.json()).error;
  } catch {
    problem = "Couldn't reach the sequencer. Check that it's running.";
  }
}

// Where we are in the song

function tickNow() {
  const { current, position } = song;
  if (!current || heard.tick === null) return null;
  let tick = heard.tick;
  if (position.running && bpm) {
    // Run on between updates, but never more than a beat past the last one.
    const beats = ((performance.now() - heard.at) / 60000) * bpm;
    tick += Math.min(beats, 1) * TICKS_PER_BEAT;
  }
  if (tick < current.length) return tick;
  return current.loop ? tick % current.length : current.length;
}

/** The chord at a tick and the next different one, looking round the loop if there is one. */
function chordsAt(view, tick) {
  const all = view.sections.flatMap((s) => s.chords);
  let index = all.findLastIndex((c) => c.start <= tick);
  // A section without its own first chord keeps showing nothing rather than the last section's chord.
  const section = view.sections.find((s) => tick >= s.start && tick < s.start + s.length);
  const now = index >= 0 && section && all[index].start >= section.start ? all[index] : null;
  for (let i = 1; i <= all.length; i++) {
    const wrapped = index + i >= all.length;
    if (wrapped && !view.loop) break;
    const chord = all[(index + i) % all.length];
    if (chord.symbol === now?.symbol) continue;
    return { now, next: chord, wait: chord.start - tick + (wrapped ? view.length : 0) };
  }
  return { now, next: null, wait: 0 };
}

// Drawing

function drawKeyboard() {
  const octaves = window.innerWidth < 760 ? 1 : 2;
  once('keys', octaves, () => {
    const keys = el('div', { className: 'keys' });
    const whites = octaves * 7;
    let white = 0;
    for (let i = 0; i < octaves * 12; i++) {
      const black = [1, 3, 6, 8, 10].includes(i % 12);
      const key = el('div', { className: `key ${black ? 'black' : 'white'}` }, el('span'));
      key.dataset.pitch = i % 12;
      const width = 100 / whites;
      key.style.width = `${black ? width * 0.62 : width}%`;
      key.style.left = `${black ? white * width - width * 0.31 : white * width}%`;
      if (!black) white++;
      keys.append(key);
    }
    $('keyboard').replaceChildren(keys);
    delete drawn.tones;
  });
}

function drawTones(chord, next, key) {
  once('tones', [chord, next, key], () => {
    const now = chord && parseChord(chord);
    const soon = next && parseChord(next);
    const scale = parseKey(key);
    const flats = scale ? scale.flats : /^[A-G]b|^[CFG]m|^F/.test(chord ?? '');
    for (const node of document.querySelectorAll('.key')) {
      const pitch = Number(node.dataset.pitch);
      node.classList.toggle('tone', Boolean(now?.tones.includes(pitch)));
      node.classList.toggle('root', now?.bass === pitch);
      node.classList.toggle('scale', Boolean(scale?.scale.includes(pitch)));
      node.classList.toggle('soon', Boolean(soon?.tones.includes(pitch)));
      node.firstChild.textContent = noteName(pitch, flats);
    }
    const names = now?.tones.map((t) => noteName(t, flats)).join(', ');
    $('keyboard').setAttribute('aria-label', names ? `Notes in this chord: ${names}` : 'Keyboard');
  });
}

function drawChart(view, sectionIndex, bar) {
  const count = view.sections.length;
  const following = sectionIndex + 1 < count ? sectionIndex + 1 : view.loop ? 0 : -1;
  const shown = [sectionIndex, following].filter((i, n, list) => i >= 0 && list.indexOf(i) === n);
  once('chart', [view, shown], () => {
    $('chart').replaceChildren(...shown.map((index, n) => {
      const section = view.sections[index];
      const bars = el('ol', { className: 'bars' });
      for (let b = 0; b < Math.min(Math.ceil(section.length / view.ticksPerBar), 64); b++) {
        const from = section.start + b * view.ticksPerBar;
        const chords = section.chords.filter((c) => c.start >= from && c.start < from + view.ticksPerBar);
        bars.append(el('li', {}, ...chords.map((c) => {
          const { root, rest } = splitSymbol(c.symbol);
          return el('span', { textContent: root + rest });
        })));
      }
      const title = el('h2', { textContent: n === 0 ? section.name : `Then ${section.name}` });
      return el('section', { className: n === 0 ? 'current' : '' }, title, bars);
    }));
    delete drawn.chartBar;
  });
  once('chartBar', bar, () => {
    document.querySelectorAll('#chart .current li').forEach((li, i) => li.classList.toggle('on', i === bar));
  });
}

const channelOf = (instrument) => song.channels.find((c) => c.instrument === instrument)?.channel;
const channelText = (instrument) => (channelOf(instrument) ? `ch ${channelOf(instrument)}` : '');
// The same order everywhere, so scenes are easy to compare.
const byChannel = (a, b) => (channelOf(a) ?? 99) - (channelOf(b) ?? 99);

/** A part's notes, higher pitches nearer the top, with a line at each bar. */
function drawNotes({ notes }, { length, bars }) {
  const pitches = notes.map(([, , pitch]) => pitch);
  const [low, high] = [Math.min(...pitches), Math.max(...pitches)];
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', `0 0 ${length} 100`);
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');
  svg.style.setProperty('--bars', bars);
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', notes.map(([start, ticks, pitch]) => {
    const y = high === low ? 42 : ((high - pitch) / (high - low)) * 84;
    return `M${start} ${y}h${Math.max(ticks - length / 400, length / 400)}v16H${start}z`;
  }).join(''));
  svg.append(path);
  return svg;
}

function drawLibrary() {
  const entry = (item) => {
    const choose = el('button', {
      type: 'button',
      textContent: item.name,
      onclick: () => {
        $('library').hidePopover();
        send('/api/cue', { targetType: item.targetType, targetId: item.targetId });
      }
    });
    choose.dataset.id = item.targetId;
    const size = `${item.bars} ${item.bars === 1 ? 'bar' : 'bars'}`;
    const about = el('div', { className: 'about' }, el('h3', {}, choose), el('p', { textContent: item.key ? `${size} in ${item.key}` : size }));
    if (item.chords?.length) {
      about.append(el('p', { className: 'chords' }, ...item.chords.flatMap((symbol) => {
        const { root, rest } = splitSymbol(symbol);
        return [el('span', { textContent: root + rest }), ' '];
      })));
    }
    const parts = el('ul', { className: 'contents' });
    if (item.steps) {
      const steps = item.steps.map((s) => (s.repetitions > 1 ? `${s.name} ×${s.repetitions}` : s.name));
      about.append(el('p', { textContent: steps.join(', then ') }));
      parts.append(...[...item.instruments].sort(byChannel).map((i) => el('li', {}, partLabel(i))));
    } else {
      parts.classList.add('lanes');
      parts.append(...[...item.parts].sort((a, b) => byChannel(a.instrument, b.instrument)).map((part) => el('li', {}, partLabel(part.instrument), drawNotes(part, item))));
    }
    if (!parts.childElementCount) parts.append(el('li', { textContent: 'No loops in this yet' }));
    return el('li', { className: 'item' }, about, parts);
  };
  const partLabel = (instrument) =>
    el('span', { className: 'part' }, el('span', { className: 'name', textContent: instrument }), ' ', el('span', { className: 'channel', textContent: channelText(instrument) }));
  const group = (title, type) => {
    const items = library.filter((i) => i.targetType === type);
    return items.length ? [el('h2', { textContent: title }), el('ul', { className: 'items' }, ...items.map(entry))] : [];
  };
  $('library').replaceChildren(...group('Arrangements', 'arrangement'), ...group('Scenes', 'scene'));
}

function takeMessage(tick) {
  const { take } = song;
  if (!take) return '';
  const { length, ticksPerBar } = take.song;
  const title = take.song.title + (take.solo.length ? `, ${new Intl.ListFormat('en').format(take.solo)} only` : '');
  const bars = Math.ceil(length / ticksPerBar);
  if (take.stage === 'analysing') return `Recorded ${title}. Claude is listening back.`;
  if (!song.position.running) return `About to record ${title}`;
  return `Recording ${title}, bar ${Math.min(Math.floor(tick / ticksPerBar) + 1, bars)} of ${bars}`;
}

const waitingForDaw = () => song.clock === 'daw' && !song.dawRunning && !song.position?.running;

function statusMessage() {
  if (!connected) return 'Reconnecting to the sequencer';
  if (problem) return problem;
  if (song.next) return `${song.next.title} starts at the next bar`;
  if (waitingForDaw() && !song.take) return 'Press play in your DAW to start. In Ableton, EXT must be off.';
  return '';
}

function draw() {
  requestAnimationFrame(draw);
  // Just before recording, show how the part coming up begins.
  const view = song.current ?? song.take?.song ?? song.next;
  const running = Boolean(song.position?.running);
  const recording = Boolean(song.take) && song.take.stage === 'recording';

  once('message', statusMessage(), () => { $('message').textContent = statusMessage(); });
  once('clock', [song.clock, recording], () => {
    for (const input of document.querySelectorAll('#clock input')) input.checked = input.value === song.clock;
    $('clock').disabled = recording;
  });
  once('tempo', [bpm, recording, song.clock], () => {
    if (document.activeElement !== $('tempo')) $('tempo').value = bpm ?? '';
    $('tempo').disabled = recording || song.clock === 'daw'; // then the DAW sets it
  });

  const selected = song.next ?? song.current ?? (recording ? song.take.song : null);
  once('picker', [library, recording, running, waitingForDaw(), selected?.targetType, selected?.targetId, selected?.title], () => {
    $('picker').textContent = selected ? selected.title : library.length ? 'Choose something to play' : 'Nothing to play yet';
    $('picker').disabled = recording || library.length === 0;
    if ($('picker').disabled) $('library').hidePopover();
    $('play').disabled = !recording && (!selected || waitingForDaw());
    $('play').textContent = recording ? 'Cancel recording' : running ? 'Stop' : 'Play';
  });
  once('library', [library, song.channels.map((c) => [c.instrument, c.channel])], drawLibrary);
  once('selected', [drawn.library, selected?.targetId], () => {
    for (const button of $('library').querySelectorAll('button')) {
      if (button.dataset.id === selected?.targetId) button.setAttribute('aria-current', 'true');
      else button.removeAttribute('aria-current');
    }
  });
  once('parts', [view?.instruments, song.channels], () => {
    const parts = song.channels.filter((c) => view?.instruments.includes(c.instrument));
    // Keep the buttons themselves, so keyboard focus survives a toggle.
    const existing = new Map([...$('parts').children].map((b) => [b.dataset.instrument, b]));
    const buttons = parts.map(({ instrument, channel, muted }) => {
      const button = existing.get(instrument) ?? el('button', {
        type: 'button',
        onclick: () => send('/api/mute', { instrument, muted: button.getAttribute('aria-pressed') === 'true' })
      });
      button.dataset.instrument = instrument;
      button.replaceChildren(el('span', { className: 'name', textContent: instrument }), ' ', el('span', { className: 'channel', textContent: `ch ${channel}` }));
      button.setAttribute('aria-pressed', String(!muted));
      return button;
    });
    if (buttons.length !== existing.size || buttons.some((b, i) => $('parts').children[i] !== b)) $('parts').replaceChildren(...buttons);
    $('parts-label').hidden = parts.length === 0;
    const others = song.channels.filter((c) => !parts.includes(c)).map((c) => `${c.instrument} ch ${c.channel}`);
    $('other-channels').textContent = others.length ? `${parts.length ? 'Not in this song' : 'MIDI channels'}: ${others.join(', ')}` : '';
    document.querySelector('footer').hidden = song.channels.length === 0;
  });
  drawKeyboard();

  const tick = tickNow();
  once('take', [song.take?.stage ?? null, connected && takeMessage(tick)], () => {
    $('take').hidden = !song.take || !connected;
    $('take').dataset.stage = song.take?.stage ?? '';
    $('take').textContent = takeMessage(tick);
    document.title = song.take?.stage === 'recording' ? '🔴 Recording' : 'Jam along';
  });
  const sectionIndex = view ? Math.max(0, view.sections.findLastIndex((s) => s.start <= (tick ?? 0))) : -1;
  const section = view?.sections[sectionIndex];
  $('where').hidden = $('beats').hidden = $('chart').hidden = !section;
  if (!section) {
    once('chord', 'empty', () => {
      $('chord').className = 'message';
      $('chord').textContent = library.length ? 'Choose a song above, then press Play.' : 'Ask Claude to write a loop, and it will show up here.';
    });
    $('coming').hidden = true;
    drawTones(null, null, null);
    document.body.dataset.ground = 0;
    return;
  }

  // Each section name keeps its own ground color.
  const names = [...new Set(view.sections.map((s) => s.name))];
  document.body.dataset.ground = names.indexOf(section.name) % GROUNDS;

  const at = tick ?? 0;
  const bar = Math.floor((at - section.start) / view.ticksPerBar);
  const bars = Math.ceil(section.length / view.ticksPerBar);
  const ticksPerPulse = view.ticksPerBar / view.beatsPerBar;
  const pulse = Math.floor(((at - section.start) % view.ticksPerBar) / ticksPerPulse);
  once('where', [section.name, bar, bars], () => {
    $('section').textContent = section.name;
    $('bar').textContent = `bar ${Math.min(bar + 1, bars)} of ${bars}`;
  });
  once('beats', [view.beatsPerBar, running && tick !== null ? pulse : -1], () => {
    if ($('beats').childElementCount !== view.beatsPerBar) {
      $('beats').replaceChildren(...Array.from({ length: view.beatsPerBar }, () => el('span')));
    }
    [...$('beats').children].forEach((beat, i) => beat.classList.toggle('on', running && tick !== null && i === pulse));
  });

  const { now, next, wait } = chordsAt(view, at);
  once('chord', now?.symbol ?? null, () => {
    $('chord').className = now ? '' : 'message';
    $('chord').replaceChildren(...(now ? chordNodes(now.symbol) : ['No chords saved for this section. Ask Claude to add them.']));
  });
  const beatsLeft = Math.max(1, Math.ceil(wait / ticksPerPulse));
  $('coming').hidden = !next;
  once('next', next?.symbol ?? null, () => { $('next-chord').replaceChildren(...(next ? chordNodes(next.symbol) : [])); });
  once('countdown', beatsLeft, () => { $('countdown').textContent = `in ${beatsLeft} ${beatsLeft === 1 ? 'beat' : 'beats'}`; });

  drawTones(now?.symbol ?? null, next && running && beatsLeft === 1 ? next.symbol : null, section.key ?? null);
  drawChart(view, sectionIndex, tick === null ? -1 : bar);
  keepAwake(running);
}

// Keep the screen on while playing, where the browser allows it.
let wakeLock = null;
async function keepAwake(wanted) {
  if (wanted === Boolean(wakeLock) || !navigator.wakeLock || document.hidden) return;
  if (!wanted) {
    wakeLock.release?.();
    wakeLock = null;
    return;
  }
  wakeLock = {}; // claimed, so the next frame doesn't ask again
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch {
    // Not allowed here; the screen follows its normal settings.
  }
}

$('library').addEventListener('beforetoggle', () => {
  const { bottom } = $('picker').getBoundingClientRect();
  $('library').style.setProperty('--top', `${Math.max(0, bottom) + 8}px`);
});
$('library').addEventListener('toggle', (e) => {
  if (e.newState === 'open') $('library').querySelector('[aria-current]')?.closest('li').scrollIntoView({ block: 'nearest' });
});

const togglePlay = () => send(song.position?.running || song.take?.stage === 'recording' ? '/api/stop' : '/api/start', {});
$('play').addEventListener('click', togglePlay);
document.addEventListener('keydown', (e) => {
  // Space plays and stops, unless it is already doing something to the focused control.
  if (e.code !== 'Space' || e.repeat || e.target.closest('button, input:not([type="radio"])') || $('play').disabled) return;
  e.preventDefault();
  togglePlay();
});

$('clock').addEventListener('change', async (e) => {
  await send('/api/clock', { source: e.target.value });
  delete drawn.clock; // put it back if that was refused
});

$('tempo').addEventListener('change', () => {
  const value = $('tempo').valueAsNumber;
  if ($('tempo').checkValidity() && value) send('/api/tempo', { bpm: value });
  else $('tempo').value = bpm;
});
$('tempo').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });
$('tempo').addEventListener('blur', () => { delete drawn.tempo; });

draw();
