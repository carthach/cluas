// Cloudflare Worker: CORS proxy for the Luas forecast API (for GitHub Pages hosting).
// Deploy: dash.cloudflare.com → Workers → Create → paste this → Deploy.
// Set ALLOWED_ORIGIN to your Pages origin, e.g. https://<you>.github.io
const ALLOWED_ORIGIN = '*';
const BASE = 'https://luasforecasts.rpa.ie/xml/get.ashx';

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const cors = {
      'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
    };
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });

    let params, ttl;
    if (url.pathname === '/api/list') {
      params = 'action=list&encrypt=false'; ttl = 86400;
    } else if (url.pathname === '/api/forecast') {
      const stop = (url.searchParams.get('stop') || '').toUpperCase();
      if (!/^[A-Z]{2,4}$/.test(stop)) return new Response('bad stop', { status: 400, headers: cors });
      params = `action=forecast&stop=${stop}&encrypt=false`; ttl = 10;
    } else {
      return new Response('not found', { status: 404, headers: cors });
    }

    const upstream = await fetch(`${BASE}?${params}`, { cf: { cacheTtl: ttl, cacheEverything: true } });
    return new Response(upstream.body, {
      status: upstream.status,
      headers: { ...cors, 'Content-Type': 'text/xml; charset=utf-8', 'Cache-Control': `public, max-age=${ttl}` },
    });
  },
};
