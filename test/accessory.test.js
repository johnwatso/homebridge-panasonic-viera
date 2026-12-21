import { Accessory, Characteristic, HAPStatus, HapStatusError, Service, uuid } from '@homebridge/hap-nodejs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readConfig } from '../dist/config.js';
import { VieraEvents } from '../dist/events.js';
import { displayOrder, TvAccessory } from '../dist/tvAccessory.js';
import { VieraClient } from '../dist/vieraClient.js';
import { FakeTv } from './fakeTv.js';

const APPS = [{ id: '0010000200000001', name: 'Netflix' }, { id: '0070000200170001', name: 'YouTube' }];

async function start(t, { tv = {}, config = {}, record = {} } = {}) {
  const fake = Object.assign(await new FakeTv().listen(), tv);
  const logs = [];
  const log = Object.fromEntries(['debug', 'info', 'warn', 'error'].map(level => [level, text => logs.push([level, text])]));
  const [settings] = readConfig({ tvs: [{ ip: '127.0.0.1', port: fake.port, apps: ['netflix', 'YouTube'], ...config }] }, assert.fail);
  const full = {
    host: '127.0.0.1', apps: APPS, inputs: {}, appIdentifiers: {}, info: await new VieraClient('127.0.0.1', undefined, fake.port).getInfo(), ...record,
  };
  const client = new VieraClient('127.0.0.1', fake.credentials, fake.port);
  const events = new VieraEvents({ host: '127.0.0.1', port: fake.port, eventTimeout: 200 });
  const accessory = new Accessory('Lounge TV', uuid.generate('test'));
  let saves = 0;
  new TvAccessory(
    { hap: { Service, Characteristic, HAPStatus, HapStatusError } }, log, accessory, settings, full, client, events, () => saves++,
    { screen: 400, wake: 600, retry: 50, settle: 10 },
  );
  await events.start();
  await new Promise(resolve => setTimeout(resolve, 50));
  t.after(async () => {
    await events.stop();
    await fake.close().catch(() => undefined);
  });
  const service = key => accessory.services.find(item => item.subtype === key);
  return {
    fake, events, record: full, accessory, service, errors: () => logs.filter(([level]) => level === 'error').map(([, text]) => text), logs,
    saves: () => saves,
    get: (key, type) => service(key).getCharacteristic(type).value,
    set: (key, type, value) => service(key).getCharacteristic(type).handleSetRequest(value),
  };
}

test('shows the TV\'s state in HomeKit, and follows it', async t => {
  const home = await start(t);
  assert.equal(home.get('television', Characteristic.Active), 1);
  assert.equal(home.get('television', Characteristic.ActiveIdentifier), 0);
  assert.equal(home.get('speaker', Characteristic.Volume), 30);
  await home.fake.setVolume(22);
  await home.fake.setScreen(false);
  assert.equal(home.get('speaker', Characteristic.Volume), 22);
  assert.equal(home.get('television', Characteristic.Active), 0);
});

test('sends the power toggle only when the state has to change', async t => {
  const home = await start(t);
  await home.set('television', Characteristic.Active, 1);
  assert.deepEqual(home.fake.keys, []);
  await home.set('television', Characteristic.Active, 0);
  assert.deepEqual(home.fake.keys, ['NRC_POWER-ONOFF']);
  assert.equal(home.fake.on, false);
  await home.set('television', Characteristic.Active, 0);
  assert.equal(home.fake.keys.length, 1);
});

test('presses power once when Home repeats the request', async t => {
  const home = await start(t, { tv: { on: false } });
  await Promise.all([1, 1, 1].map(value => home.set('television', Characteristic.Active, value)));
  assert.deepEqual(home.fake.keys, ['NRC_POWER-ONOFF']);
  assert.equal(home.get('television', Characteristic.Active), 1);
});

test('doesn\'t toggle a TV that changed state without telling', async t => {
  const home = await start(t);
  home.fake.on = false;
  await home.set('television', Characteristic.Active, 0);
  assert.deepEqual(home.fake.keys, []);
});

