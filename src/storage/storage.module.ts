import { Global, Module } from '@nestjs/common';
import { FileInspector, MalwareScanner, NoMalwareScanner } from './file-inspector';
import { FileStorage, LocalFileStorage } from './storage.service';

@Global()
@Module({
  providers: [FileInspector, { provide: FileStorage, useClass: LocalFileStorage }, { provide: MalwareScanner, useClass: NoMalwareScanner }],
  exports: [FileInspector, FileStorage],
})
export class StorageModule {}
