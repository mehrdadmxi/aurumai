import type { PagesContext } from './_shared/types.ts';

export async function onRequestGet(context: PagesContext): Promise<Response> {
  const url = new URL('/aurum-logo-120.png', context.request.url);
  if (!context.env?.ASSETS) {
    return new Response('Logo asset unavailable.', { status: 404 });
  }
  const assetRes = await context.env.ASSETS.fetch(new Request(url.toString()));
  if (!assetRes.ok) {
    return new Response('Logo not found.', { status: assetRes.status });
  }
  const headers = new Headers(assetRes.headers);
  headers.set('Content-Disposition', 'attachment; filename="aurum-logo-120.png"');
  return new Response(assetRes.body, {
    status: 200,
    headers,
  });
}
