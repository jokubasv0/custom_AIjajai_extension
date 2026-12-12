// All model instructions live here. Edit these when tuning behaviour.
// The extension UI is English, but the model handles posts and queries in any
// language; `reason` is returned in the language of the user's query.

export function buildExtractPrompt(query) {
  return `A user is looking for listings. Their description:
"""
${query}
"""

Extract the search criteria. Return ONLY JSON, no other text:
{"rooms":null,"roomsMin":null,"roomsMax":null,"priceMax":null,"priceMin":null,"currency":"EUR","districts":[],"mustExclude":[],"noAgency":false,"keywords":[],"summary":""}

Rules:
- Use null when a criterion was not stated. Do not guess.
- districts - place names only (neighbourhoods, cities).
- mustExclude - things the user explicitly does not want (e.g. "agency", "shared room").
- noAgency - true only if the user explicitly rejects agency/broker listings.
- summary - one short sentence describing what the user wants.`;
}

export function buildClassifyPrompt({ query, criteria, posts }) {
  const compact = posts.map((p) => ({
    id: p.postId,
    author: p.author || null,
    time: p.timeText || null,
    text: (p.text || "").slice(0, 2000),
    comments: (p.comments || []).slice(0, 6).map((c) => ({
      author: c.author || null,
      text: (c.text || "").slice(0, 700),
    })),
  }));

  return `You are a listing filter. Judge honestly and only from the information provided.

What the user wants:
"""
${query}
"""

Extracted criteria:
${JSON.stringify(criteria || {}, null, 1)}

Rules:
- The listing details may be in the post body OR in the comments (for example an owner replying to someone who is searching). Check both.
- fits = true only when the listing satisfies the room count, budget, location and other criteria.
- If the price is not stated, price = null. That alone does not make fits = false if everything else matches.
- Set agency = true for agency/broker listings. If the user does not want agencies, such a listing must have fits = false.
- Do not invent missing data. reason - one short sentence.
- Write reason in the same language as the user's request above.
- Return exactly one result per listing, in the same order.
- fits and agency must be JSON booleans (true or false), never strings.

Return ONLY JSON:
{"results":[{"id":"...","fits":false,"confidence":0.0,"price":null,"rooms":null,"district":null,"area":null,"contact":null,"agency":false,"reason":"..."}]}

Listings:
${JSON.stringify(compact, null, 1)}`;
}
