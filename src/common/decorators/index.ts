import { SetMetadata, UseInterceptors, applyDecorators, createParamDecorator, type ExecutionContext } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiConsumes } from '@nestjs/swagger';
import type { Permission } from '@docchase/shared';
import type { Request } from 'express';
import multer from 'multer';
import { randomUUID } from 'node:crypto';
import { AppConfig, loadEnv } from '../../config/app-config';
import type { AuthContext, PortalContext } from '../context';
import path from 'node:path';

export type AppRequest = Request & { auth?: AuthContext; portal?: PortalContext };
export const PUBLIC = 'public';
export const NO_ORG = 'no-org';
export const PERMISSIONS_KEY = 'permissions';
export const PORTAL = 'portal';

/** No staff session required. */
export const Public = () => SetMetadata(PUBLIC, true);
/** Works for signed-in users who do not belong to an organization yet. */
export const AllowNoOrganization = () => SetMetadata(NO_ORG, true);
/** Requires a restricted client portal session instead of a staff session. */
export const PortalAccess = () => SetMetadata(PORTAL, true);
/** The member needs at least one of the listed permissions. */
export const Requires = (...permissions: Permission[]) => SetMetadata(PERMISSIONS_KEY, permissions);
export const Ctx = createParamDecorator((_: unknown, c: ExecutionContext) => c.switchToHttp().getRequest<AppRequest>().auth);
export const Portal = createParamDecorator((_: unknown, c: ExecutionContext) => c.switchToHttp().getRequest<AppRequest>().portal);

/** Uploads land in the isolated temporary directory under a random name; the original filename is only metadata. */
export const UploadFile = () => {
  const config = new AppConfig(loadEnv());
  return applyDecorators(
    ApiConsumes('multipart/form-data'),
    UseInterceptors(FileInterceptor('file', {
      storage: multer.diskStorage({
        destination: (_req, _file, cb) => cb(null, path.join(config.storageRoot, 'temporary')),
        filename: (_req, _file, cb) => cb(null, `${randomUUID()}.upload`),
      }),
      limits: { fileSize: config.env.MAX_UPLOAD_MB * 1024 * 1024, files: 1, fields: 10, fieldSize: 10_000 },
    })),
  );
};
