import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { test } from 'node:test';
import { VieraEvents } from '../dist/events.js';
import { FakeTv } from './fakeTv.js';

async function start(t, setup = {}, options = {}) {
  const fake = Object.assign(await new FakeTv().listen(), setup);
  const events = new VieraEvents({ host: '127.0.0.1', port: fake.port, eventTimeout: 200, ...options });
  t.after(async () => {
    await events.stop();
    await fake.close().catch(() => undefined);
  });
  return { fake, events };
}

test('knows the full state after starting', async t => {
  const { events } = await start(t);
  await events.start();
  if (events.state.volume === undefined) {
    await once(events, 'state');
  }
  assert.deepEqual(events.state, { on: true, volume: 30, mute: false });
});

test('follows changes, and says which part changed', async t => {
  const { fake, events } = await start(t);
  await events.start();
  await new Promise(resolve => setTimeout(resolve, 50));
  const changes = [];
  events.on('state', (_state, changed) => changes.push({ ...changed }));
  await fake.setVolume(18);
  await fake.setApp('');
  await fake.setScreen(false);
  assert.deepEqual(changes, [{ volume: 18 }, { app: '' }, { on: false }]);
});

test('trusts the app report only once it has changed', async t => {
  const { fake, events } = await start(t);
  await events.start();
  await events.refresh();
  assert.equal(events.state.app, undefined);
  await fake.setApp('0070000200170001:YouTube');
  assert.equal(events.state.app, '0070000200170001');
  await fake.setApp('0010000200000001:Netflix');
  assert.equal(events.state.app, '0010000200000001');
});

test('leaves one subscription per service however often it refreshes', async t => {
  const { fake, events } = await start(t);
  await events.start();
  await events.refresh();
  await events.refresh();
  assert.deepEqual([...fake.subscriptions.values()].map(item => item.service).sort(), ['dmr', 'nrc']);
  await events.stop();
  assert.equal(fake.subscriptions.size, 0);
});

test('repairs an event that never arrived', async t => {
  const { fake, events } = await start(t);
  await events.start();
  fake.on = false;
  assert.equal(events.state.on, true);
  await events.refresh();
  assert.equal(events.state.on, false);
});

test('allows one missed check before calling the TV off', async t => {
  const { fake, events } = await start(t);
  await events.start();
  await fake.close();
  await events.refresh();
  assert.equal(events.state.on, true);
  await events.refresh();
  assert.equal(events.state.on, false);
});

test('takes a TV in standby as off at once', async t => {
  const { fake, events } = await start(t);
  await events.start();
  fake.asleep = true;
  await events.refresh();
  assert.equal(events.state.on, false);
});

test('recovers when the TV comes back', async t => {
  const { fake, events } = await start(t);
  const { port } = fake;
  await fake.close();
  await events.start();
  assert.equal(events.state.on, false);
  await fake.listen(port);
  await events.refresh();
  assert.equal(events.state.on, true);
});

test('says so when the TV answers but its events are blocked', async t => {
  const { events } = await start(t, { eventsBlocked: true });
  const silent = once(events, 'silent');
  await events.start();
  await silent;
  assert.equal(events.state.on, undefined);
});

test('still follows power when volume events are unavailable', async t => {
  const { events } = await start(t, { dmrEvents: false });
  await events.start();
  assert.equal(events.state.on, true);
});

test('ignores anything that isn\'t an event', async t => {
  const { fake, events } = await start(t);
  await events.start();
  const { callback } = [...fake.subscriptions.values()].find(item => item.service === 'nrc');
  for (const [method, path] of [['POST', ''], ['NOTIFY', 'x']]) {
    await new Promise((resolve, reject) => {
      const req = http.request(callback + path, { method }, res => res.resume().on('end', resolve));
      req.on('error', reject);
      req.end('<X_ScreenState>off</X_ScreenState>');
    });
  }
  assert.equal(events.state.on, true);
});
