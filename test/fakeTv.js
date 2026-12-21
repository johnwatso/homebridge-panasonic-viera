import crypto from 'node:crypto';
import http from 'node:http';

/**
 * A stand-in for a GZ2000. Replies copy what the real TV sent on 20 December
 * 2026. The encryption is written separately from src/crypto.ts, following the
 * panasonic-viera Python library, so a mistake there can't cancel itself out.
 */
const MASK = [0x15, 0xC9, 0x5A, 0xC2, 0xB0, 0x8A, 0xA7, 0xEB, 0x4E, 0x22, 0x8F, 0x81, 0x1E, 0x34, 0xD0, 0x4F,
  0xA5, 0x4B, 0xA7, 0xDC, 0xAC, 0x98, 0x79, 0xFA, 0x8A, 0xCD, 0xA3, 0xFC, 0x24, 0x4F, 0x38, 0x54];

function open(payload, { key, iv, hmac }) {
  const raw = Buffer.from(payload, 'base64');
  const [body, signature] = [raw.subarray(0, -32), raw.subarray(-32)];
  if (!crypto.createHmac('sha256', hmac).update(body).digest().equals(signature)) {
    return undefined;
  }
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
  const text = Buffer.concat([decipher.update(body), decipher.final()]);
  return text.subarray(16, 16 + text.readUInt32BE(12)).toString();
}

function seal(text, { key, iv, hmac }) {
  // Like the real TV: no usable length in the header, NUL-terminated, zero-padded.
  const data = Buffer.concat([crypto.randomBytes(16), Buffer.from(`${text}\0`)]);
  const padded = Buffer.concat([data, Buffer.alloc((16 - (data.length % 16)) % 16)]);
  const cipher = crypto.createCipheriv('aes-128-cbc', key, iv).setAutoPadding(false);
  const body = Buffer.concat([cipher.update(padded), cipher.final()]);
  return Buffer.concat([body, crypto.createHmac('sha256', hmac).update(body).digest()]).toString('base64');
}

function pairingSet(challenge) {
  const key = Buffer.alloc(16);
  const hmac = Buffer.alloc(32);
  for (let i = 0; i < 16; i += 4) {
    key[i] = ~challenge[i + 3];
    key[i + 1] = ~challenge[i + 2];
    key[i + 2] = ~challenge[i + 1];
    key[i + 3] = ~challenge[i];
  }
  for (let i = 0; i < 32; i += 4) {
    hmac[i] = MASK[i] ^ challenge[(i + 2) & 0xF];
    hmac[i + 1] = MASK[i + 1] ^ challenge[(i + 3) & 0xF];
    hmac[i + 2] = MASK[i + 2] ^ challenge[i & 0xF];
    hmac[i + 3] = MASK[i + 3] ^ challenge[(i + 1) & 0xF];
  }
  return { key, iv: challenge, hmac };
}

function sessionSet(secret) {
  const key = Buffer.alloc(16);
  for (let i = 0; i < 16; i += 4) {
    key[i] = secret[i + 2];
    key[i + 1] = secret[i + 3];
    key[i + 2] = secret[i];
    key[i + 3] = secret[i + 1];
  }
  return { key, iv: secret, hmac: Buffer.concat([secret, secret]) };
}

