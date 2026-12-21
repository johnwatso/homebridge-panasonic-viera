import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readConfig } from '../dist/config.js';
import { TvStore } from '../dist/store.js';

function store(t) {
  const folder = mkdtempSync(join(tmpdir(), 'viera-'));
  t.after(() => rmSync(folder, { recursive: true }));
  return new TvStore(folder);
}

const record = (id, host, encKey = 'old') => ({
  host, info: { id }, credentials: { appId: 'app', encKey }, apps: [], inputs: {}, appIdentifiers: {},
});

test('keeps the TV\'s key in a file only its owner can read', t => {
  const file = store(t).save(record('A', '10.0.0.1'));
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('saving preferences never brings back an old key', t => {
  const tvs = store(t);
  const inUse = record('A', '10.0.0.1');
  tvs.save(inUse);
  tvs.save(record('A', '10.0.0.1', 'new'));
  inUse.inputs['hdmi-1'] = { name: 'Switch' };
  tvs.savePreferences(inUse);
  const saved = tvs.find({ id: 'A' });
  assert.equal(saved.credentials.encKey, 'new');
  assert.deepEqual(saved.inputs, { 'hdmi-1': { name: 'Switch' } });
});

test('a new TV takes over an old TV\'s address', t => {
  const tvs = store(t);
  tvs.save(record('A', '10.0.0.1'));
  tvs.save(record('B', '10.0.0.1'));
  assert.equal(tvs.find({ host: '10.0.0.1' }).info.id, 'B');
  assert.equal(tvs.find({ id: 'A' }).host, '');
});

test('skips TVs and inputs it can\'t use, and fills in the rest', () => {
  const warnings = [];
  const tvs = readConfig({ tvs: [
    { ip: 'tv.local' }, { ip: '10.0.0.1' }, { ip: '10.0.0.1' },
    { ip: '10.0.0.2', hdmiInputs: [{ number: 1, name: 'Apple TV' }, { number: 9 }, { number: 1 }], refreshInterval: 1, infoButton: 'POWER' },
  ] }, message => warnings.push(message));
  assert.equal(warnings.length, 4);
  assert.deepEqual(tvs.map(tv => tv.ip), ['10.0.0.1', '10.0.0.2']);
  assert.equal(tvs[0].hdmiInputs.length, 4);
  assert.deepEqual(tvs[1].hdmiInputs, [{ number: 1, name: 'Apple TV' }]);
  assert.equal(tvs[1].refreshInterval, 10);
  assert.equal(tvs[1].infoButton, 'HOME');
});
