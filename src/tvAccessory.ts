import type { API, Characteristic, CharacteristicValue, Logging, PlatformAccessory, Service } from 'homebridge';
import type { TvConfig } from './config.js';
import { TvState, VieraEvents } from './events.js';
import type { TvRecord } from './store.js';
import type { VieraClient } from './vieraClient.js';
import { wake } from './wake.js';

const TUNER_IDENTIFIER = 500;
const FIRST_APP_IDENTIFIER = 1000;

/** HomeKit gives a write a few seconds. Anything slower carries on in the background. */
const REPLY_WITHIN = 2500;

interface Input {
  key: string;
  identifier: number;
  name: string;
  type: number;
  appId?: string;
  select: () => Promise<void>;
}

export interface Timings {
  /** How long the screen may take to change after the power key. A GZ2000 has taken 13 s to turn off. */
  screen: number;
  /** How long a sleeping TV may take to answer after wake-on-LAN. */
  wake: number;
  /** Pause between wake-on-LAN attempts. */
  retry: number;
  /** Pause after the screen comes on before the TV accepts an input change. */
  settle: number;
}

const DEFAULT_TIMINGS: Timings = { screen: 25_000, wake: 20_000, retry: 700, settle: 1500 };

export class TvAccessory {
  private readonly Service: typeof Service;
  private readonly Characteristic: typeof Characteristic;
  private readonly television: Service;
  private readonly speaker: Service;
  private readonly inputs: Input[] = [];
  private powerChange?: { on: boolean; done: Promise<void> };
  private playing = true;
  private toldAboutSilence = false;

  constructor(
    private readonly api: API,
    private readonly log: Logging,
    readonly accessory: PlatformAccessory,
    private readonly config: TvConfig,
    private readonly record: TvRecord,
    private readonly client: VieraClient,
    private readonly events: VieraEvents,
    private readonly save: () => void,
    private readonly timings: Timings = DEFAULT_TIMINGS,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    accessory.getService(this.Service.AccessoryInformation)!
      .setCharacteristic(this.Characteristic.Manufacturer, record.info.manufacturer)
      .setCharacteristic(this.Characteristic.Model, record.info.model)
      .setCharacteristic(this.Characteristic.SerialNumber, record.info.id);

    this.television = this.createTelevision();
    this.speaker = this.createSpeaker();
    this.createInputs();

    events.on('state', (_state, changed) => this.show(changed));
    events.on('silent', () => this.explainSilence());
    this.show(events.state);
  }

  get name(): string {
    return this.accessory.displayName;
  }

  private createTelevision(): Service {
    const { Active, ActiveIdentifier, ConfiguredName, PowerModeSelection, RemoteKey, SleepDiscoveryMode } = this.Characteristic;
    const service = this.accessory.addService(this.Service.Television, this.name, 'television');
    service
      .setCharacteristic(ConfiguredName, this.name)
      .setCharacteristic(SleepDiscoveryMode, SleepDiscoveryMode.ALWAYS_DISCOVERABLE)
      .setCharacteristic(ActiveIdentifier, 0);
    service.getCharacteristic(Active).onSet(value =>
      this.run('change power', () => this.setPower(value === Active.ACTIVE)));
    service.getCharacteristic(ActiveIdentifier).onSet(value =>
      this.run('change input', () => this.setInput(Number(value))));
    service.getCharacteristic(RemoteKey).onSet(value =>
      this.run('press a remote button', () => this.pressRemoteKey(value)));
    service.getCharacteristic(PowerModeSelection).onSet(() =>
      this.run('open the menu', () => this.client.sendKey('MENU')));
    return service;
  }

  private createSpeaker(): Service {
    const { Mute, Volume, VolumeControlType, VolumeSelector } = this.Characteristic;
    const service = this.accessory.addService(this.Service.TelevisionSpeaker, `${this.name} Volume`, 'speaker');
    service.setCharacteristic(VolumeControlType, VolumeControlType.ABSOLUTE);
    service.getCharacteristic(Mute).onSet(value =>
      this.run('change mute', () => this.client.setMute(value === true)));
    service.getCharacteristic(Volume).onSet(value =>
      this.run('change volume', () => this.client.setVolume(Number(value))));
    service.getCharacteristic(VolumeSelector).onSet(value => this.run('change volume', () =>
      this.client.sendKey(value === VolumeSelector.INCREMENT ? 'VOLUP' : 'VOLDOWN')));
    this.television.addLinkedService(service);
    return service;
  }

