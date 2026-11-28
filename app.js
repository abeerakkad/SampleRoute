import { makeController, activeStates } from './controller.js';

const $ = id => document.getElementById(id);
const roomName = room => room ? `Room ${room}` : '—';
const labels = {
  dispatching: 'Awaiting robot',
  moving: 'In transit',
  blocked: 'Obstacle stop',
  awaitingReceipt: 'Awaiting receipt',
  arrived: 'Arrived',
  fault: 'Check robot',
  closed: 'Closed',
};

const storageKey = 'sampleroute-trips';
const encoder = new TextEncoder();
const supportsUSB = 'serial' in navigator;
let writer;
let usbBusy = false;
let sending = false;
let usbError = '';
let roomPage = null;
let saved = [];

try {
  const data = JSON.parse(localStorage.getItem(storageKey) || '[]');
  if (Array.isArray(data)) saved = data;
} catch {
  // Start with an empty history if the saved data cannot be read.
}

async function send(line) {
  if (!writer) throw Error('USB is disconnected.');
  await writer.write(encoder.encode(line + '\n'));
}

const controller = makeController(send, saved, history => {
  try {
    localStorage.setItem(storageKey, JSON.stringify(history.slice(0, 30)));
  } catch {
    // History remains available in this tab.
  }
});

function navigate() {
  const hash = location.hash.slice(1);
  roomPage = hash === 'room1' ? 1 : hash === 'room2' ? 2 : null;
  const page = roomPage ? hash : 'control';

  for (const link of document.querySelectorAll('[data-page]')) {
    if (link.dataset.page === page) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }

  const title = roomPage ? roomName(roomPage) : 'Robot control';
  $('title').textContent = title;
  document.title = `${title} · SampleRoute`;
  $('context').textContent = roomPage === 1 ? 'COLLECTION STATION' :
    roomPage === 2 ? 'LABORATORY STATION' : 'TRANSPORT WORKSPACE';
  $('subtitle').textContent = roomPage ?
    'Follow the robot, select a destination, or confirm sample receipt here.' :
    'Send the sample transport robot to a room and follow its progress.';
  render();
}

function render() {
  const { online, room, trip, history } = controller.snapshot();
  const state = trip?.state;
  const active = activeStates.includes(state);
  const waiting = state === 'awaitingReceipt';
  const hasSample = Boolean($('sample').value.trim());
  const status = labels[state] ?? (online ? 'Ready' : 'Robot offline');
  const alert = state === 'blocked' || state === 'fault';

  $('connection').dataset.online = online;
  $('connectionText').textContent = online ? 'Robot connected' : 'Robot offline';
  for (const id of ['mapStatus', 'tripStatus']) {
    if ($(id).textContent !== status) $(id).textContent = status;
    $(id).dataset.alert = alert;
  }

  $('floor').dataset.room = room ?? (active ? 'route' : 'unknown');
  $('floor').dataset.blocked = state === 'blocked';
  $('location').textContent = active ? 'On route' : room ? roomName(room) : 'Unknown';
  $('target').textContent = roomName(trip?.to);
  $('sampleValue').textContent = trip?.sample || '—';
  $('tripId').textContent = trip?.id || '—';

  $('usb').hidden = Boolean(writer);
  $('usb').disabled = !supportsUSB || usbBusy;
  $('loadLabel').hidden = !hasSample;
  $('loaded').required = hasSample;
  $('locate').hidden = !online || Boolean(room) || active || waiting;
  const canSend = online && room && !active && !waiting && state !== 'fault' &&
    !sending && (!hasSample || $('loaded').checked);
  for (const to of [1, 2]) $('go' + to).disabled = !canSend || room === to;

  if (!online) {
    $('hint').textContent = usbError || (!supportsUSB ?
      'Open this page in Chrome on the computer connected to the Arduino.' :
      writer ? 'Waiting for a response from the Arduino firmware.' :
        'Connect Arduino via USB to enable destination controls.');
  } else if (waiting) {
    $('hint').textContent = 'Confirm sample receipt before the next trip.';
  } else if (active) {
    $('hint').textContent = 'Follow the current trip below.';
  } else {
    $('hint').textContent = room ? `Robot is in ${roomName(room)}. Select the other room.` :
      'Verify the robot’s starting room below.';
  }

  $('receipt').hidden = !waiting || trip.to !== roomPage;
  const link = $('receiptLink');
  link.hidden = !waiting || trip.to === roomPage;
  if (!link.hidden) {
    link.href = '#room' + trip.to;
    link.textContent = `Open ${roomName(trip.to)} to confirm receipt`;
  }

  $('events').replaceChildren();
  const messages = trip?.events.map(entry =>
    `${new Date(entry.time).toLocaleTimeString()} · ${entry.message}`
  ) ?? ['Events appear here once a trip starts.'];

  for (const message of messages) {
    const item = document.createElement('li');
    item.textContent = message;
    $('events').append(item);
  }

  $('history').hidden = history.length === 0;
  $('historyRows').replaceChildren();
  for (const entry of history) {
    const row = $('historyRows').insertRow();
    const values = [
      entry.id, `${roomName(entry.from)} → ${roomName(entry.to)}`,
      entry.sample || '—', 'Robot', labels[entry.state],
    ];
    for (const value of values) row.insertCell().textContent = value;
  }
}

async function connect() {
  if (!supportsUSB || usbBusy) return;
  usbBusy = true;
  usbError = '';
  render();

  let port;
  let reader;
  try {
    port = await navigator.serial.requestPort();
    await port.open({ baudRate: 115200 });
    reader = port.readable.getReader();
    writer = port.writable.getWriter();
    render();

    const decoder = new TextDecoder();
    let line = '';
    let overflow = false;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      for (const character of decoder.decode(value, { stream: true })) {
        if (character === '\n') {
          if (!overflow) controller.event(line.trim());
          line = '';
          overflow = false;
        } else if (line.length < 128) {
          line += character;
        } else {
          overflow = true;
        }
      }
      render();
    }
  } catch (error) {
    if (error.name !== 'NotFoundError') {
      usbError = 'USB connection interrupted. Check the cable and close Arduino Serial Monitor.';
    }
  } finally {
    reader?.releaseLock();
    writer?.releaseLock();
    writer = undefined;
    controller.disconnect();
    if (port?.readable || port?.writable) {
      try { await port.close(); } catch {}
    }
    usbBusy = false;
    render();
  }
}

function form(id, action) {
  $(id).addEventListener('submit', async event => {
    event.preventDefault();
    if (sending) return;
    sending = true;
    $('error').textContent = '';
    try {
      await action(event);
      event.target.reset();
    } catch (error) {
      $('error').textContent = error.message;
    } finally {
      sending = false;
      render();
    }
  });
}

form('dispatch', event => controller.dispatch(
  Number(event.submitter?.value), $('sample').value.trim(), $('loaded').checked
));
form('locate', event => controller.locate(
  Number($('startRoom').value), event.target.querySelector('input').checked
));
form('receipt', event => controller.confirm(
  roomPage, event.target.querySelector('input').checked
));

$('usb').addEventListener('click', connect);
$('sample').addEventListener('input', render);
$('loaded').addEventListener('change', render);
window.addEventListener('hashchange', navigate);
navigate();

let pingPending = false;
setInterval(async () => {
  controller.tick();
  render();
  if (!writer || pingPending) return;

  pingPending = true;
  try {
    await send('PING');
  } catch {
    controller.disconnect();
    render();
  } finally {
    pingPending = false;
  }
}, 1000);