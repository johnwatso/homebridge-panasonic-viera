import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Credentials, DeviceInfo, VieraApp } from './vieraClient.js';

export interface TvRecord {
  host: string;
  info: DeviceInfo;
  credentials?: Credentials;
  apps: VieraApp[];
  /** Names and visibility changed in the Home app, by input key. */
  inputs: Record<string, { name?: string; hidden?: boolean }>;
  /** HomeKit identifier of each app, kept stable so scenes keep working. */
  appIdentifiers: Record<string, number>;
}

const EMPTY = { apps: [], inputs: {}, appIdentifiers: {} };

/**
 * One private file per TV in Homebridge's storage folder. The TV's key lives
 * here, not in config.json, so it doesn't end up in a pasted config.
 */
export class TvStore {
  private readonly folder: string;

  constructor(storagePath: string) {
    this.folder = join(storagePath, 'viera-tv');
  }

  find(match: { host?: string; id?: string }): TvRecord | undefined {
    const records = this.all();
    return records.find(record => match.id !== undefined && record.info.id === match.id)
      ?? records.find(record => match.host !== undefined && record.host === match.host);
  }

  save(record: TvRecord): string {
    mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    // A new TV at an old TV's address replaces it there.
    for (const other of this.all()) {
      if (other.host === record.host && other.info.id !== record.info.id) {
        this.write({ ...other, host: '' });
      }
    }
    return this.write(record);
  }

  /**
   * Saves only what Homebridge itself changes. The TV may have been paired
   * again since this record was read, and that newer key has to survive.
   */
  savePreferences(record: TvRecord): void {
    const { inputs, appIdentifiers } = record;
    this.write({ ...this.find({ id: record.info.id }) ?? record, inputs, appIdentifiers });
  }

  private write(record: TvRecord): string {
    const file = join(this.folder, `${record.info.id}.json`);
    const temporary = `${file}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, file);
    return file;
  }

  private all(): TvRecord[] {
    let files: string[];
    try {
      files = readdirSync(this.folder).filter(name => name.endsWith('.json'));
    } catch {
      return [];
    }
    return files.flatMap(name => {
      try {
        const record = JSON.parse(readFileSync(join(this.folder, name), 'utf8')) as TvRecord;
        return record.info?.id ? [{ ...EMPTY, ...record }] : [];
      } catch {
        return [];
      }
    });
  }
}