test('puts the tile back and reports it when the TV ignores the power key', async t => {
  const home = await start(t, { tv: { ignorePower: true } });
  await assert.rejects(home.set('television', Characteristic.Active, 0), status => status === HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  assert.equal(home.get('television', Characteristic.Active), 1);
  assert.match(home.errors()[0], /did not turn off/);
});

test('refuses to guess when the TV\'s state is unknown', async t => {
  const home = await start(t, { tv: { eventsBlocked: true } });
  await assert.rejects(home.set('television', Characteristic.Active, 0));
  assert.deepEqual(home.fake.keys, []);
  assert.equal(home.logs.filter(([, text]) => /status updates aren't arriving/.test(text)).length, 1);
});

test('turning off a TV that is gone succeeds without an error', async t => {
  const home = await start(t);
  await home.fake.close();
  await home.set('television', Characteristic.Active, 0);
  assert.equal(home.get('television', Characteristic.Active), 0);
  assert.deepEqual(home.errors(), []);
});

test('says when a sleeping TV doesn\'t wake', async t => {
  const home = await start(t, { config: { mac: '02:00:00:00:00:01' } });
  await home.fake.close();
  await home.set('television', Characteristic.Active, 0);
  await assert.rejects(home.set('television', Characteristic.Active, 1));
  assert.match(home.errors()[0], /Powered On by Apps/);
  assert.equal(home.get('television', Characteristic.Active), 0);
});

test('wakes a TV in standby, then presses power once', async t => {
  const home = await start(t, { tv: { on: false }, config: { mac: '02:00:00:00:00:01' } });
  home.fake.asleep = true;
  setTimeout(() => home.fake.asleep = false, 200);
  await home.set('television', Characteristic.Active, 1);
  assert.deepEqual(home.fake.keys, ['NRC_POWER-ONOFF']);
  assert.equal(home.get('television', Characteristic.Active), 1);
});

test('selects HDMI inputs, the tuner and apps', async t => {
  const home = await start(t, { config: { hdmiInputs: [{ number: 2, name: 'Apple TV' }], tuner: true } });
  for (const identifier of [2, 500, 1001]) {
    await home.set('television', Characteristic.ActiveIdentifier, identifier);
  }
  assert.deepEqual(home.fake.keys, ['NRC_HDMI2-ONOFF', 'NRC_TV-ONOFF']);
  assert.deepEqual(home.fake.launched, ['product_id=0070000200170001']);
});

test('a scene that sets the input and power together turns on first', async t => {
  const home = await start(t, { tv: { on: false } });
  await Promise.all([
    home.set('television', Characteristic.ActiveIdentifier, 3),
    home.set('television', Characteristic.Active, 1),
  ]);
  assert.deepEqual(home.fake.keys, ['NRC_POWER-ONOFF', 'NRC_HDMI3-ONOFF']);
});

test('keeps a chosen HDMI input when the volume changes, and drops an app that closed', async t => {
  const home = await start(t);
  await home.fake.setApp('0070000200170001:YouTube');
  assert.equal(home.get('television', Characteristic.ActiveIdentifier), 1001);
  await home.fake.setApp('');
  assert.equal(home.get('television', Characteristic.ActiveIdentifier), 0);
  await home.set('television', Characteristic.ActiveIdentifier, 1);
  await home.fake.setVolume(5);
  assert.equal(home.get('television', Characteristic.ActiveIdentifier), 1);
});

test('a TV that always names the same app doesn\'t override the chosen input', async t => {
  const home = await start(t);
  await home.set('television', Characteristic.ActiveIdentifier, 2);
  await home.set('television', Characteristic.Active, 0);
  await home.set('television', Characteristic.Active, 1);
  await home.events.refresh();
  assert.equal(home.get('television', Characteristic.ActiveIdentifier), 2);
});

test('remembers names and visibility changed in Home', async t => {
  const home = await start(t);
  await home.set('hdmi-1', Characteristic.ConfiguredName, 'Switch');
  await home.set('hdmi-4', Characteristic.TargetVisibilityState, 1);
  assert.deepEqual(home.record.inputs['hdmi-1'], { name: 'Switch' });
  assert.deepEqual(home.record.inputs['hdmi-4'], { hidden: true });
  const again = await start(t, { record: { inputs: home.record.inputs } });
  assert.equal(again.get('hdmi-1', Characteristic.ConfiguredName), 'Switch');
  assert.equal(again.get('hdmi-4', Characteristic.CurrentVisibilityState), 1);
});

test('maps the Control Centre remote, with alternating pause and play', async t => {
  const home = await start(t);
  const { RemoteKey } = Characteristic;
  for (const key of [RemoteKey.ARROW_UP, RemoteKey.SELECT, RemoteKey.BACK, RemoteKey.PLAY_PAUSE, RemoteKey.PLAY_PAUSE, RemoteKey.INFORMATION]) {
    await home.set('television', RemoteKey, key);
  }
  await home.set('speaker', Characteristic.VolumeSelector, Characteristic.VolumeSelector.INCREMENT);
  assert.deepEqual(home.fake.keys.map(key => key.slice(4, -6)), ['UP', 'ENTER', 'RETURN', 'PAUSE', 'PLAY', 'HOME', 'VOLUP']);
});

test('keeps app identifiers stable when the app list changes', async t => {
  const home = await start(t, { config: { apps: ['YouTube', 'Netflix'] }, record: { appIdentifiers: { '0010000200000001': 1007 } } });
  assert.deepEqual(home.record.appIdentifiers, { '0010000200000001': 1007, '0070000200170001': 1008 });
});

test('orders inputs the way the config lists them', () => {
  assert.equal(Buffer.from(displayOrder([4, 1]), 'base64').toString('hex'), '01040400000000000104' + '01000000');
});
