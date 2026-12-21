import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge';
import { readConfig, TvConfig } from './config.js';
import { VieraEvents } from './events.js';
import { PLUGIN_NAME } from './settings.js';
import { TvRecord, TvStore } from './store.js';
import { TvAccessory } from './tvAccessory.js';
import { Credentials, VieraClient } from './vieraClient.js';

const RETRY_INTERVAL = 30_000;

export class VieraPlatform implements DynamicPlatformPlugin {
  private readonly store: TvStore;
  private readonly listeners: VieraEvents[] = [];
  private readonly retries = new Set<NodeJS.Timeout>();
  private readonly told = new Set<string>();
  private stopping = false;

  constructor(
    private readonly log: Logging,
    private readonly config: PlatformConfig,
    private readonly api: API,
  ) {
    this.store = new TvStore(api.user.storagePath());
    api.on('didFinishLaunching', () => {
      const tvs = readConfig(this.config, message => this.log.warn(message));
      if (!tvs.length) {
        this.log.warn('No TVs are set up. Add one in the plugin settings');
      }
      tvs.forEach(tv => void this.setUp(tv));
    });
    api.on('shutdown', () => {
      this.stopping = true;
      this.retries.forEach(clearTimeout);
      this.listeners.forEach(listener => void listener.stop());
    });
  }

  /** Every TV is its own accessory, so Homebridge has none to restore. */
  configureAccessory(accessory: PlatformAccessory): void {
    this.api.unregisterPlatformAccessories(PLUGIN_NAME, this.config.platform, [accessory]);
  }

  private async setUp(tv: TvConfig): Promise<void> {
    try {
      const record = await this.identify(tv);
      if (this.stopping) {
        return;
      }
      if (record) {
        await this.publish(tv, record);
        return;
      }
    } catch (error) {
      this.tellOnce(`${tv.ip}: ${(error as Error).message}. Is the TV on and connected? `
        + `Trying again every ${RETRY_INTERVAL / 1000} seconds`);
    }
    // Pairing writes to the store, so a TV paired while this runs is picked up too.
    const timer = setTimeout(() => {
      this.retries.delete(timer);
      void this.setUp(tv);
    }, RETRY_INTERVAL);
    this.retries.add(timer);
  }

  /** A TV seen before is published from its record, so it appears even when it's asleep. */
  private async identify(tv: TvConfig): Promise<TvRecord | undefined> {
    const configured: Credentials | undefined = tv.appId && tv.encKey ? { appId: tv.appId, encKey: tv.encKey } : undefined;
    const known = this.store.find({ host: tv.ip });
    if (known && (known.credentials || configured || !known.info.encrypted)) {
      return { ...known, credentials: known.credentials ?? configured };
    }
    const info = await new VieraClient(tv.ip, undefined, tv.port).getInfo();
    const record: TvRecord = this.store.find({ id: info.id }) ?? { host: tv.ip, info, apps: [], inputs: {}, appIdentifiers: {} };
    record.host = tv.ip;
    record.credentials ??= configured;
    if (info.encrypted && !record.credentials) {
      this.tellOnce(`${info.model} at ${tv.ip} needs pairing. With the TV on, run this on the Homebridge machine: `
        + `viera-tv pair ${tv.ip} --storage "${this.api.user.storagePath()}"`);
      return undefined;
    }
    this.store.save(record);
    return record;
  }

  private async publish(tv: TvConfig, record: TvRecord): Promise<void> {
    const client = new VieraClient(tv.ip, record.credentials, tv.port);
    if (tv.apps.length && !record.apps.length) {
      record.apps = await client.getApps().catch(() => []);
      this.store.save(record);
    }
    const events = new VieraEvents({ host: tv.ip, port: tv.port, listenPort: tv.eventPort, interval: tv.refreshInterval });
    const { hap } = this.api;
    const accessory = new this.api.platformAccessory(
      tv.name ?? record.info.name,
      hap.uuid.generate(`${PLUGIN_NAME}:${record.info.id}`),
      hap.Categories.TELEVISION,
    );
    const television = new TvAccessory(this.api, this.log, accessory, tv, record, client, events, () => this.store.savePreferences(record));
    this.listeners.push(events);
    await events.start();
    if (this.stopping) {
      void events.stop();
      return;
    }
    this.api.publishExternalAccessories(PLUGIN_NAME, [accessory]);
    this.log.info(`${television.name} (${record.info.model}) is ready. To add it in the Home app, choose Add Accessory, then More options`);
  }

  private tellOnce(message: string): void {
    if (this.told.has(message)) {
      this.log.debug(message);
      return;
    }
    this.told.add(message);
    this.log.warn(message);
  }
}
