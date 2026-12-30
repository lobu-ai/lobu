import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {
  compileSchemaWithoutCoercion,
  createSchemaCompiler,
  formatAjvError,
} from '../utils/ajv-singleton';
import { TARGET_FIELD } from '../authz/policy-conditions';
import { expectedShapeHint } from './input-shape-hint';
import type { OperationDescriptor } from './types';
import { getErrorMessage } from '@lobu/core';

// MCP tools can declare JSON Schema 2020-12. The shared draft-07 compiler has
// no meta-schema for that `$schema` and throws on compile, which rejected
// every call to such a tool. Compile those with the 2020-12 validator so its
// keywords (`prefixItems`, `items: false`, ...) stay enforced, while schemas
// that don't declare it keep their draft-07 semantics.
const compileSchema2020 = createSchemaCompiler(() => {
  const ajv = new Ajv2020({ allErrors: false, strict: false, coerceTypes: false });
  addFormats(ajv);
  return ajv;
});

export function validateOperationInput(
  operation: OperationDescriptor,
  input: Record<string, unknown>
): string | null {
  // Policy rules read this key as what Lobu looked up, so no caller may supply it.
  if (Object.hasOwn(input, TARGET_FIELD)) return `"${TARGET_FIELD}" is set by Lobu and can't be part of the input`;
  const schema = operation.input_schema;
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return null;

  try {
    const compile = schema.$schema === 'https://json-schema.org/draft/2020-12/schema'
      || schema.$schema === 'https://json-schema.org/draft/2020-12/schema#'
      ? compileSchema2020
      : compileSchemaWithoutCoercion;
    const validate = compile(schema);
    if (validate(input)) return null;
    const firstError = validate.errors?.[0];
    if (!firstError) return 'input does not match operation schema';
    const message = formatAjvError(firstError);
    const hint = expectedShapeHint(schema, firstError.instancePath);
    return hint ? `${message}; ${hint}` : message;
  } catch (error) {
    return `operation input schema is invalid: ${getErrorMessage(error)}`;
  }
}
