import { Body, Injectable, Query, type PipeTransform } from '@nestjs/common';
import { ApiBody, ApiQuery } from '@nestjs/swagger';
import { z } from 'zod';
import { AppError } from './errors';

@Injectable()
export class ZodPipe implements PipeTransform {
  constructor(private readonly schema: z.ZodType) {}
  transform(value: unknown): unknown {
    const parsed = this.schema.safeParse(value ?? {});
    if (parsed.success) return parsed.data;
    const details = parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
    throw AppError.badRequest(details[0]?.message ?? 'Check the highlighted fields', details);
  }
}
type JsonSchema = { properties?: Record<string, object>; required?: string[] };
const jsonSchema = (schema: z.ZodType): JsonSchema => {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any', target: 'openapi-3.0' }) as JsonSchema & { $schema?: string };
  return rest;
};
/** Validates the body with zod and publishes the same schema to Swagger, so docs cannot drift from behaviour. */
export const ZBody = (schema: z.ZodType): ParameterDecorator => (target, key, index) => {
  Body(new ZodPipe(schema))(target, key, index);
  ApiBody({ schema: jsonSchema(schema) as never })(target, key!, Object.getOwnPropertyDescriptor(target, key!)!);
};
export const ZQuery = (schema: z.ZodType): ParameterDecorator => (target, key, index) => {
  Query(new ZodPipe(schema))(target, key, index);
  const js = jsonSchema(schema);
  for (const [name, prop] of Object.entries(js.properties ?? {})) {
    ApiQuery({ name, required: false, schema: prop as never })(target, key!, Object.getOwnPropertyDescriptor(target, key!)!);
  }
};
