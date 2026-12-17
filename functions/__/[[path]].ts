import { runWithRequestEnv } from '../../server/env.ts';
import { handleGoogleProxyRoute } from '../_shared/proxy.ts';
import type { PagesContext } from '../_shared/types.ts';

export async function onRequest(context: PagesContext): Promise<Response> {
  return runWithRequestEnv(context.env, () => handleGoogleProxyRoute(context.request, context.env));
}