const between = (text, name) => new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`).exec(text)?.[1];

export class FakeTv {
  on = true;
  app = '0010000200000001:Netflix';
  volume = 30;
  mute = 0;
  pin = '4821';
  encrypted = true;
  eventsBlocked = false;
  dmrEvents = true;
  ignorePower = false;
  /** Like the GZ2000 in standby: connections work, but every request gets a 400. */
  asleep = false;
  keys = [];
  launched = [];
  sessionsOpened = 0;
  subscriptions = new Map();
  secret = crypto.randomBytes(16);
  appId = 'ATX2y7gn66uEAw==';
  #session;
  #sequence = 0;
  #counter = 0;
  #challenge;

  get credentials() {
    return { appId: this.appId, encKey: this.secret.toString('base64') };
  }

  async listen(port = 0) {
    this.server = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8').on('data', data => body += data).on('end', () => this.#handle(req, res, body));
    });
    await new Promise(resolve => this.server.listen(port, '127.0.0.1', resolve));
    this.port = this.server.address().port;
    return this;
  }

  async close() {
    this.server.closeAllConnections();
    await new Promise(resolve => this.server.close(resolve));
  }

  dropSession() {
    this.#session = undefined;
  }

  setScreen(on) {
    this.on = on;
    return this.notify('nrc');
  }

  setApp(app) {
    this.app = app;
    return this.notify('nrc');
  }

  setVolume(volume) {
    this.volume = volume;
    return this.notify('dmr');
  }

  async notify(service) {
    await Promise.all([...this.subscriptions].filter(([, item]) => item.service === service).map(([sid]) => this.#send(sid)));
  }

  #send(sid) {
    const { service, callback } = this.subscriptions.get(sid);
    if (this.eventsBlocked) {
      return Promise.resolve();
    }
    const property = (name, value) => ` <e:property>\n  <${name}>${value}</${name}>\n </e:property>\n`;
    const body = '<?xml version="1.0" encoding="utf-8"?>\n<e:propertyset xmlns:e="urn:schemas-upnp-org:event-1-0">\n' + (service === 'nrc'
      ? property('X_InputMode', 'rc-mode') + property('X_ScreenState', this.on ? 'on' : 'off')
        + property('X_AppInfo', this.app ? `vc_app:1:product_id=${this.app}` : '')
      : property('LastChange', `&lt;Event xmlns=&quot;urn:schemas-upnp-org:metadata-1-0/RCS/&quot;&gt;
  &lt;InstanceID val=&quot;0&quot;&gt;
    &lt;Mute val=&quot;${this.mute}&quot; channel=&quot;Master&quot;/&gt;
    &lt;Volume val=&quot;${this.volume}&quot; channel=&quot;Master&quot;/&gt;
  &lt;/InstanceID&gt;
