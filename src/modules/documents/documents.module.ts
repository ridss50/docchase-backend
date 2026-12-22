import { Module } from '@nestjs/common';
import { RequestStateModule } from '../requests/request-state.module';
import { DocumentAnalysisService } from './analysis.service';
import { DocumentsController } from './documents.controller';
import { DocumentsRepository } from './documents.repository';
import { DocumentsService } from './documents.service';

@Module({ imports: [RequestStateModule], controllers: [DocumentsController], providers: [DocumentsService, DocumentsRepository, DocumentAnalysisService], exports: [DocumentsService, DocumentsRepository, DocumentAnalysisService] })
export class DocumentsModule {}
