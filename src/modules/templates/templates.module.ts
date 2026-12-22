import { Module } from '@nestjs/common';
import { TemplatesController, UploadsController } from './templates.controller';
import { TemplatesRepository } from './templates.repository';
import { TemplatesService } from './templates.service';

@Module({ controllers: [TemplatesController, UploadsController], providers: [TemplatesService, TemplatesRepository], exports: [TemplatesService] })
export class TemplatesModule {}
