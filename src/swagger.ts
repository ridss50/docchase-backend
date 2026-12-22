import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';

const ERRORS: Record<string, string> = { 400: 'Validation failed', 401: 'Not signed in', 403: 'Missing permission or CSRF token', 404: 'Not found, or not visible to you', 409: 'Conflicts with the current state', 422: 'Breaks a business rule', 429: 'Too many attempts' };

const buildOpenApi = (app: INestApplication): OpenAPIObject => {
  const config = new DocumentBuilder().setTitle('DocChase API').setVersion('1.0').addCookieAuth('docchase_session')
    .setDescription('Local API for DocChase. Staff endpoints use the docchase_session cookie; /portal endpoints use a restricted portal session. Changing requests need the X-CSRF-Token header returned by GET /auth/me or GET /portal/request. Response types are defined in packages/types.').build();
  const doc = SwaggerModule.createDocument(app, config);
  doc.components ??= {};
  doc.components.schemas = {
    ...doc.components.schemas,
    Error: { type: 'object', required: ['error'], properties: { error: { type: 'object', required: ['code', 'message'], properties: { code: { type: 'string' }, message: { type: 'string' }, requestId: { type: 'string' }, details: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, message: { type: 'string' } } } } } } } },
    Page: { type: 'object', required: ['data', 'meta'], properties: { data: { type: 'array', items: { type: 'object' } }, meta: { type: 'object', properties: { page: { type: 'integer' }, pageSize: { type: 'integer' }, total: { type: 'integer' }, totalPages: { type: 'integer' } } } } },
  };
  for (const path of Object.values(doc.paths)) {
    for (const op of Object.values(path) as { parameters?: { name?: string }[]; responses?: Record<string, unknown> }[]) {
      if (!op?.responses) continue;
      const paged = op.parameters?.some((p) => p.name === 'pageSize');
      if (paged) op.responses['200'] = { description: 'One page of results', content: { 'application/json': { schema: { $ref: '#/components/schemas/Page' } } } };
      for (const [code, description] of Object.entries(ERRORS)) op.responses[code] ??= { description, content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } };
    }
  }
  return doc;
};
export const setupSwagger = (app: INestApplication): void => { SwaggerModule.setup('api/docs', app, buildOpenApi(app), { swaggerOptions: { persistAuthorization: true, tagsSorter: 'alpha' } }); };
