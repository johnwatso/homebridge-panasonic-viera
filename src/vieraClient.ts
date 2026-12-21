import { decrypt, encrypt, KeySet, pairingKeys, sessionKeys } from './crypto.js';
import { http } from './http.js';
import { DEFAULT_PORT } from './settings.js';
import { escapeXml, tag, unescapeXml } from './xml.js';

const REMOTE_URN = 'panasonic-com:service:p00NetworkControl:1';
const RENDERING_URN = 'schemas-upnp-org:service:RenderingControl:1';
const RENDERING_TARGET = '<InstanceID>0</InstanceID><Channel>Master</Channel>';

export interface Credentials {
  appId: string;
  encKey: string;
}

export interface DeviceInfo {
  /** The TV's own ID: its MAC address without separators. */
  id: string;
  name: string;
  manufacturer: string;
  model: string;
  mac?: string;
  encrypted: boolean;
}

export interface VieraApp {
  id: string;
  name: string;
}

/** The TV answered, but refused the request. */
export class VieraError extends Error {
  constructor(message: string, readonly status: number, readonly code?: number) {
    super(message);
    this.name = 'VieraError';
  }
}

interface Session {
  id: string;
  sequence: number;
}

export class VieraClient {
  private readonly keys?: KeySet;
  private session?: Session;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly host: string,
    private readonly credentials?: Credentials,
    readonly port = DEFAULT_PORT,
  ) {
    this.keys = credentials && sessionKeys(credentials.encKey);
  }

  async getInfo(): Promise<DeviceInfo> {
    const description = await this.get('/nrc/ddd.xml');
    const actions = await this.get('/nrc/sdd_0.xml');
    const udn = tag(description, 'UDN') ?? '';
    const id = (tag(description, 'X_NRC_ID') ?? udn.split('-').at(-1) ?? '').toUpperCase();
    if (!id) {
      throw new Error(`${this.host} answered, but not like a Viera TV`);
    }
    return {
      id,
      name: unescapeXml(tag(description, 'friendlyName') || 'Viera TV'),
      manufacturer: unescapeXml(tag(description, 'manufacturer') || 'Panasonic'),
      model: unescapeXml(tag(description, 'modelNumber') || tag(description, 'modelName') || 'Viera'),
      mac: /^[\dA-F]{12}$/.test(id) ? id.match(/../g)!.join(':') : undefined,
      encrypted: actions.includes('X_GetEncryptSessionId'),
    };
  }

  /**
   * True when the TV takes requests. In standby it may still accept the
   * connection, but answers everything with a 400.
   */
  isAwake(timeout = 2000): Promise<boolean> {
    return http({ host: this.host, port: this.port, method: 'GET', path: '/nrc/ddd.xml', timeout })
      .then(reply => reply.status === 200, () => false);
  }

  /** Puts a PIN on the TV screen and returns the challenge that goes with it. */
  async requestPin(deviceName: string): Promise<string> {
    const reply = await this.soap('nrc', 'X_DisplayPinCode', `<X_DeviceName>${escapeXml(deviceName)}</X_DeviceName>`);
    const challenge = tag(reply, 'X_ChallengeKey');
    if (!challenge) {
      throw new Error('The TV did not return a pairing challenge');
    }
    return challenge;
  }

  async authorize(pin: string, challenge: string): Promise<Credentials> {
    const keys = pairingKeys(challenge);
    const reply = await this.soap('nrc', 'X_RequestAuth', `<X_AuthInfo>${encrypt(`<X_PinCode>${pin}</X_PinCode>`, keys)}</X_AuthInfo>`);
    const result = decrypt(tag(reply, 'X_AuthResult') ?? '', keys);
    const [appId, encKey] = [tag(result, 'X_ApplicationId'), tag(result, 'X_Keyword')];
    if (!appId || !encKey) {
      throw new Error('The TV accepted the PIN but did not return a key');
    }
    return { appId, encKey };
  }

  async sendKey(key: string): Promise<void> {
    await this.command('X_SendKey', `<X_KeyEvent>NRC_${key}-ONOFF</X_KeyEvent>`);
  }

  async launchApp(id: string): Promise<void> {
    const keyword = `${id.length === 16 ? 'product' : 'resource'}_id=${id}`;
    await this.command('X_LaunchApp', `<X_AppType>vc_app</X_AppType><X_LaunchKeyword>${keyword}</X_LaunchKeyword>`);
  }

  async getApps(): Promise<VieraApp[]> {
    const reply = await this.command('X_GetAppList', '');
    // The list is escaped once or twice depending on the model year.
    const list = unescapeXml(unescapeXml(tag(reply, 'X_AppList') ?? ''));
    return [...list.matchAll(/'product_id=([\dA-Z]+)'([^']+)/g)].map(([, id, name]) => ({ id, name }));
  }

  async getVolume(): Promise<number> {
    return Number.parseInt(tag(await this.soap('dmr', 'GetVolume', RENDERING_TARGET), 'CurrentVolume') ?? '0', 10);
  }

  async setVolume(volume: number): Promise<void> {
    await this.soap('dmr', 'SetVolume', `${RENDERING_TARGET}<DesiredVolume>${volume}</DesiredVolume>`);
  }

  async getMute(): Promise<boolean> {
    return tag(await this.soap('dmr', 'GetMute', RENDERING_TARGET), 'CurrentMute') === '1';
  }

  async setMute(mute: boolean): Promise<void> {
    await this.soap('dmr', 'SetMute', `${RENDERING_TARGET}<DesiredMute>${mute ? 1 : 0}</DesiredMute>`);
  }

  /** Runs a remote-control command, encrypted when the TV was paired. */
  private command(action: string, args: string): Promise<string> {
    // One at a time: the TV checks that sequence numbers arrive in order.
    const run = this.queue.then(() => (this.keys ? this.encryptedCommand(action, args, this.keys) : this.soap('nrc', action, args)));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async encryptedCommand(action: string, args: string, keys: KeySet): Promise<string> {
    const fresh = !this.session;
    try {
      return await this.sendInSession(action, args, keys);
    } catch (error) {
      // The TV drops sessions on its own, and answers with a 500 that doesn't
      // always say why. A refused command was not carried out, so it's safe to
      // send again. A timeout is not: the key press may have gone through.
      this.session = undefined;
      if (fresh || !(error instanceof VieraError)) {
        throw error;
      }
      return this.sendInSession(action, args, keys);
    }
  }

  private async sendInSession(action: string, args: string, keys: KeySet): Promise<string> {
    const session = this.session ??= await this.openSession(keys);
    session.sequence += 1;
    const inner = `<X_SessionId>${session.id}</X_SessionId>`
      + `<X_SequenceNumber>${String(session.sequence).padStart(8, '0')}</X_SequenceNumber>`
      + `<X_OriginalCommand><u:${action} xmlns:u="urn:${REMOTE_URN}">${args}</u:${action}></X_OriginalCommand>`;
    const reply = await this.soap('nrc', 'X_EncryptedCommand', this.envelope(inner, keys));
    const result = tag(reply, 'X_EncResult');
    return result ? decrypt(result, keys) : '';
  }

  private async openSession(keys: KeySet): Promise<Session> {
    const inner = `<X_ApplicationId>${this.credentials!.appId}</X_ApplicationId>`;
    const reply = await this.soap('nrc', 'X_GetEncryptSessionId', this.envelope(inner, keys));
    const id = tag(decrypt(tag(reply, 'X_EncResult') ?? '', keys), 'X_SessionId');
    if (!id || !/^\d+$/.test(id)) {
      throw new Error('The TV did not open a session. It may need pairing again');
    }
    return { id, sequence: 1 };
  }

  private envelope(inner: string, keys: KeySet): string {
    return `<X_ApplicationId>${this.credentials!.appId}</X_ApplicationId><X_EncInfo>${encrypt(inner, keys)}</X_EncInfo>`;
  }

  private async get(path: string): Promise<string> {
    const reply = await http({ host: this.host, port: this.port, method: 'GET', path });
    if (reply.status !== 200) {
      const reason = reply.status === 400 ? 'The TV is in standby' : `The TV answered ${reply.status} for ${path}`;
      throw new VieraError(reason, reply.status);
    }
    return reply.body;
  }

  private async soap(service: 'nrc' | 'dmr', action: string, args: string): Promise<string> {
    const urn = service === 'nrc' ? REMOTE_URN : RENDERING_URN;
    const reply = await http({
      host: this.host,
      port: this.port,
      method: 'POST',
      path: `/${service}/control_0`,
      headers: { 'Content-Type': 'text/xml; charset="utf-8"', 'SOAPACTION': `"urn:${urn}#${action}"` },
      body: '<?xml version="1.0" encoding="utf-8"?>'
        + '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">'
        + `<s:Body><u:${action} xmlns:u="urn:${urn}">${args}</u:${action}></s:Body></s:Envelope>`,
    });
    if (reply.status !== 200) {
      const code = Number.parseInt(tag(reply.body, 'errorCode') ?? '', 10);
      const reason = tag(reply.body, 'errorDescription') ?? 'no reason given';
      throw new VieraError(
        `The TV refused ${action}: ${reason} (${Number.isNaN(code) ? reply.status : code})`,
        reply.status,
        Number.isNaN(code) ? undefined : code,
      );
    }
    return reply.body;
  }
}
