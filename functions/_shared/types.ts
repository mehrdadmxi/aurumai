export interface PagesAssetsFetcher {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export type PagesEnv = Record<string, unknown> & {
  ASSETS?: PagesAssetsFetcher;
  FIREBASE_AUTH_UPSTREAM?: string;
  ADMIN_USERNAME?: string;
  ADMIN_PASSWORD?: string;
  ADMIN_SECRET?: string;
};

export interface PagesContext<Env extends PagesEnv = PagesEnv> {
  request: Request;
  env: Env;
  params: Record<string, string | string[]>;
  waitUntil(promise: Promise<unknown>): void;
  next(input?: Request | string, init?: RequestInit): Promise<Response>;
}
