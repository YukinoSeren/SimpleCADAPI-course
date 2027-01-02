import { queryUrl, pageHeaders } from './ai-preview';
import type { SectionQueryTransport } from './section';

// A page reload starts a new queue scope, even if the controller reuses e.g. "section-1".
// getRandomValues also works when the editor is served over plain HTTP on a LAN.
const clientSession = crypto.getRandomValues(new Uint32Array(4)).join('-');

export const querySectionContours: SectionQueryTransport = async (request, signal) => {
  const response = await fetch(queryUrl(request.binding_id,'section/contours'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sca-Client-Session': clientSession, ...(request.binding_id.startsWith('ai-') ? pageHeaders : {}) },
    body: JSON.stringify(request),
    signal,
  });

  // 422 and 500 carry classified results. Keep their counts, message and echoed identity
  // for S-03, which checks staleness before validating the payload. Null means invalid wire data.
  const reply: unknown = await response.json().catch((error: unknown) => {
    if (error instanceof SyntaxError) return null;
    throw error;
  });
  if (!reply || typeof reply !== 'object' || !('ok' in reply)) return null;
  if (reply.ok) return response.status === 200 ? reply : null;
  if (!('section_status' in reply)) return response.ok ? null : reply;
  const failureStatus = reply.section_status === 'solve_failed' ? 500 : 422;
  return response.status === failureStatus ? reply : null;
};
