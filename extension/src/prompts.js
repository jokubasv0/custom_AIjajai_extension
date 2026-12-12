// All model instructions live here. Nothing assumes what is being searched for:
// the person's words and the group itself decide that.

export function buildExtractPrompt({ query, groupName } = {}) {
  return `A person is searching in a Facebook group${groupName ? ` called "${groupName}"` : ""}.

Their words:
"""
${query || ""}
"""

Work out what they are after the way a friend would, using both their words and the group itself.

Return ONLY JSON:
{"subject":"what they want, a few words","kind":"rent","currency":"EUR","priceMax":null,"priceMin":null,"per":null,"places":[],"mustExclude":[],"noAgency":false,"keywords":[],"details":{},"summary":"one sentence"}

Rules:
- subject: the thing itself, in the language of the query, e.g. "2-room flat", "child bike", "office space".
- kind: the transaction or type in your own one or two words (rent, sale, job, service, giveaway...). Not from a fixed list.
- The group tells you what kind of thing is being offered, and nothing more. It may fill "subject" and "kind": in a group about renting flats, "2 rooms" means a rental flat; in a group about used phones, "256GB" means a phone.
- The group is not a filter. Never turn its name or topic into a requirement: a group called "... be tarpininku" does not make noAgency true, a group for one city does not add that city to places, and its description never becomes a limit, a count or an exclusion.
- Counts are exact: "2 rooms" means exactly two; use a range only when they say "up to", "at least" or "1-2". A phrase like "no more than 600" applies to the price, never to a count.
- priceMax, priceMin: numbers only, taken from what they said.
- per: "month", "night", "total" and so on when stated or clearly implied, otherwise null.
- places: place names only (neighbourhoods, cities, regions).
- details: every other stated requirement as short lowercase English keys, e.g. {"rooms":2}, {"year":2015}, {"size":"60 m2"}. Empty object when nothing else was stated.
- mustExclude: only what the person's own words reject. noAgency is true only when they themselves say no agents, no brokers, no middlemen.
- Never invent a requirement. Use null or an empty list when it was not said.`;
}

export function buildClassifyPrompt({ query, criteria, posts, groupName } = {}) {
  // Short keys and numbers keep the reply small: generation time is reply
  // length, and this reply is one line per post.
  const compact = (posts || []).map((p, i) => ({
    n: i + 1,
    text: (p.text || "").slice(0, 1400),
    comments: (p.comments || []).slice(0, 3).map((c) => (c.text || "").slice(0, 400)).filter(Boolean),
  }));

  return `You screen posts from a Facebook group${groupName ? ` called "${groupName}"` : ""} for one person.

They said:
"""
${query || ""}
"""

What that means:
${JSON.stringify(criteria || {})}

Return JSON only, one object per post, in the order given:
{"results":[{"n":1,"f":true,"p":550,"per":"month","d":"Pašilaičiai","x":{"rooms":2,"area":54},"s":"..."},{"n":2,"f":false,"w":"3 rooms, over budget"}]}

Fields:
- n: the post number from the input.
- f: true when the post offers what the person wants and meets every limit they gave.
- w: only when f is false - at most 10 words on what disqualifies it.
- p: the price as a number, only when the post states one.
- per: what that price covers when stated ("month", "total", "night").
- d: the place named in the post, if any.
- x: other stated facts as {"key": value} with short lowercase English keys, e.g. {"rooms":2}, {"area":54}, {"year":2015}. Only facts written in the text.
- s: only when f is true - at most 3 short sentences describing the offer plainly for the person: what it is, the numbers that matter, place, condition, what is included, how to reach them. No ad language, no opinions, no markdown.

Rules:
- Read the request like a person: a limit is a limit ("up to 600" is a maximum), a count is exact unless they said otherwise.
- If the group is about one kind of thing, assume that kind even when the person did not name it.
- Details may be in the post or in the comments; read both.
- A missing price alone does not disqualify.
- Judge only what the post says. Never invent numbers, never add keys, no text outside the JSON.

Posts:
${JSON.stringify(compact)}`;
}
