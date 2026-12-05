import { Hono } from 'hono';
import { fetchAndExtractWebpage, searchPublicWeb } from '../../services/web-research/index.ts';
import { requireAuth } from '../middleware/authMiddleware.ts';
import { readJsonBody } from '../runtime/requestHelpers.ts';
import type { HonoAppEnv } from '../runtime/types.ts';
import { getCapabilitySnapshot } from '../services/capabilityService.ts';

const researchRoutes = new Hono<HonoAppEnv>();
researchRoutes.use('*', requireAuth);

researchRoutes.post('/fetch', async (c) => {
  const snapshot = await getCapabilitySnapshot();
  const cap = snapshot.capabilities.find((entry) => entry.id === 'web_research');
  if (!cap || (cap.status !== 'available' && cap.status !== 'available_with_limitations')) {
    return c.json({ error: cap?.reason || 'Web research disabled.', code: 'SERVICE_OFFLINE' }, 503);
  }

  const { url } = await readJsonBody<{ url?: string }>(c);
  if (!url) {
    return c.json({ error: 'Public HTTP/HTTPS URL is required.', code: 'VALIDATION_ERROR' }, 400);
  }

  try {
    const result = await fetchAndExtractWebpage(String(url));
    return c.json({ source: result });
  } catch (err) {
    return c.json(
      {
        error: err instanceof Error ? err.message : 'Unable to fetch public webpage.',
        code: 'WEB_FETCH_ERROR',
      },
      400
    );
  }
});

researchRoutes.post('/search', async (c) => {
  const snapshot = await getCapabilitySnapshot();
  const cap = snapshot.capabilities.find((entry) => entry.id === 'web_research');
  if (!cap || (cap.status !== 'available' && cap.status !== 'available_with_limitations')) {
    return c.json({ error: cap?.reason || 'Web research disabled.', code: 'SERVICE_OFFLINE' }, 503);
  }

  const { query } = await readJsonBody<{ query?: string }>(c);
  if (!query || !String(query).trim()) {
    return c.json({ error: 'Search query is required.', code: 'VALIDATION_ERROR' }, 400);
  }

  try {
    const results = await searchPublicWeb(String(query));
    return c.json({ query: String(query), results, retrievedAt: new Date().toISOString() });
  } catch (err) {
    return c.json(
      {
        error: err instanceof Error ? err.message : 'Web search failed or offline.',
        code: 'WEB_SEARCH_ERROR',
      },
      503
    );
  }
});

export default researchRoutes;
