import { authenticate, isBlockedUrl } from '../lib/auth.js';

// Pulls the post's real headings and text from the WordPress REST API so the generator works from the actual post.
async function fetchPostText(postUrl) {
  try {
    if (!postUrl || isBlockedUrl(postUrl)) return '';
    const u = new URL(postUrl);
    const slug = u.pathname.split('/').filter(Boolean).pop();
    if (!slug) return '';
    const r = await fetch(`${u.origin}/wp-json/wp/v2/posts?slug=${encodeURIComponent(slug)}&_fields=content`, { headers: { 'User-Agent': 'BlogAuditTool/1.0' }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) return '';
    const html = (await r.json())?.[0]?.content?.rendered || '';
    return html.replace(/<h([1-6])[^>]*>/gi, '\n## ').replace(/<\/h[1-6]>/gi, '\n').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/[ \t]{2,}/g, ' ').replace(/\n\s*\n+/g, '\n').trim().slice(0, 14000);
  } catch (e) { return ''; }
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const auth = await authenticate(req, res, { access: 'reports' });
  if (!auth) return;
  const { idea, postTitle, postUrl, summary } = req.body;
  const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
  if (!ANTHROPIC_API_KEY) return res.status(500).json({ error: 'API key not configured' });
  try {
    const postText = await fetchPostText(postUrl);
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        max_tokens: 6000,
        thinking: { type: 'between_tools' },
        output_config: { effort: 'medium' },
        messages: [{
          role: 'user',
          content: `You are helping a travel blogger update her post titled "${postTitle}" at ${postUrl}.
Match the blog's existing tone: casual first-person, discovery energy, direct practical advice, no generic filler, no prices.
SEO task: ${idea}
Post context: ${summary || ''}
WRITING STYLE: sound like a real person, not AI. Avoid stock phrases such as "heartbeat of", "ducking into", "nestled", "tapestry of", "vibrant", "bustling", "a feast for the senses", "a symphony of", "melting pot", "step back in time", "a testament to", "delve", "embark on", "immerse yourself", "unforgettable", "look no further", and "it's not just X, it's Y". No em dashes.
${postText ? `FULL POST TEXT (section headings marked with ##). Use ONLY this for tour names, details and answers. Do not invent placeholder items, and never say you cannot see the post:\n${postText}` : 'The post text could not be loaded, so base the content only on the task and context above, and do not invent specific names or facts.'}
Generate the requested content (table, FAQ, schema, heading, meta description, etc.) ready to copy-paste into WordPress. For tables use simple HTML. For FAQ use H3 headings with paragraph answers matching the blog's voice. For schema markup provide the JSON-LD script tag. Output ONLY the requested content, with no introduction, no checklists and no offers of further help. If something needs the blogger's attention, add at most one short line starting with "Note:" at the end. A meta description must be 155 characters or fewer, and you must count them. Keep it concise and useful.`
        }]
      }),
      signal: AbortSignal.timeout(30000),
    });
    const data = await response.json();
    if (!response.ok) return res.status(200).json({ generated: 'Could not generate content (' + (data.error?.message || response.status) + ').' });
    const textBlock = (data.content || []).filter(b => b.type === 'text').pop();
    const generated = textBlock?.text || 'Could not generate content.';
    return res.status(200).json({ generated });
  } catch(e) {
    return res.status(500).json({ error: e.message });
  }
}
