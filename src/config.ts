import type { PlatformConfig } from 'homebridge';
import { isIP } from 'node:net';

export interface TvConfig {
  name?: string;
  ip: string;
  mac?: string;
  hdmiInputs: { number: number; name: string }[];
  tuner: boolean;
  tunerName: string;
  apps: string[];
  infoButton: string;
  refreshInterval: number;
  eventPort: number;
  port?: number;
  appId?: string;
  encKey?: string;
}

const INFO_BUTTONS = ['HOME', 'INFO', 'MENU', 'SUBMENU', 'APPS'];

/** Turns the user's config into complete TV settings, reporting whatever can't be used. */
export function readConfig(config: PlatformConfig, warn: (message: string) => void): TvConfig[] {
  const list: unknown[] = Array.isArray(config.tvs) ? config.tvs : [];
  const seen = new Set<string>();
  return list.flatMap((entry, index) => {
    const tv = (entry ?? {}) as Record<string, unknown>;
    const ip = typeof tv.ip === 'string' ? tv.ip.trim() : '';
    if (isIP(ip) !== 4) {
      warn(`TV ${index + 1} is skipped: "${ip}" isn't an IPv4 address`);
      return [];
    }
    if (seen.has(ip)) {
      warn(`TV ${index + 1} is skipped: ${ip} is already set up`);
      return [];
    }
    seen.add(ip);
    return [{
      name: text(tv.name),
      ip,
      mac: text(tv.mac),
      hdmiInputs: readHdmi(tv.hdmiInputs, ip, warn),
      tuner: tv.tuner === true,
      tunerName: text(tv.tunerName) ?? 'TV',
      apps: Array.isArray(tv.apps) ? tv.apps.flatMap(app => text(app) ?? []) : [],
      infoButton: INFO_BUTTONS.find(key => key === tv.infoButton) ?? 'HOME',
      refreshInterval: clamp(tv.refreshInterval, 10, 300, 30),
      eventPort: clamp(tv.eventPort, 0, 65535, 0),
      port: typeof tv.port === 'number' ? tv.port : undefined,
      appId: text(tv.appId),
      encKey: text(tv.encKey),
    }];
  });
}

function readHdmi(value: unknown, ip: string, warn: (message: string) => void) {
  if (!Array.isArray(value)) {
    return [1, 2, 3, 4].map(number => ({ number, name: `HDMI ${number}` }));
  }
  const used = new Set<number>();
  return value.flatMap(item => {
    const number = Number((item as Record<string, unknown>)?.number);
    if (!Number.isInteger(number) || number < 1 || number > 4 || used.has(number)) {
      warn(`${ip}: an HDMI input is skipped, because its number must be 1 to 4 and used once`);
      return [];
    }
    used.add(number);
    return [{ number, name: text((item as Record<string, unknown>).name) ?? `HDMI ${number}` }];
  });
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
}
