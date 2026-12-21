import { EventEmitter } from 'node:events';
import { createServer, Server } from 'node:http';
import { AddressInfo, connect } from 'node:net';
import { http } from './http.js';
import { DEFAULT_PORT } from './settings.js';
import { tag, unescapeXml } from './xml.js';

type Service = 'nrc' | 'dmr';
const SERVICES: Service[] = ['nrc', 'dmr'];

export interface TvState {
  /** Undefined until the TV has said so. */
  on?: boolean;
  /** Product ID of the app on screen, or '' for none. Undefined while the TV's report can't be trusted. */
  app?: string;
  volume?: number;
  mute?: boolean;
}

export interface EventOptions {
  host: string;
  port?: number;
  /** Port the TV calls back on. 0 lets the system choose. */
  listenPort?: number;
  /** Seconds between checks that also repair a missed event. */
  interval?: number;
  /** How long to wait for the first event after subscribing, in ms. */
  eventTimeout?: number;
}

interface Events {
  /** The full state, and the part of it that just changed. */
  state: [TvState, TvState];
  silent: [];
  raw: [Service, string];
}

/** In standby the TV accepts connections, but answers every request with a 400. */
class StandbyError extends Error {}

/**
 * Follows the TV through its UPnP events. Every new subscription is answered
 * with the full current state, so subscribing again at an interval both proves
 * the TV is still there and corrects anything that was missed.
 */
export class VieraEvents extends EventEmitter<Events> {
  readonly state: TvState = {};
  private readonly host: string;
  private readonly port: number;
  private readonly listenPort: number;
  private readonly interval: number;
  private readonly eventTimeout: number;
  private readonly subscriptions = new Map<Service, string>();
  private server?: Server;
  private tvAddress?: string;
  private timer?: NodeJS.Timeout;
  private refreshing?: Promise<void>;
  private misses = 0;
  private firstApp?: string;
  private stopped = false;

