#!/usr/bin/env node
/* eslint-disable no-console */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { VieraEvents } from './events.js';
import { TvStore } from './store.js';
import { VieraClient, VieraError } from './vieraClient.js';

const USAGE = `Usage:
  viera-tv pair <ip>            Pair with a TV. It must be on, because it shows a PIN
  viera-tv status <ip>          Show what the TV reports
  viera-tv key <ip> <key>       Press a remote button, such as HDMI1, MUTE or HOME
  viera-tv app <ip> <name>      Open an app
  viera-tv watch <ip>           Print the TV's status updates until you press Control-C

Options:
  --storage <folder>            Homebridge's storage folder`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { storage: { type: 'string' }, port: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
});

const [command, host, argument] = positionals;
const port = values.port ? Number(values.port) : undefined;

function storagePath(): string {
  const candidates = [process.env.UIX_STORAGE_PATH, join(homedir(), '.homebridge'), '/var/lib/homebridge', '/homebridge'];
  const folder = values.storage ?? candidates.find(path => path && existsSync(path));
  if (!folder || !existsSync(folder)) {
    throw new Error('Homebridge\'s storage folder wasn\'t found. Give it with --storage');
  }
  return folder;
}

async function pair(): Promise<void> {
  const store = new TvStore(storagePath());
  const client = new VieraClient(host, undefined, port);
  const info = await client.getInfo();
  console.log(`Found ${info.model} (${info.name}) at ${host}`);
  const previous = store.find({ id: info.id });
  const record = { apps: [], inputs: {}, appIdentifiers: {}, ...previous, host, info };
  if (!info.encrypted) {
    store.save(record);
    console.log('This TV doesn\'t need pairing. Add it to the plugin settings and restart Homebridge.');
    return;
  }
  const challenge = await client.requestPin('Homebridge').catch((error: unknown) => {
    throw error instanceof VieraError ? new Error(`${error.message}. Is the TV's screen on?`) : error;
  });
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const pin = (await prompt.question('Type the PIN shown on the TV: ')).trim();
  prompt.close();
  if (!/^\d{4}$/.test(pin)) {
    throw new Error('The PIN is 4 digits. Run the command again for a new one');
  }
  const credentials = await client.authorize(pin, challenge).catch((error: unknown) => {
    throw error instanceof VieraError && error.code === 600
      ? new Error('The TV says that PIN is wrong. Run the command again for a new one')
      : error;
  });
  // Save before anything else can fail, so a good pairing is never lost.
  const file = store.save({ ...record, credentials });
  console.log(`Paired. The TV's key is stored in ${file}`);
  const apps = await new VieraClient(host, credentials, port).getApps();
  store.save({ ...record, credentials, apps });
  console.log(`Encrypted control works. Apps on this TV: ${apps.map(app => app.name).join(', ') || 'none reported'}`);
  console.log('Restart Homebridge if it was already using this TV.');
}

function pairedClient(): VieraClient {
  const record = new TvStore(storagePath()).find({ host });
  if (record?.info.encrypted && !record.credentials) {
    throw new Error(`Pair with the TV first: viera-tv pair ${host}`);
  }
  return new VieraClient(host, record?.credentials, port);
}

async function status(): Promise<void> {
  const client = new VieraClient(host, undefined, port);
  const info = await client.getInfo();
  const events = new VieraEvents({ host, port });
  await events.start();
  // Volume comes in a separate update, just after power.
  for (let wait = 0; events.state.on && events.state.volume === undefined && wait < 10; wait++) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  await events.stop();
  console.log(JSON.stringify({ ...info, ...events.state }, null, 2));
}

async function watch(): Promise<void> {
  const events = new VieraEvents({ host, port });
  events.on('raw', (service, body) => console.log(new Date().toLocaleTimeString(), service, body));
  await events.start();
  process.once('SIGINT', () => void events.stop().then(() => process.exit(0)));
}

async function app(): Promise<void> {
  const client = pairedClient();
  const apps = await client.getApps();
  const match = apps.find(item => item.name.toLowerCase() === argument.toLowerCase());
  if (!match) {
    throw new Error(`No app is called "${argument}". This TV has: ${apps.map(item => item.name).join(', ')}`);
  }
  await client.launchApp(match.id);
}

const commands: Record<string, { run: () => Promise<void>; needsArgument?: boolean }> = {
  pair: { run: pair },
  status: { run: status },
  watch: { run: watch },
  key: { run: () => pairedClient().sendKey(argument.toUpperCase()), needsArgument: true },
  app: { run: app, needsArgument: true },
};

const chosen = Object.hasOwn(commands, command ?? '') ? commands[command] : undefined;
if (values.help || !chosen || !host || (chosen.needsArgument && !argument)) {
  console.log(USAGE);
  process.exitCode = values.help ? 0 : 1;
} else {
  chosen.run().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
