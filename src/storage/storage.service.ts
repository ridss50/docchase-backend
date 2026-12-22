import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { AppConfig } from '../config/app-config';

/** Everything the application needs from file storage. Another backend only has to implement this class. */
export abstract class FileStorage {
  /** Moves a temporary file into permanent storage and returns its generated key. */
  abstract store(organizationId: string, temporaryPath: string): Promise<string>;
  abstract storeBuffer(organizationId: string, data: Buffer): Promise<string>;
  abstract open(key: string): Promise<{ stream: Readable; size: number }>;
  abstract read(key: string): Promise<Buffer>;
  abstract remove(key: string): Promise<void>;
  abstract cleanTemporary(olderThanMs: number): Promise<number>;
}

const KEY = /^[0-9a-f-]{36}\/\d{4}\/[0-9a-f-]{36}$/;

@Injectable()
export class LocalFileStorage extends FileStorage implements OnModuleInit {
  private readonly uploads: string;
  private readonly temporary: string;
  constructor(private readonly config: AppConfig) {
    super();
    this.uploads = path.join(config.storageRoot, 'uploads');
    this.temporary = path.join(config.storageRoot, 'temporary');
  }
  async onModuleInit(): Promise<void> {
    for (const dir of ['uploads', 'temporary', 'exports', 'quarantine']) await fs.mkdir(path.join(this.config.storageRoot, dir), { recursive: true });
  }
  /** Keys are generated here and re-checked on every use, so a tampered key cannot leave the uploads directory. */
  private resolve(key: string): string {
    if (!KEY.test(key)) throw new Error('Invalid storage key');
    return path.join(this.uploads, key);
  }
  private async allocate(organizationId: string): Promise<{ key: string; target: string }> {
    const key = `${organizationId}/${new Date().getUTCFullYear()}/${randomUUID()}`;
    const target = this.resolve(key);
    await fs.mkdir(path.dirname(target), { recursive: true });
    return { key, target };
  }
  async store(organizationId: string, temporaryPath: string): Promise<string> {
    const { key, target } = await this.allocate(organizationId);
    await fs.rename(temporaryPath, target);
    return key;
  }
  async storeBuffer(organizationId: string, data: Buffer): Promise<string> {
    const { key, target } = await this.allocate(organizationId);
    await fs.writeFile(target, data, { flag: 'wx' });
    return key;
  }
  async open(key: string): Promise<{ stream: Readable; size: number }> {
    const target = this.resolve(key);
    const { size } = await fs.stat(target);
    return { stream: createReadStream(target), size };
  }
  async read(key: string): Promise<Buffer> { return fs.readFile(this.resolve(key)); }
  async remove(key: string): Promise<void> { await fs.rm(this.resolve(key), { force: true }); }
  async cleanTemporary(olderThanMs: number): Promise<number> {
    let removed = 0;
    for (const name of await fs.readdir(this.temporary)) {
      if (!name.endsWith('.upload')) continue;
      const file = path.join(this.temporary, name);
      const stat = await fs.stat(file).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > olderThanMs) { await fs.rm(file, { force: true }); removed++; }
    }
    return removed;
  }
}
