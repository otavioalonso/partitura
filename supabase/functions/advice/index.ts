// Supabase Edge Function: turns a practice brief into advice.
// Deploy:  supabase functions deploy advice
// Secret:  supabase secrets set ANTHROPIC_API_KEY=...
// Only signed-in users can call it (Supabase checks the token before this runs).
import Anthropic from 'npm:@anthropic-ai/sdk@^1.25.0';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const SYSTEM =
  'You are an experienced piano teacher reading measurements from a student’s practice. ' +
  'Write plainly and warmly, in short paragraphs or a short list. Follow the rules stated in the brief.';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Use POST.' }, 405);

  let brief: unknown;
  try {
    brief = (await req.json()).brief;
  } catch {
    return json({ error: 'The request body must be JSON.' }, 400);
  }
  if (typeof brief !== 'string' || brief.length < 100 || brief.length > 60000) {
    return json({ error: 'The brief is missing or has an unexpected size.' }, 400);
  }
  const apiKey = Deno.env.get('ANTHROPIC_API_KEY');
  if (!apiKey) return json({ error: 'The function has no ANTHROPIC_API_KEY secret set.' }, 500);

  const client = new Anthropic({ apiKey });
  try {
    const response = await client.beta.messages.create({
      model: 'claude-opus-5-6',
      max_tokens: 16000,
      // If the model declines, the API retries on a fallback model in the same call.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'medium' },
      system: SYSTEM,
      messages: [{ role: 'user', content: brief }],
    });
    if (response.stop_reason === 'refusal') return json({ error: 'The model declined to answer this brief.' }, 422);
    const text = response.content.map((b) => (b.type === 'text' ? b.text : '')).join('').trim();
    if (!text) return json({ error: 'The model returned no text.' }, 502);
    return json({ text, model: response.model });
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError) return json({ error: 'The Anthropic API key was rejected.' }, 500);
    if (error instanceof Anthropic.RateLimitError) return json({ error: 'The model is busy. Try again in a minute.' }, 429);
    if (error instanceof Anthropic.APIError) return json({ error: `The model request failed (${error.status}).` }, 502);
    return json({ error: 'The model request failed.' }, 502);
  }
});
