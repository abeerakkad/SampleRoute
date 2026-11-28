export const activeStates = ['dispatching', 'moving', 'blocked'];

export function makeController(send, history = [], save = () => {}) {
  let trip = history[0] ?? null;
  let room = trip?.state === 'awaitingReceipt' ? trip.to : null;
  let heartbeat = 0;
  let ackDeadline = 0;

  const active = () => activeStates.includes(trip?.state);
  const online = () => Date.now() - heartbeat < 4000;

  function record(state, message) {
    trip.state = state;
    trip.events.unshift({ time: Date.now(), message });
    save(history);
  }

  function fail(message) {
    room = null;
    record('fault', message);
  }

  function disconnect() {
    heartbeat = 0;
    room = null;
    if (active()) fail('Connection lost. Verify the robot’s location.');
  }

  if (active()) fail('The control page reopened during a trip. Verify the robot’s location.');

  async function dispatch(to, sample, loaded) {
    if (!online()) throw Error('Connect the robot first.');
    if (!room || room === to || ![1, 2].includes(to)) throw Error('Select the other room.');
    if (active() || ['awaitingReceipt', 'fault'].includes(trip?.state)) {
      throw Error('Finish or resolve the current trip first.');
    }
    if (!/^[A-Za-z0-9_-]{0,32}$/.test(sample)) {
      throw Error('Use up to 32 letters, numbers, hyphens or underscores.');
    }
    if (sample && !loaded) throw Error('Confirm that the sample is loaded.');

    const bytes = crypto.getRandomValues(new Uint8Array(4));
    const id = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase();

    trip = { id, from: room, to, sample, events: [] };
    history.unshift(trip);
    room = null;
    ackDeadline = Date.now() + 5000;
    record('dispatching', `Destination selected: Room ${to}.`);

    try {
      await send(`GO ${id} ${to}`);
    } catch (error) {
      if (trip.id === id && active()) fail('USB write failed. Verify the robot’s location.');
      throw error;
    }
  }

  function event(line) {
    if (line === 'PONG') {
      if (active() && !online()) fail('Connection changed during the trip. Verify the robot’s location.');
      heartbeat = Date.now();
      return;
    }

    const [type, id, destination] = line.split(/\s+/);
    if (!trip || id !== trip.id || !active()) return;
    if (!online()) return disconnect();
    if (type === 'FAULT') return fail('Robot reported a fault.');

    if (type === 'ACK' && trip.state === 'dispatching') {
      if (Date.now() > ackDeadline) return fail('The robot did not acknowledge the command in time.');
      record('moving', 'Robot accepted the route.');
    }
    if (type === 'BLOCKED' && trip.state === 'moving') {
      record('blocked', 'Robot stopped for an obstacle.');
    }
    if (type === 'RESUMED' && trip.state === 'blocked') {
      record('moving', 'Robot resumed travel.');
    }
    if (type === 'ARRIVED' && trip.state === 'moving') {
      if (destination !== String(trip.to)) return fail('Robot reported an unexpected room.');
      room = trip.to;
      record(trip.sample ? 'awaitingReceipt' : 'arrived', `Robot arrived at Room ${room}.`);
    }
  }

  function locate(location, checked) {
    if (!online() || !checked || ![1, 2].includes(location) || room ||
        active() || trip?.state === 'awaitingReceipt') {
      throw Error('Verify that the connected robot is stopped in the selected room.');
    }
    room = location;
    if (trip?.state === 'fault') record('closed', `Operator verified Room ${location}.`);
  }

  function confirm(destination, checked) {
    if (!checked || trip?.state !== 'awaitingReceipt' || trip.to !== destination) {
      throw Error('Confirm receipt from the destination page after arrival.');
    }
    record('arrived', `Room ${destination} confirmed sample receipt.`);
  }

  function tick() {
    if (!online()) disconnect();
    else if (trip?.state === 'dispatching' && Date.now() > ackDeadline) {
      fail('The robot did not acknowledge the command in time.');
    }
  }

  return {
    dispatch, event, locate, confirm, tick, disconnect,
    snapshot: () => ({ online: online(), room, trip, history: history.slice(1, 11) }),
  };
}