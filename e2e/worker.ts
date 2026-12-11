// Cloudflare Worker running the same smoke steps: `wrangler dev` in local mode, then GET /.
// 200 with the summary as JSON, 500 with the failure message.
import { runSmoke, type SmokeEnv } from './steps.ts';

export default {
  async fetch(_request: Request, env: SmokeEnv): Promise<Response> {
    const started = Date.now();
    try {
      const result = await runSmoke(env, () => {});
      return Response.json({ ok: true, ...result, seconds: (Date.now() - started) / 1000 });
    } catch (error) {
      return Response.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 500 });
    }
  },
};
