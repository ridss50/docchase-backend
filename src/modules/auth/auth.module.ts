import { Module } from '@nestjs/common';
import { AuthController, ProfileController } from './auth.controller';
import { AuthService } from './auth.service';

@Module({ controllers: [AuthController, ProfileController], providers: [AuthService], exports: [AuthService] })
export class AuthModule {}
