import type { Context } from 'hono';
import type { Env } from '../../index';

/** Minimal Hono context for calling a worker-api handler directly and reading back its JSON reply. */
export function mockWorkerCtx(body: unknown): {
  ctx: Context<{ Bindings: Env }>;
  result: () => { body: unknown; status: number };
} {
  let captured: { body: unknown; status: number } = { body: undefined, status: 200 };
  const ctx = {
    req: { json: async () => body, method: 'POST', path: '/', raw: new Request('http://localhost/') },
    var: {},
    get: () => undefined,
    set: () => undefined,
    json: (b: unknown, status?: number) => {
      captured = { body: b, status: status ?? 200 };
      return captured as unknown as Response;
    },
  } as unknown as Context<{ Bindings: Env }>;
  return { ctx, result: () => captured };
}
