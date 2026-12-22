import { Module } from '@nestjs/common';
import { ClientsController, ContactsController } from './clients.controller';
import { ClientsRepository } from './clients.repository';
import { ClientsService } from './clients.service';

@Module({ controllers: [ClientsController, ContactsController], providers: [ClientsService, ClientsRepository], exports: [ClientsService, ClientsRepository] })
export class ClientsModule {}