  constructor(options: EventOptions) {
    super();
    this.host = options.host;
    this.port = options.port ?? DEFAULT_PORT;
    this.listenPort = options.listenPort ?? 0;
    this.interval = (options.interval ?? 30) * 1000;
    this.eventTimeout = options.eventTimeout ?? 3000;
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        res.end();
        const service = SERVICES.find(name => req.url === `/${name}`);
        // Only the TV may report the TV's state.
        if (service && req.method === 'NOTIFY' && plainAddress(req.socket.remoteAddress) === this.tvAddress) {
          this.receive(service, Buffer.concat(chunks).toString('utf8'));
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.listenPort, resolve);
    });
    await this.refresh();
    this.schedule();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await Promise.all([...this.subscriptions].map(([service, sid]) => this.unsubscribe(service, sid)));
    this.server?.close();
    this.server?.closeAllConnections();
  }

  /** Asks the TV for its state now. Never rejects: an unreachable TV is an off TV. */
  refresh(): Promise<void> {
    return this.refreshing ??= this.subscribeAll().finally(() => {
      this.refreshing = undefined;
    });
  }

  /** Resolves true once the screen is in the wanted state, or false after `timeout` ms. */
  waitFor(on: boolean, timeout: number): Promise<boolean> {
    if (this.state.on === on) {
      return Promise.resolve(true);
    }
    return new Promise(resolve => {
      const finish = (result: boolean) => {
        clearTimeout(timer);
        this.off('state', check);
        resolve(result);
      };
      const check = (state: TvState) => {
        if (state.on === on) {
          finish(true);
        }
      };
      const timer = setTimeout(() => finish(false), timeout);
      this.on('state', check);
    });
  }

  private schedule(): void {
    this.timer = setTimeout(async () => {
      await this.refresh();
      if (!this.stopped) {
        this.schedule();
      }
    }, this.interval);
  }

  private async subscribeAll(): Promise<void> {
    try {
      const local = await this.resolveAddresses();
      const answered = this.nextEvent('nrc');
      await this.subscribe('nrc', local);
      // Volume updates are a nicety. Power must keep working without them.
      await this.subscribe('dmr', local).catch(() => undefined);
      this.misses = 0;
      if (!await answered && !this.stopped) {
        this.emit('silent');
      }
    } catch (error) {
      // One miss can be a hiccup, so a TV that was on gets a second chance.
      this.misses += 1;
      if (error instanceof StandbyError || this.misses > 1 || !this.state.on) {
        this.update({ on: false });
      }
    }
  }

  /** The address the TV can reach us on is the one we reach it from. */
  private resolveAddresses(): Promise<string> {
    return new Promise((resolve, reject) => {
      const socket = connect({ host: this.host, port: this.port, family: 4 });
      socket.setTimeout(2000, () => socket.destroy(new Error('timeout')));
      socket.once('error', reject);
      socket.once('connect', () => {
        this.tvAddress = plainAddress(socket.remoteAddress);
        resolve(socket.localAddress!);
        socket.destroy();
      });
    });
  }

  private async subscribe(service: Service, local: string): Promise<void> {
    const { port } = this.server!.address() as AddressInfo;
    const reply = await this.request('SUBSCRIBE', service, {
      CALLBACK: `<http://${local}:${port}/${service}>`,
      NT: 'upnp:event',
      TIMEOUT: `Second-${Math.max(120, Math.ceil(this.interval / 1000) * 3)}`,
    });
    if (reply.status === 400) {
      throw new StandbyError();
    }
    const sid = reply.headers.sid;
    if (reply.status !== 200 || typeof sid !== 'string') {
      throw new Error(`The TV answered ${reply.status} to a subscription`);
    }
    const previous = this.subscriptions.get(service);
    this.subscriptions.set(service, sid);
    if (previous && previous !== sid) {
      await this.unsubscribe(service, previous);
    }
  }

  private async unsubscribe(service: Service, sid: string): Promise<void> {
    await this.request('UNSUBSCRIBE', service, { SID: sid }).catch(() => undefined);
  }

  private request(method: string, service: Service, headers: Record<string, string>) {
    return http({ host: this.host, port: this.port, method, path: `/${service}/event_0`, headers, timeout: 3000 });
  }

  private nextEvent(service: Service): Promise<boolean> {
    return new Promise(resolve => {
      const finish = (result: boolean) => {
        clearTimeout(timer);
        this.off('raw', check);
        resolve(result);
      };
      const check = (from: Service) => {
        if (from === service) {
          finish(true);
        }
      };
      const timer = setTimeout(() => finish(false), this.eventTimeout);
      this.on('raw', check);
    });
  }

  private receive(service: Service, body: string): void {
    const change: TvState = {};
    if (service === 'nrc') {
      const screen = tag(body, 'X_ScreenState');
      if (screen) {
        change.on = screen !== 'off';
      }
      const app = tag(body, 'X_AppInfo');
      if (app !== undefined) {
        // Some TVs, such as the GZ2000, name the same app whatever is on
        // screen. The report only counts once it has been seen to change.
        const id = /(?:product|resource)_id=([\dA-Za-z]+)/.exec(unescapeXml(app))?.[1] ?? '';
        this.firstApp ??= id;
        if (this.state.app !== undefined || id !== this.firstApp) {
          change.app = id;
        }
      }
    } else {
      const last = unescapeXml(tag(body, 'LastChange') ?? '');
      const volume = /<Volume\b[^>]*\bval="(\d+)"/.exec(last)?.[1];
      const mute = /<Mute\b[^>]*\bval="(\w+)"/.exec(last)?.[1];
      if (volume !== undefined) {
        change.volume = Number(volume);
      }
      if (mute !== undefined) {
        change.mute = mute === '1' || mute === 'true';
      }
    }
    this.update(change);
    this.emit('raw', service, body);
  }

  private update(change: TvState): void {
    const changed = Object.fromEntries(
      Object.entries(change).filter(([key, value]) => this.state[key as keyof TvState] !== value),
    ) as TvState;
    if (Object.keys(changed).length) {
      Object.assign(this.state, changed);
      this.emit('state', this.state, changed);
    }
  }
}

function plainAddress(address?: string): string | undefined {
  return address?.replace(/^::ffff:/i, '');
}