  private createInputs(): void {
    const { InputSourceType } = this.Characteristic;
    for (const { number, name } of this.config.hdmiInputs) {
      this.addInput({
        key: `hdmi-${number}`,
        identifier: number,
        name,
        type: InputSourceType.HDMI,
        select: () => this.client.sendKey(`HDMI${number}`),
      });
    }
    if (this.config.tuner) {
      this.addInput({
        key: 'tuner',
        identifier: TUNER_IDENTIFIER,
        name: this.config.tunerName,
        type: InputSourceType.TUNER,
        select: () => this.client.sendKey('TV'),
      });
    }
    for (const wanted of this.config.apps) {
      const app = this.record.apps.find(item => item.name.toLowerCase() === wanted.toLowerCase());
      if (!app) {
        const known = this.record.apps.map(item => item.name).join(', ') || 'none yet';
        this.log.warn(`${this.name}: there is no app called "${wanted}" on this TV. Apps it reported: ${known}`);
        continue;
      }
      if (this.inputs.some(input => input.appId === app.id)) {
        continue;
      }
      this.addInput({
        key: `app-${app.id}`,
        identifier: this.appIdentifier(app.id),
        name: app.name,
        type: InputSourceType.APPLICATION,
        appId: app.id,
        select: () => this.client.launchApp(app.id),
      });
    }
    this.television.setCharacteristic(this.Characteristic.DisplayOrder, displayOrder(this.inputs.map(input => input.identifier)));
  }

  private addInput(input: Input): void {
    const { ConfiguredName, Identifier, InputSourceType, IsConfigured } = this.Characteristic;
    const { CurrentVisibilityState, TargetVisibilityState } = this.Characteristic;
    const saved = this.record.inputs[input.key] ?? {};
    const remember = (change: { name?: string; hidden?: boolean }) => {
      this.record.inputs[input.key] = { ...this.record.inputs[input.key], ...change };
      this.save();
    };
    const visibility = saved.hidden ? CurrentVisibilityState.HIDDEN : CurrentVisibilityState.SHOWN;
    const service = this.accessory.addService(this.Service.InputSource, input.name, input.key);
    service
      .setCharacteristic(Identifier, input.identifier)
      .setCharacteristic(ConfiguredName, saved.name ?? input.name)
      .setCharacteristic(IsConfigured, IsConfigured.CONFIGURED)
      .setCharacteristic(InputSourceType, input.type)
      .setCharacteristic(CurrentVisibilityState, visibility)
      .setCharacteristic(TargetVisibilityState, visibility);
    service.getCharacteristic(ConfiguredName).onSet(value => {
      const name = String(value).trim();
      // Home writes the name back unchanged now and then. Saving that would
      // pin it, and a later rename in the config would be ignored.
      remember({ name: name && name !== input.name ? name : undefined });
    });
    service.getCharacteristic(TargetVisibilityState).onSet(value => {
      remember({ hidden: value === TargetVisibilityState.HIDDEN });
      service.updateCharacteristic(CurrentVisibilityState, value);
    });
    this.television.addLinkedService(service);
    this.inputs.push(input);
  }

  private appIdentifier(id: string): number {
    const known = this.record.appIdentifiers;
    if (known[id] === undefined) {
      known[id] = Math.max(FIRST_APP_IDENTIFIER - 1, ...Object.values(known)) + 1;
      this.save();
    }
    return known[id];
  }

  /** Copies what the TV reported into HomeKit. */
  private show(state: TvState): void {
    const { Active, ActiveIdentifier, Mute, Volume } = this.Characteristic;
    this.log.debug(`${this.name}: ${JSON.stringify(state)}`);
    // While a change is under way, the old state would make the tile flicker.
    if (state.on !== undefined && (!this.powerChange || this.powerChange.on === state.on)) {
      this.television.updateCharacteristic(Active, state.on ? Active.ACTIVE : Active.INACTIVE);
      this.speaker.updateCharacteristic(Active, state.on ? Active.ACTIVE : Active.INACTIVE);
    }
    if (state.volume !== undefined) {
      this.speaker.updateCharacteristic(Volume, state.volume);
    }
    if (state.mute !== undefined) {
      this.speaker.updateCharacteristic(Mute, state.mute);
    }
    if (state.app !== undefined) {
      // The TV names the app on screen, but not the HDMI input. With no app
      // showing, an input chosen in Home stands and an app no longer does.
      const current = this.television.getCharacteristic(ActiveIdentifier).value;
      const app = this.inputs.find(item => item.appId === state.app);
      const wasApp = this.inputs.some(item => item.appId && item.identifier === current);
      if (app || state.app || wasApp) {
        this.television.updateCharacteristic(ActiveIdentifier, app?.identifier ?? 0);
      }
    }
  }

  private setPower(on: boolean): Promise<void> {
    if (this.powerChange?.on === on) {
      return this.powerChange.done;
    }
    const before = this.powerChange?.done.catch(() => undefined);
    const change = { on, done: Promise.resolve() };
    change.done = (async () => {
      await before;
      try {
        await this.changePower(on);
      } finally {
        if (this.powerChange === change) {
          this.powerChange = undefined;
          this.show(this.events.state);
        }
      }
    })();
    this.powerChange = change;
    return change.done;
  }

