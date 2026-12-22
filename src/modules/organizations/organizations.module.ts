import { Global, Module } from '@nestjs/common';
import { OrganizationsController } from './organizations.controller';
import { OrganizationsRepository } from './organizations.repository';
import { OrganizationsService } from './organizations.service';

@Global()
@Module({ controllers: [OrganizationsController], providers: [OrganizationsService, OrganizationsRepository], exports: [OrganizationsRepository, OrganizationsService] })
export class OrganizationsModule {}