&lt;/Event&gt;`)) + '</e:propertyset>\n';
    return new Promise(resolve => {
      const req = http.request(callback, { method: 'NOTIFY', headers: { SID: sid, NT: 'upnp:event', NTS: 'upnp:propchange' } }, res => {
        res.resume().on('end', resolve);
      });
      req.on('error', resolve);
      req.end(body);
    });
  }

  #handle(req, res, body) {
    const reply = (status, text = '', headers = {}) => res.writeHead(status, { connection: 'close', ...headers }).end(text);
    const fault = (code, text) => reply(500, `<s:Envelope><s:Body><s:Fault><detail><UPnPError><errorCode>${code}</errorCode>`
      + `<errorDescription>${text}</errorDescription></UPnPError></detail></s:Fault></s:Body></s:Envelope>`);
    if (this.asleep) {
      return reply(400);
    }
    if (req.url === '/nrc/ddd.xml') {
      return reply(200, `<root><device><friendlyName>65GZ2000_Series</friendlyName><manufacturer>Panasonic</manufacturer>
        <modelName>Panasonic VIErA</modelName><modelNumber>TH-65GZ2000U</modelNumber>
        <UDN>uuid:4D454930-0200-1000-8001-02AABBCCDDEE</UDN><viera:X_NRC_ID>02AABBCCDDEE</viera:X_NRC_ID></device></root>`);
    }
    if (req.url === '/nrc/sdd_0.xml') {
      return reply(200, `<scpd><actionList><action><name>${this.encrypted ? 'X_GetEncryptSessionId' : 'X_SendKey'}</name></action></actionList></scpd>`);
    }
    if (req.method === 'SUBSCRIBE') {
      const service = req.url.split('/')[1];
      if (service === 'dmr' && !this.dmrEvents) {
        return reply(503);
      }
      const sid = `uuid:test-${++this.#counter}`;
      this.subscriptions.set(sid, { service, callback: req.headers.callback.slice(1, -1) });
      reply(200, '', { sid, timeout: 'Second-300' });
      return setTimeout(() => this.subscriptions.has(sid) && this.#send(sid), 5);
    }
    if (req.method === 'UNSUBSCRIBE') {
      this.subscriptions.delete(req.headers.sid);
      return reply(200);
    }
    const action = /#(\w+)"/.exec(req.headers.soapaction)?.[1];
    const ok = text => reply(200, `<s:Envelope><s:Body><u:${action}Response xmlns:u="urn:x">${text}</u:${action}Response></s:Body></s:Envelope>`);
    switch (action) {
    case 'GetVolume': return ok(`<CurrentVolume>${this.volume}</CurrentVolume>`);
    case 'GetMute': return ok(`<CurrentMute>${this.mute}</CurrentMute>`);
    case 'SetVolume': this.volume = Number(between(body, 'DesiredVolume')); return ok('');
    case 'SetMute': this.mute = Number(between(body, 'DesiredMute')); return ok('');
    case 'X_DisplayPinCode':
      if (!this.on) {
        return fault(606, 'Action not authorized');
      }
      this.#challenge = crypto.randomBytes(16);
      return ok(`<X_ChallengeKey>${this.#challenge.toString('base64')}</X_ChallengeKey>`);
    case 'X_RequestAuth': {
      const keys = pairingSet(this.#challenge);
      if (between(open(between(body, 'X_AuthInfo'), keys) ?? '', 'X_PinCode') !== this.pin) {
        return fault(600, 'Argument Value Invalid');
      }
      return ok(`<X_AuthResult>${seal(`<X_ApplicationId>${this.appId}</X_ApplicationId>\n<X_Keyword>${this.credentials.encKey}</X_Keyword>`, keys)}</X_AuthResult>`);
    }
    case 'X_GetEncryptSessionId': {
      const keys = sessionSet(this.secret);
      if (between(open(between(body, 'X_EncInfo'), keys) ?? '', 'X_ApplicationId') !== this.appId) {
        return fault(600, 'Argument Value Invalid');
      }
      this.#session = String(crypto.randomInt(1000, 99999));
      this.#sequence = 1;
      this.sessionsOpened += 1;
      return ok(`<X_EncResult>${seal(`<X_SessionId>${this.#session}</X_SessionId>`, keys)}</X_EncResult>`);
    }
    case 'X_EncryptedCommand': {
      const keys = sessionSet(this.secret);
      const inner = open(between(body, 'X_EncInfo'), keys) ?? '';
      const sequence = Number(between(inner, 'X_SequenceNumber'));
      if (!this.#session || between(inner, 'X_SessionId') !== this.#session || sequence <= this.#sequence) {
        return fault(501, 'Action Failed');
      }
      this.#sequence = sequence;
      return ok(`<X_EncResult>${seal(this.#command(between(inner, 'X_OriginalCommand')), keys)}</X_EncResult>`);
    }
    default:
      return this.encrypted ? fault(401, 'Invalid action') : ok(this.#command(body));
    }
  }

  #command(xml) {
    if (xml.includes('X_GetAppList')) {
      return '<X_AppList>vc_app&apos;product_id=0010000200000001&apos;Netflix&apos;http://icon/1&apos;&lt;'
        + 'vc_app&apos;product_id=0070000200170001&apos;YouTube&apos;http://icon/2&apos;</X_AppList>';
    }
    if (xml.includes('X_LaunchApp')) {
      this.launched.push(between(xml, 'X_LaunchKeyword'));
      return '';
    }
    const key = between(xml, 'X_KeyEvent');
    this.keys.push(key);
    if (key === 'NRC_POWER-ONOFF' && !this.ignorePower) {
      setTimeout(() => this.setScreen(!this.on), 20);
    }
    return '';
  }
}
