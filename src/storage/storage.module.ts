import { Global, Logger, Module } from '@nestjs/common';
import { AppConfig } from '../config/app-config';
import { FileInspector, MalwareScanner, NoMalwareScanner } from './file-inspector';
import { R2FileStorage } from './r2-storage.service';
import { FileStorage, LocalFileStorage } from './storage.service';

/** STORAGE_PROVIDER picks the implementation. Configuration validation has already refused an incomplete R2 setup. */
export const createFileStorage = (config: AppConfig): FileStorage => {
  if (config.env.STORAGE_PROVIDER === 'r2') return new R2FileStorage(config);
  if (config.isProduction) new Logger('Storage').warn(`STORAGE_PROVIDER=local in production: documents are kept in ${config.storageRoot} and are lost if that disk is not persistent`);
  return new LocalFileStorage(config);
};

@Global()
@Module({
  providers: [FileInspector, { provide: FileStorage, useFactory: createFileStorage, inject: [AppConfig] }, { provide: MalwareScanner, useClass: NoMalwareScanner }],
  exports: [FileInspector, FileStorage],
})
export class StorageModule {}