  /** The TV only has a power toggle, so its real state must be known first. */
  private async changePower(on: boolean): Promise<void> {
    const awake = await this.client.isAwake();
    if (!awake && on) {
      await this.wakeUp();
      if (this.events.state.on) {
        return this.settle();
      }
    } else {
      await this.events.refresh();
      if (!awake) {
        // Nothing to turn off. The second look settles that the TV is gone.
        return this.events.refresh();
      }
      if (this.events.state.on === on) {
        return;
      }
    }
    if (this.events.state.on === undefined) {
      throw new Error('the TV hasn\'t reported whether it is on, and its power button only toggles');
    }
    await this.client.sendKey('POWER');
    if (!await this.events.waitFor(on, this.timings.screen)) {
      await this.events.refresh();
      if (this.events.state.on !== on) {
        throw new Error(`the TV did not turn ${on ? 'on' : 'off'}`);
      }
    }
    if (on) {
      await this.settle();
    }
  }

  private async wakeUp(): Promise<void> {
    const mac = this.config.mac ?? this.record.info.mac;
    if (!mac) {
      throw new Error('the TV is asleep and its MAC address isn\'t known. Add "mac" to its settings');
    }
    const deadline = Date.now() + this.timings.wake;
    do {
      this.log.debug(`${this.name}: sending wake-on-LAN to ${mac}`);
      await wake(mac, this.client.host);
      if (await this.client.isAwake(1000)) {
        // Some models light the screen on waking, others only wake the network.
        await this.events.refresh();
        return;
      }
      await new Promise(resolve => setTimeout(resolve, this.timings.retry));
    } while (Date.now() < deadline);
    throw new Error('the TV did not wake. On the TV, open Network > TV Remote App Settings '
      + 'and turn on "Powered On by Apps" and "Networked Standby"');
  }

  private settle(): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, this.timings.settle));
  }

  private async setInput(identifier: number): Promise<void> {
    const input = this.inputs.find(item => item.identifier === identifier);
    if (!input) {
      return;
    }
    // A scene writes power and input together, in either order.
    await new Promise(resolve => setImmediate(resolve));
    await this.powerChange?.done;
    if (this.events.state.on === false) {
      this.log.debug(`${this.name}: ignoring ${input.name}, because the TV is off`);
      return;
    }
    await input.select();
  }

  private async pressRemoteKey(value: CharacteristicValue): Promise<void> {
    const { RemoteKey } = this.Characteristic;
    const keys: Record<number, string> = {
      [RemoteKey.REWIND]: 'REW',
      [RemoteKey.FAST_FORWARD]: 'FF',
      [RemoteKey.NEXT_TRACK]: 'SKIP_NEXT',
      [RemoteKey.PREVIOUS_TRACK]: 'SKIP_PREV',
      [RemoteKey.ARROW_UP]: 'UP',
      [RemoteKey.ARROW_DOWN]: 'DOWN',
      [RemoteKey.ARROW_LEFT]: 'LEFT',
      [RemoteKey.ARROW_RIGHT]: 'RIGHT',
      [RemoteKey.SELECT]: 'ENTER',
      [RemoteKey.BACK]: 'RETURN',
      [RemoteKey.EXIT]: 'CANCEL',
      [RemoteKey.INFORMATION]: this.config.infoButton,
    };
    if (value === RemoteKey.PLAY_PAUSE) {
      // The TV has separate keys and doesn't say whether something is playing.
      await this.client.sendKey(this.playing ? 'PAUSE' : 'PLAY');
      this.playing = !this.playing;
      return;
    }
    const key = keys[Number(value)];
    if (key) {
      await this.client.sendKey(key);
    }
  }

  /** Runs a HomeKit write: reports quick failures to Home, and slow ones in the log. */
  private async run(what: string, action: () => Promise<void>): Promise<void> {
    let late = false;
    const work = action().catch((error: unknown) => {
      this.log.error(`${this.name}: couldn't ${what}: ${error instanceof Error ? error.message : String(error)}`);
      this.show(this.events.state);
      if (!late) {
        throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
      }
    });
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>(resolve => {
      timer = setTimeout(() => {
        late = true;
        resolve();
      }, REPLY_WITHIN);
    });
    try {
      await Promise.race([work, limit]);
    } finally {
      clearTimeout(timer);
    }
  }

  private explainSilence(): void {
    if (!this.toldAboutSilence) {
      this.toldAboutSilence = true;
      this.log.warn(`${this.name}: the TV is reachable, but its status updates aren't arriving, so power can't be shown or `
        + 'changed. The TV has to be able to open a connection to Homebridge. If a firewall or a separate network is in between, '
        + 'set "eventPort" and allow that port.');
    }
  }
}

/** HomeKit wants the order as TLV8: each identifier as a 32-bit item, with empty items between. */
export function displayOrder(identifiers: number[]): string {
  const items = identifiers.map((identifier, index) => {
    const item = Buffer.alloc(6);
    item.writeUInt8(1, 0);
    item.writeUInt8(4, 1);
    item.writeUInt32LE(identifier, 2);
    return index ? Buffer.concat([Buffer.alloc(2), item]) : item;
  });
  return Buffer.concat(items).toString('base64');
}
