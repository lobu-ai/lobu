/** Raw walks over a polyglot AST, shared by the SQL guards and column inference. */

/** Pull a bare identifier string out of polyglot's `{ name, quoted }` shapes. */
export function identName(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    if (typeof o.name === 'string') return o.name;
    if (o.name && typeof o.name === 'object') return identName(o.name);
    if (o.this) return identName(o.this);
  }
  return null;
}

/**
 * Visit every object node in the raw AST graph. Iterative (stack) traversal,
 * NOT recursion: a recursion depth-cap would fail OPEN — a deeply-nested
 * `public.oauth_tokens` past the cap would slip past a guard and bypass
 * scoping. The `seen` set bounds the walk on cyclic graphs.
 */
export function visitAstNodes(
  root: unknown,
  visit: (node: Record<string, unknown>) => void
): void {
  const seen = new Set<object>();
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    if (!Array.isArray(node)) visit(node as Record<string, unknown>);
    for (const child of Object.values(node)) stack.push(child);
  }
}
