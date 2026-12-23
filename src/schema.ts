import type { TSchema } from 'typebox';
import { ANY_JSON_VALUE, sanitizeToolSchema as sdkSanitizeToolSchema, type JsonSchema } from '@qiuyue-os/app-sdk';

export { ANY_JSON_VALUE };

/**
 * Normalize a JSON Schema / TypeBox tool schema for cross-provider compatibility.
 * Delegates to the canonical implementation in `@qiuyue-os/app-sdk`.
 */
export function sanitizeToolSchema<T extends TSchema = TSchema>(schema: T): T {
  return sdkSanitizeToolSchema(schema as unknown as JsonSchema) as unknown as T;
}
