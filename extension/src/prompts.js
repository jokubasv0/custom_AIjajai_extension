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
- Room counts are exact: "2 rooms" or "two rooms" means rooms 2, roomsMin 2, roomsMax 2. Use a range only when the user says "up to", "at least", "1-2" or similar. The words "no more than 600 eur" apply to the price, never to the rooms.
- districts - place names only (neighbourhoods, cities).
- mustExclude - things the user explicitly does not want (e.g. "agency", "shared room").
- noAgency - true only if the user explicitly rejects agency/broker listings.
- summary - one short sentence describing what the user wants.`;
}

export function buildClassifyPrompt({ query, criteria, posts }) {
  // Short keys and numbers keep the reply small: generation time is reply
  // length, and this reply is one line per listing.
  const compact = posts.map((p, i) => ({
    n: i + 1,
    text: (p.text || "").slice(0, 1400),
    comments: (p.comments || []).slice(0, 3).map((c) => (c.text || "").slice(0, 400)).filter(Boolean),
  }));

  return `You judge rental listings for one renter. Use only the text given.

The renter wants:
"""
${query}
"""

Criteria:
${JSON.stringify(criteria || {})}

Return JSON only, one object per listing, in the order given:
{"results":[{"n":1,"f":true,"p":550,"r":2,"d":"Pašilaičiai","s":"..."},{"n":2,"f":false,"w":"3 rooms, over budget"}]}

Fields:
- n: the listing number from the input.
- f: true when it satisfies every criterion, otherwise false.
- w: only when f is false - at most 10 words saying what disqualifies it.
- p, r, d: price in EUR per month, rooms, district - only when stated, otherwise omit.
- s: only when f is true - at most 3 short sentences describing this flat for the renter: rooms, price, area, district, floor, condition, what is included, who to contact. Plain description, no ad language, no opinions, no markdown.

Rules:
- Rooms must match exactly. "2 rooms" means two, unless the renter said "up to", "at least", "2+" or a range.
- Details may be in the post or in the comments; check both.
- A missing price alone does not disqualify.
- Never invent a number. No other keys, no text outside the JSON.

Listings:
${JSON.stringify(compact)}`;
}
