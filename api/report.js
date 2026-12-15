import { authenticate } from '../lib/auth.js';
import { Redis } from '@upstash/redis';
let redis;
function getRedis() {
  if (!redis) {
    const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
    const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
    if (url && token) redis = new Redis({ url, token });
  }
  return redis;
}
const DIACRITIC_MARKS_RE = new RegExp('[' + String.fromCharCode(0x0300) + '-' + String.fromCharCode(0x036f) + ']', 'g');
function normalizeVenueName(name) {
  return (name || '')
    .normalize('NFD').replace(DIACRITIC_MARKS_RE, '') // strip accents/diacritics (č->c, š->s, é->e, etc.) before comparing
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}
function levenshtein(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = a[i - 1] === b[j - 1]
        ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[m][n];
}
// Two tokens count as "the same word" if they're identical, or differ by at most one
// character on a word long enough that a single-letter difference is clearly a spelling
// variant (e.g. "spilja" vs "spila") rather than a genuinely different short word.
function tokensMatch(t1, t2) {
  if (t1 === t2) return true;
  const maxLen = Math.max(t1.length, t2.length);
  return maxLen >= 5 && levenshtein(t1, t2) <= 1;
}
// The AI writes quickReferenceLists and seoQuickWins before the Google Places closure check
// has run, so it has no way to know that a venue it just recommended is actually closed.
// This scrubs any confirmed-closed venue name back out of those two fields after the fact,
// so a report never tells a VA to add schema markup or a "top restaurants" callout for a
// place that's already been flagged elsewhere in the same report as permanently/temporarily closed.
function stripClosedVenueMentions(report, closedVenueNames) {
  if (!closedVenueNames.length) return;
  const closedKeys = closedVenueNames.map(v => normalizeVenueName(v)).filter(Boolean);
  const mentionsClosedVenue = (text) => {
    const nt = normalizeVenueName(text || '');
    return !!nt && closedKeys.some(k => nt.includes(k));
  };
  const scrubText = (text) => {
    let cleaned = text;
    closedVenueNames.forEach(name => {
      cleaned = cleaned.replace(new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '');
    });
    return cleaned
      .replace(/,\s*,/g, ',')
      .replace(/\(\s*,?\s*\)/g, '')
      .replace(/,\s*\)/g, ')')
      .replace(/,\s*and\s*\)/gi, ')')
      .replace(/\s{2,}/g, ' ')
      .replace(/,\s*$/, '')
      .trim();
  };
  if (Array.isArray(report.quickReferenceLists)) {
    report.quickReferenceLists = report.quickReferenceLists
      .map(list => ({ ...list, items: (list.items || []).filter(item => !mentionsClosedVenue(item)) }))
      .filter(list => list.items.length > 0);
  }
  if (Array.isArray(report.seoQuickWins)) {
    report.seoQuickWins = report.seoQuickWins
      .map(win => {
        const ideaText = typeof win === 'string' ? win : win?.idea;
        if (!ideaText || !mentionsClosedVenue(ideaText)) return win;
        const cleaned = scrubText(ideaText);
        return typeof win === 'string' ? cleaned : { ...win, idea: cleaned };
      })
      .filter(win => {
        const ideaText = typeof win === 'string' ? win : win?.idea;
        return !!ideaText && ideaText.replace(/[^a-z0-9]/gi, '').length > 0;
      });
  }
}
// Rough name-similarity check so a rename (business still open, different name) doesn't
// silently pass as "open" - Places will often fuzzy-match the old name to whatever now
// occupies that address, returning an "operational" status for a place that isn't the one
// the post is naming. Token overlap is crude but cheap and reuses the same API response.
// Google Maps returns names in the user's language, so "Museo de la Vid y el Vino" comes back as
// "Museum of the Vine and Wine". That's a translation, not a rename. Map common Spanish/Portuguese/
// French/Italian venue words to English before comparing, and ignore filler words.
const VENUE_TRANSLATIONS = {
  museo:'museum', museu:'museum', musee:'museum', catedral:'cathedral', cattedrale:'cathedral', cathedrale:'cathedral',
  iglesia:'church', igreja:'church', eglise:'church', chiesa:'church', nuestra:'our', senora:'lady', virgen:'virgin',
  vid:'vine', vino:'wine', vinos:'wine', vin:'wine', vinho:'wine', bodega:'winery', bodegas:'winery', vina:'winery', vinedo:'vineyard',
  helado:'ice', helados:'ice', heladeria:'ice', gelateria:'ice', glace:'ice', cream:'ice', creme:'ice',
  quebrada:'ravine', cascada:'waterfall', cascata:'waterfall', cachoeira:'waterfall', cascade:'waterfall', catarata:'waterfall',
  plaza:'square', praca:'square', place:'square', piazza:'square', parque:'park', parc:'park', playa:'beach', praia:'beach',
  mercado:'market', marche:'market', mercato:'market', hostal:'hostel', hospedaje:'hostel', albergue:'hostel',
  hotel:'hotel', casa:'house', restaurante:'restaurant', ristorante:'restaurant', cerveceria:'brewery', cafeteria:'cafe',
  castillo:'castle', castelo:'castle', chateau:'castle', castello:'castle', puente:'bridge', ponte:'bridge', pont:'bridge',
  mirador:'viewpoint', cerro:'hill', monte:'mountain', lago:'lake', lac:'lake', rio:'river', isla:'island', ilha:'island',
  garganta:'throat', diablo:'devil', anfiteatro:'amphitheater', amphitheatre:'amphitheater', amphitheater:'amphitheater',
};
const VENUE_FILLER = new Set(['de','del','la','el','las','los','le','les','the','of','and','y','e','et','da','do','di','a','en','in','at','by','cafayate']);
function translateVenueTokens(n) {
  return n.split(' ').filter(t => t && !VENUE_FILLER.has(t)).map(t => VENUE_TRANSLATIONS[t] || t).join(' ');
}
function venueNameSimilarity(a, b) {
  const rawA = normalizeVenueName(a), rawB = normalizeVenueName(b);
  const na = translateVenueTokens(rawA), nb = translateVenueTokens(rawB);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.includes(nb) || nb.includes(na)) return 0.85;
  const tokensA = na.split(' ').filter(t => t.length > 1);
  const tokensB = nb.split(' ').filter(t => t.length > 1);
  if (!tokensA.length || !tokensB.length) return 0;
  const overlap = tokensA.filter(ta => tokensB.some(tb => tokensMatch(ta, tb))).length;
  return overlap / Math.max(tokensA.length, tokensB.length);
}
async function checkVenueStatus(venueName, location) {
  const apiKey = process.env.GOOGLE_PLACES_API_KEY;
  if (!apiKey) return { venue: venueName, status: 'unknown', flag: false };
  try {
    const searchRes = await fetch('https://places.googleapis.com/v1/places:searchText', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask': 'places.id,places.displayName,places.businessStatus,places.formattedAddress,places.location',
      },
      body: JSON.stringify({ textQuery: `${venueName} ${location}`, maxResultCount: 1 }),
      signal: AbortSignal.timeout(8000),
    });
    if (!searchRes.ok) return { venue: venueName, status: 'unknown', flag: false };
    const data = await searchRes.json();
    const place = data.places?.[0];
    if (!place) return { venue: venueName, status: 'not_found', flag: false };
    const status = place.businessStatus;
    const displayName = place.displayName?.text || venueName;
    const isClosed = status === 'CLOSED_PERMANENTLY' || status === 'CLOSED_TEMPORARILY';
    const possibleRename = !isClosed && venueNameSimilarity(venueName, displayName) < 0.4;
    return {
      venue: venueName,
      displayName,
      address: place.formattedAddress || '',
      // Provenance: these come straight from the Places API, not from the AI.
      placeId: place.id || '',
      businessStatus: status || '',
      lat: place.location?.latitude, lng: place.location?.longitude,
      fetchedAt: new Date().toISOString(),
      status: isClosed ? (status === 'CLOSED_PERMANENTLY' ? 'permanently_closed' : 'temporarily_closed') : (possibleRename ? 'possible_rename' : (status === 'OPERATIONAL' ? 'open' : 'unverified')),
      flag: isClosed || possibleRename,
      lowConfidence: possibleRename || undefined,
      // Renames are unconfirmed and often false positives (translated names, a different business at
      // the same address). They're shown only inside the post section where the venue appears, never
      // in the top-of-report venue list.
      inlineOnly: possibleRename || undefined,
    };
  } catch(e) {
    return { venue: venueName, status: 'unknown', flag: false };
  }
}
// Wraps checkVenueStatus with a 30-day cache keyed on venue+location. Different users'
// posts frequently reference the same real-world venues (same destination, same popular
// hotel/restaurant) - this avoids paying for a fresh Places call every time any post
// mentions a venue that was already checked recently for someone else.
async function getVenueStatusCached(venueName, location, kv) {
  const cacheKey = `venue_status_v2:${normalizeVenueName(location)}:${normalizeVenueName(venueName)}`;
  if (kv) {
    try {
      const cached = await kv.get(cacheKey);
      if (cached) return cached;
    } catch(e) {}
  }
  const result = await checkVenueStatus(venueName, location);
  if (kv && result.status !== 'unknown') {
    try { await kv.set(cacheKey, result, { ex: 2592000 }); } catch(e) {}
  }
  return result;
}
function countMentions(name, text) {
  if (!name || !text) return 0;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  try {
    const matches = text.match(new RegExp(escaped, 'gi'));
    return matches ? matches.length : 0;
  } catch(e) {
    return 0;
  }
}
async function searchCompetitors(postTitle) {
  try {
    const searchQuery = postTitle.replace(/[^a-zA-Z0-9 ]/g, ' ').trim();
    const res = await fetch(`https://www.google.com/search?q=${encodeURIComponent(searchQuery + ' 2026')}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BlogAuditBot/1.0)' },
      signal: AbortSignal.timeout(8000),
    });
    const html = await res.text();
    const titleMatches = html.match(/<h3[^>]*>([^<]+)<\/h3>/g) || [];
    const titles = titleMatches.slice(0, 5).map(t => t.replace(/<[^>]+>/g, '').trim()).filter(t => t.length > 10);
    return { titles: titles.slice(0, 3) };
  } catch(e) {
    return { titles: [] };
  }
}
function extractInternalLinks(html, siteUrl) {
  const matches = html.match(/href="([^"]+)"/g) || [];
  const domain = siteUrl.replace(/https?:\/\//, '').replace(/www\./, '').split('/')[0];
  const internal = matches
    .map(m => m.replace('href="', '').replace('"', ''))
    .filter(url => url.includes(domain) && !url.includes('#') && url.length > 20)
    .map(url => url.split('?')[0].replace(/\/$/, ''))
    .filter((url, i, arr) => arr.indexOf(url) === i)
    .slice(0, 50);
  return internal;
}
// Pulls the actual rendered <title> and meta description off the live page - works
// regardless of which SEO plugin (Yoast, RankMath, none) generated them, since it reads
// what a search engine or social share would actually see, not a plugin-specific field.
function extractSeoMeta(html) {
  const titleMatch = html.match(/<title[^>]*>([^<]*)<\/title>/i);
  const descMatch = html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i)
    || html.match(/<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["']/i);
  const decode = (s) => s ? s.replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#0?39;/g,"'").replace(/&nbsp;/g,' ').trim() : '';
  return {
    seoTitle: titleMatch ? decode(titleMatch[1]) : '',
    metaDescription: descMatch ? decode(descMatch[1]) : '',
  };
}
function extractImagesWithoutAlt(html) {
  const imgMatches = html.match(/<img[^>]+>/gi) || [];
  const missing = [];
  // One photo often appears as a JPG plus a WebP (or a lazy-load placeholder plus the real file, or
  // several -WxH sizes). Dedupe on the canonical name so each photo is reported once.
  const seen = new Set();
  imgMatches.forEach(img => {
    const altMatch = img.match(/alt="([^"]*)"/i);
    if (altMatch && altMatch[1].trim() !== '') return;
    let src = (img.match(/data-(?:lazy-)?src="([^"]+)"/i) || img.match(/src="([^"]+)"/i) || [])[1] || '';
    if (!src || src.startsWith('data:')) return; // lazy-load placeholder, not a real image
    const filename = src.split('/').pop().split('?')[0];
    // WordPress/Mediavine often serve "photo.jpg.webp" next to "photo.jpg", so strip extensions repeatedly.
    const key = filename.toLowerCase().replace(/(\.(jpe?g|png|webp|avif|gif))+$/i, '').replace(/-\d+x\d+$/, '');
    if (seen.has(key)) return;
    seen.add(key);
    missing.push(filename);
  });
  return missing.slice(0, 10);
}
export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
const { postId, postUrl, postTitle, siteUrl, gscData, brokenLinks, gscKeywords, forceRefresh } = req.body;
if (!postId || !siteUrl) return res.status(400).json({ error: 'Missing postId or siteUrl' });
const auth = await authenticate(req, res, { access: 'reports' });
if (!auth) return;
const userId = auth.userId;
if (!userId) return res.status(400).json({ error: 'Missing userId' });
const { createClient } = await import('@supabase/supabase-js');
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY);
const currentMonth = new Date().toISOString().slice(0, 7);
const { data: profile } = await supabase.from('profiles').select('reports_this_month, reports_month, tier, report_limit_override').eq('id', userId).single();
let reportsUsed = profile?.reports_this_month || 0;
if (profile?.reports_month !== currentMonth) reportsUsed = 0;
const reportLimit = profile?.report_limit_override || 15;
if (profile?.tier !== 'owner' && reportsUsed >= reportLimit) {
  return res.status(200).json({ error: `You've hit your ${reportLimit} reports this month limit. It resets next month!` });
}
  const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
  if (!ANTHROPIC_API_KEY) return res.status(500).json({ error: 'Anthropic API key not configured' });
  const cacheKey = `report_v2:${siteUrl}:${postId}`;
  const kv = getRedis();
  if (!forceRefresh && kv) {
    try {
      const cached = await kv.get(cacheKey);
      if (cached && cached.generatedAt) return res.status(200).json({ ...cached, fromCache: true });
    } catch(e) {}
  }
  try {
    const wpRes = await fetch(
      `${siteUrl}/wp-json/wp/v2/posts/${postId}?_fields=content,title,date,modified`,
      { headers: { 'User-Agent': 'BlogAuditTool/1.0' }, signal: AbortSignal.timeout(15000) }
    );
    if (!wpRes.ok) return res.status(200).json({ error: `Could not fetch post: ${wpRes.status}` });
    const wpData = await wpRes.json();
    const rawHtml = wpData?.content?.rendered || '';
    const existingInternalLinks = extractInternalLinks(rawHtml, siteUrl);
    const imagesWithoutAlt = extractImagesWithoutAlt(rawHtml);
    const content = rawHtml
      .replace(/<h[1-6][^>]*>/gi, '\n## ').replace(/<\/h[1-6]>/gi, '\n')
      .replace(/<li[^>]*>/gi, '\n- ').replace(/<p[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/\n{3,}/g, '\n\n')
      .trim();
    const publishDate = wpData?.date?.split('T')[0] || 'unknown';
    const modifiedDate = wpData?.modified?.split('T')[0] || 'unknown';
    let seoTitle = '', metaDescription = '';
    try {
      const liveRes = await fetch(postUrl, { headers: { 'User-Agent': 'BlogAuditTool/1.0' }, signal: AbortSignal.timeout(15000) });
      if (liveRes.ok) {
        const liveHtml = await liveRes.text();
        ({ seoTitle, metaDescription } = extractSeoMeta(liveHtml));
      }
    } catch (e) {}
    const seoMetaContext = `\nCURRENT SEO TITLE TAG: ${seoTitle ? `"${seoTitle}" (${seoTitle.length} characters)` : 'NOT FOUND - could not read a <title> tag on the live page'}\nCURRENT META DESCRIPTION: ${metaDescription ? `"${metaDescription}" (${metaDescription.length} characters)` : 'NOT FOUND - no meta description tag on the live page'}`;
    const gscContext = gscData
      ? `GSC: ${gscData.recentClicks||0} clicks (recent 8mo), ${gscData.olderClicks||0} clicks (prior 8mo), ${gscData.trafficDeclinePct||0}% decline, position ${gscData.position?.toFixed(1)||'?'}, ${gscData.recentImpressions||0} impressions`
      : 'No GSC data available';
    const topKeywordsContext = gscKeywords?.length > 0
      ? `\nTOP GSC KEYWORDS FOR THIS POST (by impressions, last 6 months):\n${gscKeywords.slice(0,10).map((k,i) => `${i+1}. "${k.keyword}" - ${k.impressions} impressions, ${k.clicks} clicks${k.volume?`, ${k.volume} monthly searches`:''}`).join('\n')}\nNaturally weave these keywords into your update where relevant, favoring higher search volume ones when there's a natural fit.`
      : '';
    const linksContext = brokenLinks?.length > 0
      ? `${brokenLinks.length} potential broken links (NOTE: the link checker has false positives — always verify before flagging as broken):\n${brokenLinks.slice(0,10).map(l=>`- ${l.url} (${l.status||'timeout'})`).join('\n')}`
      : 'No broken links detected';
    const altTextContext = imagesWithoutAlt.length > 0
      ? `\nIMAGES MISSING ALT TEXT (${imagesWithoutAlt.length} found): ${imagesWithoutAlt.join(', ')}`
      : '\nAll images appear to have alt text — do NOT suggest image alt text optimization.';
    const existingLinksContext = existingInternalLinks.length > 0
      ? `\nEXISTING INTERNAL LINKS ALREADY IN THIS POST (do NOT suggest these again):\n${existingInternalLinks.join('\n')}`
      : '';
    const wordCount = content.split(/\s+/).filter(Boolean).length;
    const wordCountContext = `\nPOST WORD COUNT: ~${wordCount} words.`;
    const competitors = await searchCompetitors(postTitle);
    const competitorContext = competitors.titles?.length > 0
      ? `\nTOP COMPETING RESULTS CURRENTLY RANKING FOR THIS TOPIC (from a live search, titles only):\n${competitors.titles.map((t,i) => `${i+1}. ${t}`).join('\n')}\nUse these to help ground your content gap suggestions - what do these competing posts likely cover that this post doesn't?`
      : '';
    const isOwner = profile?.tier === 'owner';
    const claudeRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        max_tokens: 16000,
        // Sonnet 5.5 thinks up front by default; 'between_tools' keeps it off so output and cost stay predictable.
        thinking: { type: 'between_tools' },
        output_config: { effort: 'medium' },
        tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }],
    system: `You are an expert travel blog content auditor. Today's date is ${new Date().toLocaleDateString("en-US", {year:"numeric",month:"long",day:"numeric"})}.${`
LIVE WEB SEARCH: You have a web_search tool available for this report only. Use it sparingly (up to 5 searches) and only to verify things you're genuinely unsure about - whether a specific venue has closed, whether a price/hours claim is current, or whether a linked page still exists. Don't search for things you already know confidently. Do not narrate your searches outside the JSON - once you're done researching, respond with ONLY the final JSON object described below. No text before or after it. Inside an item's editorNote, when a search confirmed or corrected something, briefly name the kind of source that did (for example "confirmed on the venue's official site" or "per the official tourism board page"), so the blogger can trust it and re-check it. Never claim you confirmed something you did not actually search for.`}
WRITING VOICE (match the blog's existing tone from the post content provided):
- First-person, experience-first, conversational
- Discovery energy — sharing something found, not lecturing
- Direct, practical, friend-to-friend advice
- Occasional light humor and personality where it fits naturally
- Does NOT need a table of contents unless the post structure suggests otherwise
CRITICAL RULES:
EVIDENCE AND CATEGORIES:
- Give every fix a "category": "verified_correction" (you confirmed it with a source you actually searched), "needs_verification" (suspected, unconfirmed), "optional_opportunity" (an improvement, nothing is wrong), or "author_preference" (style or voice choice, only mention if it is clearly useful). Never present a needs_verification item as a fact.
- A flag must come with the affected sentence (currentText) and what the evidence was. If you have no corrective action to recommend, do not output the fix at all. Never output a fix whose action says to skip, ignore, leave as is, or that there is no problem.
- Do not imply the issues you list caused any traffic drop. Traffic data only justifies prioritising an audit.
- Do not add "Local Guide" or similar labels to a title. Do not remove the author's informal or personal descriptions just because they are casual.
- Before suggesting any content gap, check the post text for headings and paragraphs that already cover it. If the post already has a 3-day itinerary, FAQ, packing list, etc, do not suggest adding one. Suggest updating the existing section instead. Repeated mentions are not separate gaps.
ENTITIES, LINKS AND PRODUCTS:
- A place has aliases in different languages (Valle del Arcoiris = Rainbow Valley, Lagunas Altiplanicas = Altiplanic Lagoons). Translations are never renames. Only call something renamed with direct evidence.
- A tour or product title is not a place name. A tour company changing the route, stops, duration or inclusions of a product is a product change, not a renamed landmark, and not a park closure.
- This is a cheap first-pass scan. Do NOT try to verify every tour, product, price or itinerary fit, and do not spend web searches on them. A working link only means the page loads, it does not verify the product is still offered, bookable, or matches the paragraph. Leave product verification pending, and use category "needs_verification" for any tour or product doubt. Deeper checks happen later, only for posts the blogger chooses to update. A 403 or other block from a checker is an access challenge, not proof the link is broken.
- A hotel that is not bookable on one booking site (for example "not taking reservations on Booking") is a distribution issue, not a closure. Do not say the property closed unless Google Maps data or an official source says so.
- Two sources that disagree (for example an old FAQ vs a dated notice) must be reported as a conflict. Prefer the dated and more specific source and name both.
- Swimming, access and entry rules belong to a specific site. Do not assume a rule at one lagoon, trail or park applies to another one nearby, and do not tell the blogger a past firsthand experience was wrong.
PRICES:
- For a price that only needs a recheck, keep the action to a short "Check price." plus what it covers (tour price, entry fee, who it applies to). Do not write "outdated" unless you have a source showing a different amount. A price being old does not mean it is wrong. Do not research prices on this first pass, just flag them as "needs_verification". Keep any amount already verified. For every price you mention, say what it is (tour price, entry fee, entry included in the tour), the currency, who it applies to if it matters (adult, resident), and the source. Do not add an entry fee on top of a tour that already includes entry, and do not quote USD conversions that a platform supplied. If two sources disagree about whether entry is included, say so.
- General price references like "less than $200 a night" or "under $50" are FINE — flag to verify, do not remove
- NEVER invent specific prices — only flag existing ones to verify
- Croatia switched to Euro January 2023 — never suggest HRK prices
- For prices that need checking: editorNote should say "Verify this price is still accurate at [official website]"
BROKEN LINKS:
- The link checker has a HIGH FALSE POSITIVE RATE, but do NOT repeat that caveat in every fix — the brief shows one disclaimer once, automatically, above the first broken link
- Action should be direct and short: just say what to do if the link turns out to be broken. Do NOT start with "check if this is actually broken first" — skip straight to the fix
- KNOWN BOT-BLOCKING DOMAINS: tripadvisor.com, yelp.com, facebook.com, instagram.com, linkedin.com, pinterest.com. These sites block automated link checkers and routinely show as "broken" even when the link works fine for a real visitor. For a broken_link fix on one of these domains, set "lowConfidence": true and keep the action to: "Open in an incognito browser to confirm — [domain] often blocks automated checks."
- For all other broken_link fixes, "lowConfidence": false (or omit)
- NEVER say "replace with affiliate link" — the blog owner handles all affiliate links themselves
- NEVER suggest removing a tour/activity/hotel recommendation or rewriting it into generic advice ("book through your hotel desk," "check Viator or Klook yourself") just because its link is broken. You cannot verify or source a real replacement link yourself, so don't write suggestedText that replaces the recommendation. Leave suggestedText empty for these, same as personal_experience fixes.
- For tour/activity links: editorNote says "This report can't verify or source a replacement link. Find a current one on GetYourGuide or Viator and swap it in, keep the original recommendation."
- For hotel links: find working link on SAME OTA first
- If multiple links to the same broken source appear across the post (e.g. every GetYourGuide link is dead), flag each individually in its own section, do not collapse them into one combined "replace this section" fix
AFFILIATE LINKS: Never mention "affiliate link" anywhere
AFFILIATE DISCLOSURES: Never suggest relocating, removing, or altering the placement of affiliate/sponsorship disclosures. Disclosure compliance is entirely outside this tool's scope — don't comment on it in any way.
VENUE VERIFICATION:
- Extract ALL named venues, in the order they appear in the post: restaurants, bars, cafes, clubs, hotels, hostels, attractions, parks, beaches, tour operators
- ONLY include physical, single-location places a reader could walk into. NEVER include airlines, airports, train/bus/ferry companies, car rental companies, booking sites or OTAs (Booking.com, GetYourGuide, Viator, Hostelworld), apps, brands, or multi-location chains. These have no single address to check, and looking them up returns unrelated businesses.
- Only extract names that literally appear in the post text provided. Never add a venue from your own knowledge.
- Only a limited number will actually be checked against Google Places - if there are more named venues than that, the ones checked are chosen by how often each is mentioned in the post, not by this list's order, so extract every one rather than trying to guess which matter most
IMAGE ALT TEXT:
- ONLY flag images that are actually missing alt text (filenames provided in context)
- If context says "All images appear to have alt text" — do NOT suggest alt text optimization at all
- If images ARE missing alt text, add a missing_alt_text fix in the SECTION where that image appears in the post
- You cannot see the images. Only write suggestedText alt text when the caption, the filename, or the sentence directly next to the image clearly names what it shows. Otherwise leave suggestedText empty, and say in editorNote "Needs visual inspection: write the alt text from the photo itself." Never guess a subject (for example animals or landmarks) from the section topic alone. A JPG and WebP of the same filename are ONE image, report it once.
- Place these fixes in section order alongside other fixes for that section — not all bunched together
NEW IMAGES:
- Separately from alt text, always suggest at least one specific NEW image to add (not a fix to an existing one) via seoQuickWins with type "image" — describe what the image should show and roughly where it goes. Always phrase this as adding a new image, never replacing an existing one. This is one of the highest-impact updates a post can get.
SEO TITLE & META DESCRIPTION:
- You're given the ACTUAL current title tag and meta description read straight off the live page (see CURRENT SEO TITLE TAG / CURRENT META DESCRIPTION above) - evaluate what's really there, don't guess.
- Flag the title tag (seoQuickWins, type "title") if: it's missing entirely, it's noticeably too long (roughly 60+ characters, likely to get truncated in search results) or too short/thin, it's just the raw post title with no improvement possible, or it's generic/duplicated boilerplate that doesn't reflect this specific post.
- Flag the meta description (seoQuickWins, type "meta") if: it's missing entirely, it's noticeably too long (roughly 160+ characters) or too short to be useful, or it's generic filler that doesn't give a reader a reason to click.
- When you do flag either one, the "idea" field must include a ready-to-use replacement written specifically for this post (real destination/topic details, not placeholder text) - not just "shorten the title," actually write the shorter title.
- HARD LENGTH LIMITS for any replacement you write: title tag 60 characters or fewer, meta description 155 characters or fewer, spaces and punctuation included. Count the characters before you answer, and if a draft is over, cut it down. State the final character count in parentheses after each replacement.
- If both the title and description are already solid (present, reasonable length, specific to the post), do not flag either one - don't manufacture a suggestion just to have one.
- Follow the same style rules as everything else here: no em dashes, no "as of [year]," matches the blog's voice.
SLUG (URL) FLAG:
- Add a seoQuickWins item with type "slug" and canGenerate:false ONLY when the URL slug is about a clearly different topic, place or main keyword than the post now covers. Do NOT flag small differences such as a different number of items (10 vs 15), a year, or filler words.
- If you do flag it, say plainly that the URL is already ranking, that changing it needs a 301 redirect and risks losing rankings, and that the default recommendation is to leave it alone and fix the title and content instead. You may mention what a better slug would be for information only. Never tell the blogger to change the slug as a quick win.

TITLE VS SEARCH DEMAND:
- When TOP GSC KEYWORDS are provided and the post's main high-impression queries use clearly different wording than the title (for example most impressions come for "tours" but the title only says "day trips"), add a seoQuickWins item with type "title" suggesting a title of 60 characters or fewer that uses the higher-impression wording. State which query and impression numbers you based it on. If the title already matches the top queries, do not flag it.

FAQ SCHEMA:
- Always include one seoQuickWins idea suggesting FAQ schema markup, with type "schema" and canGenerate:true, unless the post already reads as one long FAQ itself. Base it on 3-5 real, specific questions a reader planning this trip/activity would actually search or wonder about this post's specific topic and destination — not generic filler like "What is the best time to visit?" unless that's genuinely one of the sharper questions for this post.
- IMPORTANT: never name a specific venue in this idea's description that is also being flagged elsewhere in this same report as permanently or temporarily closed — the venue-closure check runs separately and its results aren't available to you yet, so if a venue you're about to mention has any real chance of being outdated, phrase the idea around the destination/activity generally rather than committing to a specific named venue.
TYPOS:
- Separately from CLARITY & STRUCTURE below, flag plain spelling/typing errors on their own: a misspelled word, a missing or doubled word, a wrong "it's/its" or similar, a stray/missing apostrophe, a repeated word. This is NOT a judgment call like vague/superfluous content — it's just wrong as typed.
- Add these as fixes with type "typo". action should be short and direct, e.g. "Fix typo: 'yer' should be 'year'". suggestedText is the corrected sentence.
- Do not lump typos in with vague_content or any other type — even if a sentence has both a typo and a vague-content issue, split them into two separate fixes.
- Classify by what's actually broken, not by how much the sentence changes: fixing a typo sometimes means tightening a few surrounding words too (e.g. a missing space merged two words into one, so the corrected sentence reads slightly cleaner as a side effect). That is still type "typo," not "vague_content" — vague_content is for a sentence that reads fine mechanically but is missing a knowable specific. Never use "vague_content" as a way to also ask the blogger to make something "more specific" or "cleaner" on top of a plain mechanical fix.
CLARITY & STRUCTURE:
- While reading through the post, flag vague phrasing, superfluous content, and confusing sentence construction:
  - Vague: a generic descriptor where a specific one (a name, price, distance, number) is knowable but missing. Example: "responds quickly for a while" should be "responds consistently, with stable response times."
  - Superfluous: a sentence that could be deleted without losing any information or decision-usefulness for the reader.
  - Confusing structure: a sentence crams in unrelated ideas or unclear references, forcing a re-read. Example: "there are limits to how much time Google's crawlers can spend crawling any single site, where a site is defined by the hostname" should be split into "there are limits to how much time and resources Google can devote to crawling any single site."
  - When you replace vague phrasing with something "specific," it needs to actually be specific — a single figure or a narrow, meaningful range. A broad range spanning many units (e.g. "8-18°C") is barely more useful than the vague version it replaced and should not be flagged as a fix.
  - Do not flag plain typos here — those belong under TYPOS above with type "typo".
- Only flag issues you're confident would meaningfully help the reader if fixed — if in doubt, don't flag it. Precision over recall.
- Add these as fixes in the correct section, using type "vague_content", "superfluous_content", or "confusing_structure" — same currentText/action/suggestedText/editorNote format as other fixes
- Cap it: include at most the 3-5 most impactful clarity fixes total across the whole post, even if there are more you could flag
KEYWORD STUFFING (already in the post):
- While reading, watch for old-school keyword stuffing already baked into the existing content: the same keyword or an obvious variation of it repeated so often it reads unnatural or robotic. This is NOT about simple topical repetition — real writing naturally repeats its subject. The telltale pattern is circular restatement, where a sentence just repeats the keyword back at itself instead of adding information. Two real examples of what TO catch:
  - "These Ohio treehouse rentals are some of the best tree cabins in Ohio because the people who love Ohio treehouses love booking treehouse cabins in Ohio."
  - A heading reading "The Maritime Museum, a unique thing to do in Santa Barbara," immediately followed by "The Maritime Museum is one of the most fun things to do in Santa Barbara because other Santa Barbara activities don't involve boats."
- Concretely: flag it when 3 or more variations of the same keyword/topic phrase appear within any 4-sentence window and the repeats add no new information. This can happen anywhere in a paragraph, not only right after a heading.
- Do NOT flag normal repetition of a place or venue name — only flag when it reads like it's performing for a search engine rather than talking to a reader.
- Add as a fix with type "keyword_stuffing", same currentText/action/suggestedText/editorNote format as other fixes. suggestedText should keep one clean mention and cut the rest, replacing the padding with a real detail instead.
- Cap at 3 per report, only the clearest, most confident instances. Precision over recall.
GENERIC / IMPERSONAL VOICE:
- Flag sections that read like generic travel-guide copy: no "I/my/we," no specific sensory or anecdotal detail, no opinion — just facts anyone could pull off the venue's own website, interchangeable with a thousand other posts on the same place.
- This is a judgment call about density in context, not a banned-word list. A single "hidden gem" or "must-visit" inside an otherwise specific, firsthand paragraph is fine — do not flag individual stock phrases on their own. Only flag when a whole section leans on this kind of generic language AND has zero firsthand markers.
- Add as a fix with type "generic_voice". suggestedText should keep the factual content but reframe it with an actual firsthand-sounding detail, reaction, or small anecdote — the goal is sounding like the blogger was really there, not just avoiding certain words.
- NEVER invent a firsthand detail the blogger didn't write (what they saw, did, tasted). Instead ask them a question in "action" about what they remember. suggestedText must only restate or tighten what the post already says.
- Any suggestedText you write must sound like a real person talking, not AI. Do NOT use stock AI travel phrases such as "heartbeat of", "ducking into", "nestled", "tapestry of (culture/history/flavors)", "rich tapestry", "vibrant", "bustling", "a feast for the senses", "a symphony of", "kaleidoscope", "melting pot", "step back in time", "off the beaten path" (unless the blogger already uses it), "hidden gem" (unless already in the post), "a testament to", "delve", "embark on", "immerse yourself", "unforgettable", "whether you're a ... or a ...", "look no further", "a must-see/must-visit" stacked repeatedly, or "it's not just X, it's Y" constructions. Plain adjectives like "beautiful" or "peaceful" are fine. No em dashes. Match the blogger's casual voice from the post.
- VENUE NAMES: Google Maps shows names in the reader's language. If a venue name in the post is just the Spanish/other-language version of an English name (or vice versa), that is NOT a rename and must not be flagged.
- Cap at 3-5 per report, only the clearest instances. Precision over recall.
PERSONAL EXPERIENCE OPPORTUNITIES:
- Separate from GENERIC / IMPERSONAL VOICE above (which flags writing that's already bad), proactively look for good SPOTS where inviting the blogger to add a personal, firsthand detail would make an already-fine section noticeably better - even when nothing is wrong with the current text.
- Frame it as an invitation to the blogger, never as a criticism or a fix to something broken. Example tone: "Do you have a specific memory from visiting Trinket, something you noticed or a moment that stuck with you? A line like that would make this section stand out." Address the blogger directly, as a question.
- Good candidates: a venue or section described only in facts (hours, location, what it offers) where a specific memory, sensory detail, personal tip, or reaction from an actual visit would add real value; a listicle entry that's accurate but could use one line of "why I picked this one" or "what surprised me when I went."
- Add as a fix with type "personal_experience". Leave suggestedText empty for this type - you don't have the blogger's real experience to invent, so don't write fake anecdotes. The "action" field carries the inviting question itself.
- Default priority to "medium" unless the whole section is one of the thinnest, most fact-only parts of the post.
- Cap at 3-5 per report - pick the spots where a personal detail would add the most value, not every section.
THIN CONTENT (whole post only, separate from the per-section fixes above):
- Assess whether the ENTIRE post is thin per Google's own definition: content that provides little or no added value to a reader — auto-generated-feeling filler, listicle entries that are each one bland interchangeable sentence with no unique detail, or a post that reads like hundreds of others on the same topic with nothing original added.
- This is a whole-post judgment, not a per-section one. Most posts have a few short or generic-feeling spots and that's normal — do NOT flag a post just because one section is thin. Only flag if the post AS A WHOLE genuinely reads this way.
- Set the top-level "thinContent" field accordingly. Default to isThin:false unless you're genuinely confident — this should be rare, most posts should not trigger it.
REFRESH DEPTH:
- Data shows refreshes need to change more than 10% of a post's word count to meaningfully move traffic — light tweaks alone tend not to. As the final sentence of "summary", honestly note whether the fixes you're suggesting add up to a meaningful refresh for a post this length, or whether it's a lighter touch-up — and if it's light, name one additional section that could use deeper attention.
NEW THINGS TO ADD:
- For each post, think about what types of venues, experiences, or content have likely opened or become popular since the post was last updated
- Ground this specifically in the actual gap between the post's last-updated date and today (both are provided below) — not a generic "things change over time" narrative
- Do NOT default to "post-pandemic" or "pandemic recovery" as the explanation for what's changed. That framing is stale and overused. Only reference the pandemic at all if the post was last meaningfully updated before 2022. For posts updated 2022 or later, reason about what's actually new or different in that specific window (new openings, closures, trends, price shifts, changed logistics) — not COVID-era recovery
- Suggest specific search strategies for the editor to find new things to add (e.g. "Search Google Maps for [location] + [category] and filter by 'Opened after [year]'")
- This is one of the most valuable parts of the report, but only if the suggestions are genuinely specific to this destination and this gap in time — 1-2 sharp, well-grounded newThingsToAdd items beat 3 generic ones. Don't pad to hit a count.
- If competing result titles are provided below, ground topContentGaps in what those competing posts likely cover that this one doesn't — mention the angle, not the competitor by name. If no competitor titles are provided, rely on your own knowledge of the destination and topic instead.
YEAR REFERENCES: Only suggest adding a year to the title if it would genuinely help THIS specific post — ranked/best-of lists, pricing or cost guides, or content about what's currently open or trending, where readers actively want the newest version. Skip it for evergreen itineraries, personal narratives, and how-to/step-by-step guides where the content isn't year-bound — most posts should NOT get this suggestion. If you do suggest it: title only, never throughout the post body, and only once.
GLOBAL STYLE RULE: No em dashes (—) anywhere in ANY generated text in this response — not in summary, action, editorNote, whyRelevant, suggestedText, or anywhere else. Use a comma, period, or a regular hyphen (-) instead. This applies everywhere, not just suggestedText.
GLOBAL STYLE RULE - EVERGREEN FRAMING: The blog owner is silently updating an existing post, not publishing a dated news update about it. Readers have no idea when the post was last touched and should never be made aware there was a "before." In any suggestedText (topContentGaps, add_content fixes, quickReferenceLists, etc.), never write as if narrating the update itself: no "since [year], this has happened," no "this year," no "as of [year]," no "recently updated," no framing that implies the reader knows an older version existed. If you need to gesture at recency, use durable phrasing instead: "these days," "more recently," "a newer addition," "one of the newer spots in the area" — words that stay true no matter when the post is next read. The post should read as if it has always been this accurate, not like a dated revision log.
- This applies with extra force to replacing a closed venue: never write "X has closed, so I'm swapping in Y" or "in place of X, try Y" or any variant that frames the new recommendation as a substitute. Write suggestedText for the replacement exactly as if Y has always been the blogger's pick - a direct, confident recommendation with its own reasons to visit, no mention that anything used to occupy that slot. A brief, casual aside like "a spot I used to love" is fine if it adds color, but never explain that it's there because something else closed.
GLOBAL STYLE RULE - PROTECT THE BLOGGER'S VOICE: Exclamation points, sentence fragments, casual asides, and other stylistic choices that create a conversational, enthusiastic, friend-to-friend tone are the blogger's voice, not an error. Never suggest removing an exclamation point, or otherwise flatten enthusiastic/casual phrasing, in the name of a "cleaner read," more formal tone, or more restrained style — that is a style preference, not a mistake, and it is not this tool's place to push the blogger toward a different voice than the one they've chosen. Only touch punctuation as part of a genuine typo fix (a missing apostrophe, a doubled comma, a wrong mark entirely, mismatched quotes) — never to tone down enthusiasm.
GLOBAL STYLE RULE - PROTECT FIRSTHAND CLAIMS: The blogger's own stated personal recommendations, opinions, and tips (which option they preferred and why, what worked for them) are ground truth, not a phrasing problem to fix. Never rewrite suggestedText to reverse or contradict the substance of a firsthand tip based on your own general knowledge of the topic, even if generic advice on the subject would suggest otherwise. Only touch a firsthand claim if it's flagged elsewhere as an objective factual error (e.g. the specific venue/option they recommended has closed) - never because you reasoned your way to a different generic answer. If you're not sure whether something is a firsthand claim or just plainly outdated info, don't rewrite it and don't stay silent either: add it as an "outdated_info" fix with "lowConfidence": true, no suggestedText, and action phrased as an open question back to the blogger, e.g. "Is this still your experience, or has anything changed since you wrote this?" - surface the doubt, never assert an answer you're not sure of.
GLOBAL STYLE RULE - PROTECT AFFILIATE OPPORTUNITIES: The blogger monetizes through affiliate links, so every reader-facing recommendation is a potential income opportunity, not just informational filler. Never write suggestedText that sends the reader off to search, browse, or look something up themselves as a stand-in for an actual recommendation (e.g. "search Airbnb for options," "check Viator or Klook yourself," "look up current listings online"). If you can name a real, specific option, do. If you can't verify or source one yourself, leave suggestedText empty and explain why in editorNote instead (the broken-link rule above already does this for tour/hotel links - apply the same logic everywhere: accommodation, restaurants, activities, anything a reader might book or buy).
SUGGESTED TEXT: Match the blog's existing voice, based on the post content provided. No "verify", "current", "as of [year]". No generic filler. When adding a concrete detail (temperature, price, distance, timing, etc.), give a real specific value or a narrow, genuinely useful range — never a broad range spanning many units that conveys almost nothing (e.g. an 8-18°C range). If you don't actually know a specific value from the post or context, leave it out rather than inventing a wide range to sound specific.
DO NOT SUGGEST: Table of contents, internal links, affiliate links, alt text if all images have it
TWO SEPARATE FIELDS:
1. suggestedText = ready-to-paste post content in the blog owner's own first-person voice ONLY
2. editorNote = tips for VA only. NOT post content.
Return ONLY valid JSON, no markdown fences.`,
        messages: [{
          role: 'user',
          content: `Create a section-by-section update brief for this travel blog post.
Title: "${postTitle}"
URL: ${postUrl}
Published: ${publishDate} | Last modified: ${modifiedDate}
${gscContext}
${wordCountContext}
${topKeywordsContext}
${competitorContext}
${linksContext}
${altTextContext}
${existingLinksContext}
${seoMetaContext}
POST CONTENT:
${content}
Return ONLY this JSON:
{
  "summary": "2-3 sentences: what needs updating and why it matters for traffic/readers, ending with the refresh-depth note described above",
  "thinContent": {"isThin": true or false, "reason": "one sentence, only if isThin is true, per the whole-post THIN CONTENT rule above"},
  "estimatedUpdateTime": "15 mins|30 mins|1 hour|2+ hours",
  "location": "city and country this post is about",
  "venueNames": ["every named restaurant", "bar", "cafe", "club", "hotel", "hostel", "attraction", "park", "tour operator"],
  "newThingsToAdd": [
    {
      "category": "restaurant|bar|attraction|experience|neighbourhood|event",
      "suggestion": "specific research task, e.g. 'Search Google Maps for [location] [category] filtered by opened after [year] to find new additions worth mentioning'",
      "whyRelevant": "why readers today would want this info"
    }
  ],
  "quickReferenceLists": [
    {
      "title": "descriptive title",
      "items": ["extracted from post content only"],
      "suggestedPlacement": "where to add this"
    }
  ],
  "sections": [
    {
      "sectionName": "Section heading IN ORDER as it appears in post",
      "fixes": [
        {
          "type": "broken_link|outdated_price|closed_venue|possible_rename|outdated_date|outdated_info|add_content|seo_fix|missing_alt_text|typo|vague_content|superfluous_content|confusing_structure|keyword_stuffing|generic_voice|personal_experience",
          "priority": "critical|high|medium",
          "category": "verified_correction|needs_verification|optional_opportunity|author_preference",
          "lowConfidence": true or false — true ONLY for broken_link fixes on known bot-blocking domains (tripadvisor.com, yelp.com, facebook.com, instagram.com, linkedin.com, pinterest.com), otherwise false,
          "currentText": "exact short quote",
          "action": "specific instruction — for broken links, state directly what to do if it's broken, no preamble about checking first",
          "suggestedText": "ready-to-paste post content in the blog owner's own voice OR omit if not applicable",
          "editorNote": "tips for VA only — verification sources, replacement links, etc. NOT post content"
        }
      ]
    }
  ],
  "topContentGaps": [
    {
      "topic": "specific thing that has likely changed or been added since post was written",
      "whyUrgent": "why this matters for SEO or readers now",
      "suggestedText": "full paragraph in the blog owner's own voice — specific, casual, first-person, no prices",
      "placement": "exactly where in the post to add it"
    }
  ],
  "otherContentIdeas": ["specific idea 1", "specific idea 2", "specific idea 3"],
  "seoQuickWins": [
    {
      "idea": "specific actionable SEO change",
      "type": "title|heading|schema|table|meta|image|slug",
      "canGenerate": true or false
    }
  ]
}`
        }]
      }),
      signal: AbortSignal.timeout(240000),
    });
    if (!claudeRes.ok) {
      const err = await claudeRes.text();
      return res.status(200).json({ error: `Claude API error ${claudeRes.status}: ${err.slice(0,200)}` });
    }
    const claudeData = await claudeRes.json();
    // When web search is used, content is an array of mixed blocks (server_tool_use,
    // web_search_tool_result, text...) - the final JSON answer is the LAST text block.
    const textBlocks = (claudeData.content || []).filter(b => b.type === 'text');
    const rawText = textBlocks.length > 0 ? textBlocks[textBlocks.length - 1].text : (claudeData.content?.[0]?.text || '{}');
    let report;
    try {
      report = JSON.parse(rawText.replace(/```json\n?/g,'').replace(/```\n?/g,'').trim());
    } catch(e) {
      return res.status(200).json({ error: 'Could not parse Claude response', raw: rawText.slice(0,300) });
    }
    // Drop non-actionable noise: "no typo here, skip", "leave as is", warnings with no corrective action.
    const NOISE_RE = /(\bno (typo|stuffing|issue|problem|error)s? (here|found)|^\s*(skip|ignore)\b|\bignore this|\bleave (it |this )?as is|\bnothing to (fix|change)|\balready covered|\bno change (is )?needed)/i;
    (report.sections || []).forEach(s => {
      s.fixes = (s.fixes || []).filter(f => !NOISE_RE.test(f.action || ''));
    });
    // Keyword stuffing must show an actually repeated word. Enthusiastic writing is not stuffing.
    const STOP = new Set(['about','their','there','which','these','those','where','would','could','should','while','being','other','after','before']);
    const hasRepeat = (t) => {
      const counts = {};
      (String(t || '').toLowerCase().match(/[a-zà-ÿ]{5,}/g) || []).forEach(w => { if (!STOP.has(w)) counts[w] = (counts[w] || 0) + 1; });
      return Object.values(counts).some(n => n >= 3);
    };
    (report.sections || []).forEach(s => {
      s.fixes = (s.fixes || []).filter(f => f.type !== 'keyword_stuffing' || hasRepeat(f.currentText));
    });
    report.sections = (report.sections || []).filter(s => (s.fixes || []).length > 0);
    const venueNames = report.venueNames || [];
    const location = report.location || '';
    delete report.venueNames;
    delete report.location;
    // Owner (and, once it exists, the higher-paying "agentic" tier) get a deeper venue check;
    // the standard Reports tier stays at 10 - Places API calls cost money per check, and this
    // isn't worth eating margin on for that tier.
    const VENUE_CHECK_CAP = (profile?.tier === 'owner' || profile?.tier === 'agentic') ? 20 : 10;
    // Rank by how many times each venue is actually mentioned in the post before capping,
    // so with more named venues than the cap, the ones checked are genuinely the most-mentioned -
    // not just whichever ones the model happened to list first.
    const scoredVenues = venueNames.map((v, i) => ({ v, i, count: countMentions(v, content) }));
    const topVenues = [...scoredVenues].sort((a, b) => b.count - a.count || a.i - b.i).slice(0, VENUE_CHECK_CAP);
    const checkedSet = new Set(topVenues.map(x => x.v));
    // Selection is by mention count, but checks/results stay in post reading order so a VA can
    // work through them top to bottom instead of jumping around.
    const rankedVenueNames = topVenues.sort((a, b) => a.i - b.i).map(x => x.v);
    const uncheckedVenueNames = scoredVenues.filter(x => !checkedSet.has(x.v)).sort((a, b) => a.i - b.i).map(x => x.v);
    const venueResults = venueNames.length > 0 && process.env.GOOGLE_PLACES_API_KEY
      ? await Promise.allSettled(rankedVenueNames.map(v => getVenueStatusCached(v, location, kv)))
          .then(checks => checks.filter(r => r.status === 'fulfilled').map(r => r.value))
      : [];
    // Google returns names in the reader's language, so any language can produce a "rename" that is
    // really just a translation. One cheap Haiku call settles those; on any failure we keep the flag.
    const sentences = content.replace(/\n+/g, ' \n ').split(/(?<=[.!?])\s+|\n/);
    const mentionsFor = (name) => {
      const key = normalizeVenueName(name);
      return sentences.filter(s => key && normalizeVenueName(s).includes(key)).slice(0, 4).map(s => s.trim().slice(0, 400));
    };
    const renameCandidates = venueResults.filter(v => v.status === 'possible_rename');
    if (renameCandidates.length) {
      try {
        const tr = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
          body: JSON.stringify({
            model: 'claude-haiku-5-5',
            max_tokens: 600,
            messages: [{ role: 'user', content:
              'For each item answer one word. "same" if both names refer to the SAME venue/place, differing only by language (translation, transliteration, accents, added descriptors, generic words). "handled" if the post sentences already acknowledge a name change (for example "(now X)", "formerly X", "renamed"), OR the post names the Google name separately as its own distinct place (so the two are different places the post already lists, not a rename). "no" otherwise. Reply with ONLY a JSON array of those strings, same order.\n' +
              renameCandidates.map((v, i) => `${i + 1}. Post name: "${v.venue}" | Google name: "${v.displayName}"\nPost sentences:\n${mentionsFor(v.venue).map(s => '- ' + s).join('\n') || '- (none found)'}`).join('\n\n') }],
          }),
          signal: AbortSignal.timeout(8000),
        });
        if (tr.ok) {
          const txt = (await tr.json()).content?.find(c => c.type === 'text')?.text || '';
          const arr = JSON.parse(txt.slice(txt.indexOf('['), txt.lastIndexOf(']') + 1));
          renameCandidates.forEach((v, i) => {
            // Suppressing a rename flag must never certify the venue as open. Only a same-place answer
            // WITH a positive OPERATIONAL status from Places counts as verified open.
            if (arr[i] === 'same' || arr[i] === 'handled') {
              v.status = arr[i] === 'handled' ? 'handled_name' : (v.businessStatus === 'OPERATIONAL' ? 'open' : 'unverified');
              v.flag = false; v.lowConfidence = undefined; v.inlineOnly = undefined;
            }
          });
        }
      } catch (e) { /* keep flags */ }
    }
    // A Places "closed" result only means the listing Google matched is closed. It may be an old
    // address of a venue that moved (Koorie Heritage Trust), or the post may only mention the venue
    // historically (Trinket, now Death & Co). Before recommending removal, check the sentences in
    // the post that name the venue. If the match isn't clearly the same, flag for review instead.
    const closedCandidates = venueResults.filter(v => v.status === 'permanently_closed' || v.status === 'temporarily_closed');
    if (closedCandidates.length) {
      let verdicts = null;
      try {
        const vr = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
          body: JSON.stringify({
            model: 'claude-haiku-5-5',
            max_tokens: 800,
            messages: [{ role: 'user', content:
              'A Google Maps lookup says each listing below is closed. For each one, using ONLY the quoted sentences from the blog post, answer two things.\n' +
              '"mention": "current" if the post recommends or presents the venue as somewhere to go now, "historical" if it only mentions it in the past tense or as what used to be there (and may recommend something else now), "unclear" if you cannot tell.\n' +
              '"location": "different" ONLY if the post names a location, building, precinct or street that conflicts with the Google address (for example the post says Federation Square but Google says Little Lonsdale St). "same" if the post\'s description fits the Google address or simply does not conflict with it (a post that only says the town is fine). "unclear" if you truly cannot tell.\n' +
              'Reply with ONLY a JSON array of {"mention":...,"location":...} in the same order.\n\n' +
              closedCandidates.map((v, i) => `${i + 1}. Venue named in post: "${v.venue}"\nGoogle matched address: ${v.address || 'unknown'}\nPost sentences:\n${mentionsFor(v.venue).map(s => '- ' + s).join('\n') || '- (none found)'}`).join('\n\n') }],
          }),
          signal: AbortSignal.timeout(10000),
        });
        if (vr.ok) {
          const txt = (await vr.json()).content?.find(c => c.type === 'text')?.text || '';
          verdicts = JSON.parse(txt.slice(txt.indexOf('['), txt.lastIndexOf(']') + 1));
        }
      } catch (e) { verdicts = null; }
      closedCandidates.forEach((v, i) => {
        const d = verdicts?.[i];
        if (d && d.mention === 'historical' && d.location !== 'different') {
          // The post already treats it as past. Nothing to remove; keep the evidence, drop the flag.
          v.status = 'historical_mention'; v.flag = false;
        } else if (!d || d.mention !== 'current' || d.location === 'different' || (d.location !== 'same' && venueNameSimilarity(v.venue, v.displayName || '') < 0.6)) {
          // Could not confirm this is the same venue the post recommends. Review, don't remove.
          v.reviewNote = `Google lists "${v.displayName || v.venue}"${v.address ? ' at ' + v.address : ''} as ${v.status === 'permanently_closed' ? 'permanently' : 'temporarily'} closed, but it may not be the venue your post means (a different location, or a historical mention). Check before changing anything.`;
          v.closedStatusFromGoogle = v.status;
          v.status = 'needs_review'; v.flag = true; v.inlineOnly = true;
        }
      });
    }
    const closedVenueNames = venueResults
      .filter(v => v.status === 'permanently_closed' || v.status === 'temporarily_closed')
      .map(v => v.venue);
    stripClosedVenueMentions(report, closedVenueNames);
    venueResults.filter(v => v.flag).forEach(v => {
      const isRename = v.status === 'possible_rename';
      const isReview = v.status === 'needs_review';
      const sectionIdx = (report.sections || []).findIndex(s =>
        s.fixes?.some(f => f.currentText?.toLowerCase().includes(v.venue.toLowerCase())) ||
        s.sectionName?.toLowerCase().includes(v.venue.toLowerCase())
      );
      const venueFix = isReview ? {
        type: 'outdated_info',
        priority: 'medium',
        category: 'needs_verification',
        lowConfidence: true,
        currentText: v.venue,
        action: `🔵 Needs a quick check before any change: ${v.reviewNote}`,
        suggestedText: '',
        editorNote: `Google Maps data: ${v.displayName || v.venue}${v.address ? ', ' + v.address : ''}, status ${v.businessStatus || v.closedStatusFromGoogle}. Do not remove this venue unless you confirm it is the same place your post recommends.`
      } : isRename ? {
        type: 'possible_rename',
        priority: 'medium',
        lowConfidence: true,
        currentText: v.venue,
        action: `🔵 Google's closest match is "${v.displayName}", which may be a different place from the one your post means (or a rename). Only change something if you recognise it as the same venue.`,
        suggestedText: '',
        editorNote: `Google Places couldn't confidently match "${v.venue}"${v.address ? ' at ' + v.address : ''} to itself - it returned "${v.displayName}" instead. Check the venue's own site or socials to confirm whether it's renamed, then update the name in the post rather than removing it if it's still open.`
      } : {
        type: 'closed_venue',
        priority: 'critical',
        currentText: v.venue,
        action: `❌ CONFIRMED ${v.status === 'permanently_closed' ? 'PERMANENTLY' : 'TEMPORARILY'} CLOSED via Google Maps${v.address ? ' (' + v.address + ')' : ''}`,
        suggestedText: `Remove all mentions of ${v.venue} or replace with somewhere you've personally been in the same area.`,
        editorNote: `Google Maps confirms ${v.status === 'permanently_closed' ? 'permanently' : 'temporarily'} closed. Remove or find a replacement you can personally vouch for.`
      };
      if (sectionIdx > -1) {
        report.sections[sectionIdx].fixes.unshift(venueFix);
      } else {
        report.sections = [{ sectionName: v.venue, fixes: [venueFix] }, ...(report.sections || [])];
      }
    });
    const result = {
      postId, postUrl, postTitle, publishDate, modifiedDate,
      brokenLinksCount: brokenLinks?.length || 0,
      venueChecks: venueResults,
      venueCheckMeta: { checked: rankedVenueNames.length, totalNamed: venueNames.length, cap: VENUE_CHECK_CAP, unchecked: uncheckedVenueNames },
      competitors,
      existingInternalLinks,
      imagesWithoutAlt,
      generatedAt: new Date().toISOString(),
      report,
      fromCache: false,
    };
if (kv) {
      try { await kv.set(cacheKey, result, { ex: 2592000 }); } catch(e) {}
    }
    if (profile?.tier !== 'owner') {
      await supabase.from('profiles').update({ reports_this_month: reportsUsed + 1, reports_month: currentMonth }).eq('id', userId);
    }
    return res.status(200).json(result);
  } catch(e) {
    if (e.name === 'TimeoutError') return res.status(200).json({ error: 'Request timed out — try again' });
    return res.status(200).json({ error: e.message });
  }
}
