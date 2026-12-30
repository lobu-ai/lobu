/**
 * Server-side JSON Schema compilation.
 *
 * The construction + error formatting live in `@lobu/core/ajv` (shared with
 * the CLI's `lobu apply` connector-config validation). This module pins the
 * server's options and caches compiled validators.
 *
 * `allErrors` is intentionally OFF (fail-fast). These instances validate
 * UNTRUSTED metadata from agent tool calls and the public REST surface; with
 * `allErrors: true` an adversary can craft an object that forces AJV to
 * allocate an unbounded number of error objects (CWE-400 / CodeQL
 * `js/resource-exhaustion-from-deep-object-traversal`). Reporting only the
 * first error caps that cost while still giving callers actionable feedback.
 * Callers additionally bound the input via `exceedsValidationLimits` before
 * calling `validate` (see metadata-limits.ts).
 */

import { createAjv } from "@lobu/core/ajv";
import type Ajv from "ajv";
import type { ValidateFunction } from "ajv";

export { formatAjvError } from "@lobu/core/ajv";

const MAX_COMPILED_SCHEMAS = 500;

/**
 * Compile schemas that are parsed fresh from the DB on every call. AJV keys its
 * own cache by object identity, so a shared instance would retain a validator
 * per call and throw on the second sight of an `$id`. Validators are cached here
 * by serialized schema instead, each compiled on its own instance: that keeps an
 * `$id` private to its schema and leaves nothing behind once evicted.
 *
 * A returned validator is shared: read `validate.errors` before any `await`.
 */
export function createSchemaCompiler(
	create: () => Pick<Ajv, "compile">,
): (schema: Record<string, unknown>) => ValidateFunction {
	const validators = new Map<string, ValidateFunction>();
	return (schema) => {
		const key = JSON.stringify(schema);
		let validate = validators.get(key);
		if (!validate) {
			validate = create().compile(schema);
			if (validators.size >= MAX_COMPILED_SCHEMAS) {
				validators.delete(validators.keys().next().value!);
			}
			validators.set(key, validate);
		}
		return validate;
	};
}

/** Coerces primitives in place; callers persist the coerced document. */
export const compileSchema = createSchemaCompiler(() =>
	createAjv({ allErrors: false, strict: false, coerceTypes: true }),
);

/** Never changes the validated document. */
export const compileSchemaWithoutCoercion = createSchemaCompiler(() =>
	createAjv({ allErrors: false, strict: false, coerceTypes: false }),
);
