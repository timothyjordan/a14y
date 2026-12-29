import { handleWorkerRequest, safePathname } from './lib/worker-handler';
import {
  DRAFT_SCORECARD_VERSION,
  PERMANENT_REDIRECTS,
} from './generated/worker-redirects';

const REDIRECT_CONFIG = {
  permanentRedirects: PERMANENT_REDIRECTS,
  draftScorecardVersion: DRAFT_SCORECARD_VERSION,
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await handleWorkerRequest(request, env, REDIRECT_CONFIG);
    } catch (error) {
      console.error(
        JSON.stringify({
          message: 'unhandled worker error',
          method: request.method,
          path: safePathname(request.url),
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return new Response('Internal Server Error', {
        status: 500,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }
  },
} satisfies ExportedHandler<Env>;
