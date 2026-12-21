import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decrypt, encrypt, pairingKeys, sessionKeys } from '../dist/crypto.js';
import { VieraClient, VieraError } from '../dist/vieraClient.js';
import { FakeTv } from './fakeTv.js';

async function tv(t, setup = {}) {
  const fake = Object.assign(await new FakeTv().listen(), setup);
  t.after(() => fake.close());
  return fake;
}

const connect = (fake, credentials = fake.credentials) => new VieraClient('127.0.0.1', credentials, fake.port);

test('derives session and pairing keys in the byte order the TV uses', () => {
  const block = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex').toString('base64');
  const session = sessionKeys(block);
  // Expected values come from the reference Python algorithm.
  assert.equal(session.key.toString('hex'), '02030001060704050a0b08090e0f0c0d');
  const pairing = pairingKeys(block);
  assert.equal(pairing.key.toString('hex'), 'fcfdfefff8f9fafbf4f5f6f7f0f1f2f3');
  assert.equal(pairing.hmacKey.toString('hex'), '17ca5ac3b68da3ee44298788103bdc42a748a7ddaa9f7dff80c6abf52a403459');
});

test('round-trips text of every length around the block size', () => {
  const keys = sessionKeys(Buffer.alloc(16, 7).toString('base64'));
  for (let length = 1; length <= 48; length++) {
    const text = 'é'.repeat(length % 5) + 'x'.repeat(length);
    assert.equal(decrypt(encrypt(text, keys), keys), text);
  }
});

test('reads what the TV is', async t => {
  const info = await connect(await tv(t), undefined).getInfo();
  assert.deepEqual(info, {
    id: '02AABBCCDDEE', name: '65GZ2000_Series', manufacturer: 'Panasonic', model: 'TH-65GZ2000U', mac: '02:AA:BB:CC:DD:EE', encrypted: true,
  });
});

test('pairs with a PIN and can then control the TV', async t => {
  const fake = await tv(t);
  const client = connect(fake, undefined);
  const credentials = await client.authorize('4821', await client.requestPin('Homebridge'));
  assert.deepEqual(credentials, fake.credentials);
  await connect(fake, credentials).sendKey('HDMI1');
  assert.deepEqual(fake.keys, ['NRC_HDMI1-ONOFF']);
});

test('reports a wrong PIN as error 600', async t => {
  const client = connect(await tv(t), undefined);
  const challenge = await client.requestPin('Homebridge');
  await assert.rejects(client.authorize('0000', challenge), error => error instanceof VieraError && error.code === 600);
});

test('lists and opens apps', async t => {
  const fake = await tv(t);
  const client = connect(fake);
  assert.deepEqual(await client.getApps(), [{ id: '0010000200000001', name: 'Netflix' }, { id: '0070000200170001', name: 'YouTube' }]);
  await client.launchApp('0070000200170001');
  assert.deepEqual(fake.launched, ['product_id=0070000200170001']);
});

test('opens a new session when the TV drops the old one, and sends the key once', async t => {
  const fake = await tv(t);
  const client = connect(fake);
  await client.sendKey('UP');
  fake.dropSession();
  await client.sendKey('DOWN');
  assert.deepEqual(fake.keys, ['NRC_UP-ONOFF', 'NRC_DOWN-ONOFF']);
  assert.equal(fake.sessionsOpened, 2);
});

test('keeps fast key presses in order within one session', async t => {
  const fake = await tv(t);
  const client = connect(fake);
  await Promise.all(Array.from({ length: 12 }, (_, i) => client.sendKey(`D${i}`)));
  assert.deepEqual(fake.keys, Array.from({ length: 12 }, (_, i) => `NRC_D${i}-ONOFF`));
  assert.equal(fake.sessionsOpened, 1);
});

test('keeps working after a command fails', async t => {
  const fake = await tv(t);
  const client = connect(fake, { appId: 'wrong', encKey: fake.credentials.encKey });
  await assert.rejects(client.sendKey('UP'), VieraError);
  await assert.rejects(client.sendKey('UP'), VieraError);
  await client.setVolume(12);
  assert.equal(await client.getVolume(), 12);
});

test('controls an older TV without encryption', async t => {
  const fake = await tv(t, { encrypted: false });
  const client = connect(fake, undefined);
  assert.equal((await client.getInfo()).encrypted, false);
  await client.sendKey('MUTE');
  assert.deepEqual(fake.keys, ['NRC_MUTE-ONOFF']);
});
