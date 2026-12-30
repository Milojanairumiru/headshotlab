import { onRequest as handleApi } from './functions/api/[[path]].js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    // Route all API requests to the shared handler
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      return handleApi({ request, env, ctx });
    }

    // Serve root and friendly page aliases without triggering .html redirects
    if (pathname === '/') {
      const target = new URL('/index.html', url.origin);
      return env.ASSETS.fetch(new Request(target, request));
    }
    if (pathname === '/portal' || pathname === '/portal/') {
      const target = new URL('/track.html', url.origin);
      return env.ASSETS.fetch(new Request(target, request));
    }
    if (pathname === '/admin' || pathname === '/admin/') {
      const target = new URL('/admin.html', url.origin);
      return env.ASSETS.fetch(new Request(target, request));
    }

    // Serve static assets
    return env.ASSETS.fetch(request);
  }
};
