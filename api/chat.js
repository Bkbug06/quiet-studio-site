// Chat assistant for the website. Needs ANTHROPIC_API_KEY in the Vercel project settings.
// Optional: CHAT_MODEL picks another Claude model. Without a key the page uses its built-in answers.
import Anthropic from '@anthropic-ai/sdk';
import { SYSTEM } from './_facts.js';

export const maxDuration = 30;

const MODEL = process.env.CHAT_MODEL || 'claude-haiku-5-5';
const MAX_CHARS = 500;      // one question
const MAX_REPLY = 1500;     // one earlier answer sent back as context
const MAX_MESSAGES = 15;    // the last 7 exchanges and the new question
const MAX_BODY = 20000;
const PER_VISITOR = 15;     // questions in each window
const PER_INSTANCE = 300;   // all visitors together in each window
const WINDOW = 10 * 60 * 1000;

// Counters live in one server instance, so they slow abuse down but are not exact.
// The firewall rule on /api/chat and the prepaid balance are the firm limits.
let windowStart = 0, total = 0, seen = new Map();
function overLimit(ip) {
  const now = Date.now();
  if (now - windowStart > WINDOW) { windowStart = now; total = 0; seen = new Map(); }
  const mine = (seen.get(ip) || 0) + 1;
  seen.set(ip, mine);
  if (mine > PER_VISITOR) return true;
  return ++total > PER_INSTANCE;
}

const json = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
const ready = () => Boolean(process.env.ANTHROPIC_API_KEY);

function sameSite(request) {
  try { return new URL(request.headers.get('origin')).host === request.headers.get('host'); } catch { return false; }
}

// Returns clean, alternating messages that end with a question, or null.
function readMessages(input) {
  if (!Array.isArray(input) || !input.length || input.length > 100) return null;
  const list = input.slice(-MAX_MESSAGES);
  while (list[0]?.role === 'assistant') list.shift();
  if (list.length % 2 === 0) return null;
  const out = [];
  for (const [i, m] of list.entries()) {
    const role = i % 2 ? 'assistant' : 'user';
    if (m?.role !== role || typeof m.content !== 'string') return null;
    const content = m.content.trim();
    if (!content || content.length > (role === 'user' ? MAX_CHARS : MAX_REPLY)) return null;
    out.push({ role, content });
  }
  return out;
}

export function GET() {
  return json({ ready: ready() });
}

export async function POST(request) {
  if (!ready()) return json({ error: 'off' }, 503);
  if (!sameSite(request)) return json({ error: 'origin' }, 403);
  const raw = await request.text();
  if (raw.length > MAX_BODY) return json({ error: 'invalid' }, 413);
  let messages = null;
  try { messages = readMessages(JSON.parse(raw).messages); } catch { /* handled below */ }
  if (!messages) return json({ error: 'invalid' }, 400);
  const ip = request.headers.get('x-real-ip') || request.headers.get('x-forwarded-for')?.split(',')[0].trim() || 'unknown';
  if (overLimit(ip)) return json({ error: 'busy' }, 429);

  try {
    const client = new Anthropic({ maxRetries: 1, timeout: 20000 });
    const reply = await client.messages.create({
      model: MODEL,
      max_tokens: 1200,
      output_config: { effort: 'low' },
      system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
      messages,
    });
    const text = reply.content.filter(b => b.type === 'text').map(b => b.text).join('').trim();
    if (reply.stop_reason === 'refusal' || !text) return json({ error: 'unanswered' }, 422);
    return json({ reply: text.slice(0, MAX_REPLY) });
  } catch (error) {
    if (error instanceof Anthropic.RateLimitError) return json({ error: 'busy' }, 429);
    // Status only: visitors' questions stay out of the logs.
    console.error('chat failed', error instanceof Anthropic.APIError ? error.status : error?.name);
    return json({ error: 'failed' }, 502);
  }
}
