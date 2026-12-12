import { fail } from "./errors.ts";
import { all, cloud, idSet } from "./store.ts";
import { embeddings } from "./embeddings.ts";

const stop = new Set(
  "a an the and or for from to of with how what which much many long when where who why my is are was were be does do did it in on at by as me i can you tell please document documents say about that this its according his her their him they them have has had must would could should".split(
    " ",
  ),
);
const identifier =
  /\b[A-Z][A-Z0-9]{0,15}(?:[-_/][A-Z0-9]{1,12})*[-_/]\d[A-Z0-9]{0,11}\b/gi;
export const serviceLevel =
  /\b(?:SLAs?|service[ -]levels?|uptime|availability|response time|resolution time)\b/i;

function terms(text: string) {
  return [
    ...new Set(
      (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter(
        (word) => !stop.has(word),
      ),
    ),
  ];
}

function stem(word: string) {
  if (word === "built") return "build";
  if (word.length <= 4) return word;
  return word.replace(/(?:ing|ed|es|s)$/, "").replace(/(.)\1$/, "$1");
}

export function identifiers(text: string) {
  return [
    ...new Set((text.match(identifier) || []).map((id) => id.toUpperCase())),
  ];
}

export type Hit = {
  passageId: number;
  heading: string;
  doc: string;
  version: number;
  name: string;
  page: number;
  body: string;
  similarity?: number;
};

export type AnswerHit = Hit & { summary?: string };
type Candidate = { hit: Hit; score: number; state: Query; anchors: string[] };
type Query = {
  text: string;
  words: string[];
  stems: Set<string>;
  related: Set<string>;
};
type Document = { id: string; version: number };

function makeQuery(text: string): Query {
  const words = terms(text).slice(0, 18);
  const expansions = [
    [
      /\b(?:sla|service.level|contractual commitments?)\b/i,
      "availability uptime response resolution agreement",
    ],
    [
      /\b(?:compensation|reimbursement|refund)\b/i,
      "credit refund reimbursement payout",
    ],
    [
      /\b(?:recover\w*|restore\w*|downtime)\b/i,
      "outage restored downtime duration resolution",
    ],
    [/\b(?:customer|account holder)\b/i, "client organization account"],
  ] as const;
  const related = expansions.flatMap(([pattern, matches]) =>
    pattern.test(text) ? terms(matches) : [],
  );
  return {
    text,
    words: [...new Set([...words, ...related])],
    stems: new Set(words.map(stem)),
    related: new Set(related.map(stem)),
  };
}

function splitQuestion(question: string) {
  const clauses = question
    .split(
      /[?;]+|,\s*(?:and\s+)?(?=(?:what|which|who|when|where|why|how)\b)|\band\s+(?=(?:what|which|who|when|where|why|how)\b)/i,
    )
    .map((part) => part.trim());
  return [...new Set(clauses)]
    .map(makeQuery)
    .filter((query) => query.words.length)
    .slice(0, 6);
}

function overlap(text: string, stems: Set<string>) {
  return [...new Set(terms(text).map(stem))].filter((word) => stems.has(word))
    .length;
}

function score(hits: Hit[], query: Query, anchor: string[] = []): Candidate[] {
  return hits
    .flatMap((hit, index) => {
      const text = hit.heading + "\n" + hit.body;
      const n = overlap(text, query.stems);
      const related = overlap(text, query.related);
      const found = identifiers(text);
      const matchesAnchor = anchor.some((id) => found.includes(id));
      const similarity = Number(hit.similarity || 0);
      if (anchor.length && !matchesAnchor) return [];
      if (
        !matchesAnchor &&
        n < Math.min(query.stems.size, 2) &&
        !(n > 0 && related > 0) &&
        similarity < (n > 0 ? 0.72 : 0.78)
      )
        return [];
      return [
        {
          hit,
          state: query,
          anchors: anchor,
          score:
            (matchesAnchor ? 3 : 0) +
            (n / Math.max(1, query.stems.size)) * 2 +
            Math.min(related, 3) * 0.38 +
            Math.min(3, overlap(hit.heading, query.stems)) * 0.24 +
            similarity +
            0.25 / (index + 1),
        },
      ];
    })
    .sort((a, b) => b.score - a.score);
}

function family(id: string) {
  return id.replace(/\d[A-Z0-9]*$/, "");
}

function linkedIds(
  candidates: Candidate[],
  anchors: string[],
  excluded: string[],
) {
  const counts = new Map<string, number>();
  const anchorFamilies = new Set(anchors.map(family));
  const used = new Set<number>();
  for (const { hit, score } of [...candidates].sort(
    (a, b) => b.score - a.score,
  )) {
    if (used.has(hit.passageId) || (!anchors.length && score < 1.6)) continue;
    used.add(hit.passageId);
    if (used.size > 24) break;
    for (const line of hit.body.split("\n")) {
      const ids = identifiers(line);
      if (
        ids.length > 5 ||
        (anchors.length && !ids.some((id) => anchors.includes(id)))
      )
        continue;
      for (const id of ids) {
        if (excluded.includes(id) || anchorFamilies.has(family(id))) continue;
        counts.set(id, (counts.get(id) || 0) + 1 / Math.max(1, ids.length - 1));
      }
    }
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([id]) => id);
}

function budgeted(lanes: Candidate[][]) {
  const chosen = new Map<number, Candidate>();
  let bytes = 0;
  function add(candidate: Candidate) {
    const { hit } = candidate;
    const cost = Buffer.byteLength(hit.name + hit.heading + hit.body) + 100;
    // Budget for serialized evidence, including UTF-8 text and citation metadata.
    if (chosen.has(hit.passageId) || bytes + cost > 22_000 || chosen.size >= 28)
      return;
    bytes += cost;
    chosen.set(hit.passageId, candidate);
  }
  for (let rank = 0; rank < 2; rank++)
    for (const lane of lanes) if (lane[rank]) add(lane[rank]);
  const allCandidates = lanes.flat().sort((a, b) => b.score - a.score);
  const covered = new Set([...chosen.values()].map(({ hit }) => hit.doc));
  for (const candidate of allCandidates) {
    if (covered.has(candidate.hit.doc)) continue;
    add(candidate);
    covered.add(candidate.hit.doc);
  }
  for (const candidate of allCandidates) add(candidate);
  return [...chosen.values()];
}

export async function retrieve(
  owner: number,
  question: string,
  ids: string[],
  previous: string,
  signal?: AbortSignal,
) {
  if (!ids.length) throw fail(400, "Select at least one PDF for this chat.");
  const docs = await all<Document>(
    `SELECT id,version FROM documents WHERE owner=? AND state='ready' AND id IN (${idSet}) ORDER BY updated DESC,id`,
    owner,
    JSON.stringify(ids),
  );
  if (docs.length !== ids.length)
    throw fail(409, "A selected PDF is unavailable. Review your selection.");
  const context =
    /\b(it|they|those|them|his|her|their|that limit|that policy|instead|what about|how about)\b/i.test(
      question,
    )
      ? previous
      : "";
  const identity =
    /\b(?:(?:his|her|their|whose|full|candidate(?:'s|’s)|applicant(?:'s|’s))\s+(?:full\s+)?name|who.{0,24}(?:résumé|resume|cv)|who is (?:he|she|the candidate|the applicant))\b/i.test(
      question,
    ) || /^name[?.!\s]*$/i.test(question.trim());
  const overview =
    !identifiers(question).length &&
    /\b(summari[sz]e|summar(?:y|ies)|overview|main (?:goal|idea|point|purpose|topic)|key (?:takeaways|points)|what (?:are|is).{0,50}about|what.{0,40}(?:documents?|pdfs?).{0,20}(?:contain|cover)|what.{0,12}(?:inside|in (?:each|both|these)))\b/i.test(
      question,
    );
  const heading = cloud ? "p.heading" : "m.heading_path";
  const columns = `p.id AS "passageId",p.doc,d.version,d.name,${heading} AS heading,p.page,p.body`;
  const joins = cloud ? "" : "JOIN chunk_meta m ON m.passage=p.id";
  const scope = `d.owner=? AND d.state='ready' AND d.id IN (${idSet})`;
  const params = [owner, JSON.stringify(ids)] as const;
  const primary = makeQuery(question);
  const clauses = splitQuestion(question);

  async function search(
    query: Query,
    anchors: string[],
    vector: number[] | null,
  ) {
    signal?.throwIfAborted();
    const phrases = anchors.map((id) => id.split(/[-_/]/).join(" "));
    const words = [...new Set([...query.words, ...terms(context).slice(0, 8)])];
    if (!words.length && !phrases.length) return [];
    if (cloud) {
      const anchorQuery = phrases.map(
        (id) => `'${id.split(" ").join("' <-> '")}'`,
      );
      const lookup = [...words.map((word) => `'${word}'`), ...anchorQuery].join(
        " | ",
      );
      return all<Hit>(
        `WITH search AS (SELECT to_tsquery('english',?) AS query,
          CASE WHEN ?='' THEN NULL ELSE to_tsquery('simple',?) END AS anchor,
          ?::extensions.vector AS vector),
        candidates AS MATERIALIZED (
          SELECT ${columns},ts_rank_cd(p.search_vector,search.query) AS weight,
            CASE WHEN search.anchor IS NULL THEN false ELSE to_tsvector('simple',translate(p.body,'-_/','   ')) @@ search.anchor END AS exact,
            CASE WHEN search.vector IS NOT NULL AND p.embedding IS NOT NULL
              THEN 1 - (p.embedding OPERATOR(extensions.<=>) search.vector) ELSE 0 END AS similarity
          FROM passages p JOIN documents d ON d.id=p.doc CROSS JOIN search WHERE ${scope}
        ), ranked AS (
          SELECT *,row_number() OVER(PARTITION BY doc ORDER BY exact DESC,(weight + similarity * 0.35) DESC,page,"passageId") AS pos
          FROM candidates WHERE weight>0 OR exact OR similarity>=0.62
        ) SELECT * FROM ranked WHERE pos<=5 ORDER BY pos,exact DESC,(weight + similarity * 0.35) DESC,page,"passageId" LIMIT 180`,
        lookup,
        anchorQuery.join(" | "),
        anchorQuery.join(" | "),
        vector ? JSON.stringify(vector) : null,
        ...params,
      );
    }
    const lookup = [...phrases, ...words]
      .map((word) => `"${word}"`)
      .join(" OR ");
    const hits = await all<Hit>(
      `WITH candidates AS MATERIALIZED (
        SELECT ${columns},bm25(search) AS weight
        FROM search JOIN passages p ON p.id=search.rowid JOIN documents d ON d.id=p.doc ${joins}
        WHERE search MATCH ? AND ${scope}
      ), ranked AS (
        SELECT *,row_number() OVER(PARTITION BY doc ORDER BY weight,page,"passageId") AS pos FROM candidates
      ) SELECT * FROM ranked WHERE pos<=5 ORDER BY pos,weight,page,"passageId" LIMIT 180`,
      lookup,
      ...params,
    );
    if (!phrases.length) return hits;
    // Reserve exact identifier matches even when general terms dominate the lexical rank.
    const exact = await all<Hit>(
      `SELECT ${columns} FROM search JOIN passages p ON p.id=search.rowid
        JOIN documents d ON d.id=p.doc ${joins} WHERE search MATCH ? AND ${scope}
        ORDER BY bm25(search),p.page,p.id LIMIT 90`,
      phrases.map((phrase) => `"${phrase}"`).join(" OR "),
      ...params,
    );
    return [
      ...new Map(
        [...exact, ...hits].map((hit) => [hit.passageId, hit]),
      ).values(),
    ];
  }

  let lanes: Candidate[][];
  if (identity || overview) {
    const hits = await all<Hit>(
      `WITH ranked AS (
        SELECT ${columns},row_number() OVER(PARTITION BY p.doc ORDER BY p.page,p.id) AS pos,
        ntile(6) OVER(PARTITION BY p.doc ORDER BY p.page,p.id) AS part
        FROM passages p JOIN documents d ON d.id=p.doc ${joins} WHERE ${scope}
      ), representative AS (
        SELECT *,row_number() OVER(PARTITION BY doc,part ORDER BY length(body) DESC,"passageId") AS pick FROM ranked
      ) SELECT * FROM representative WHERE ${identity ? "pos<=4" : "pick=1"} ORDER BY pos,doc`,
      ...params,
    );
    lanes = [
      hits.map((hit) => ({ hit, score: 1, state: primary, anchors: [] })),
    ];
  } else {
    const anchors = identifiers(question + "\n" + context).slice(0, 4);
    const queries = clauses.length > 1 ? clauses : [primary];
    const vectors = cloud
      ? await embeddings(
          queries.map(({ text }) => text),
          signal,
        )
      : [];
    const candidates = await Promise.all(
      queries.map(async (query, i) => {
        const hits = await search(query, anchors, vectors[i] ?? null);
        const lexical = score(hits, query, anchors);
        if (cloud || anchors.length || lexical.length || !hits.length)
          return lexical;
        // A small local semantic rerank can recover synonym-heavy matches from the FTS shortlist.
        const shortlist = hits.slice(0, 8);
        const [vector, ...matches] = await embeddings(
          [
            query.text,
            ...shortlist.map((hit) => hit.heading + "\n" + hit.body),
          ],
          signal,
        );
        return score(
          shortlist.map((hit, pos) => ({
            ...hit,
            similarity:
              (vector &&
                matches[pos]?.reduce(
                  (sum, value, j) => sum + value * vector[j],
                  0,
                )) ||
              0,
          })),
          query,
        );
      }),
    );
    lanes = candidates;
    let seeds = candidates;
    let frontier = anchors;
    const visited = new Set(anchors);
    const families = new Set(anchors.map(family));
    for (
      let hop = 0;
      hop < 2 && (anchors.length || clauses.length > 1);
      hop++
    ) {
      const discovered = linkedIds(seeds.flat(), frontier, [...visited]);
      if (!discovered.length) break;
      for (const id of discovered) visited.add(id);
      frontier = discovered;
      seeds = await Promise.all(
        queries.map(async (query) => {
          const hits = await search(query, discovered, null);
          const related = hits.filter((hit) =>
            hit.body.split("\n").some((line) => {
              const found = identifiers(line);
              return (
                found.some((id) => discovered.includes(id)) &&
                (found.some((id) => anchors.includes(id)) ||
                  !found.some((id) => families.has(family(id))))
              );
            }),
          );
          return score(related, query, discovered);
        }),
      );
      lanes = lanes.map((lane, i) => [...lane, ...seeds[i]]);
    }
    lanes = lanes.map((lane) => {
      const seen = new Set<number>();
      return lane
        .sort((a, b) => b.score - a.score)
        .filter(({ hit }) => {
          if (seen.has(hit.passageId)) return false;
          seen.add(hit.passageId);
          return true;
        });
    });
  }
  signal?.throwIfAborted();
  if (!identity && !overview) {
    lanes = lanes.map((lane, index) => {
      const query = clauses.length > 1 ? clauses[index] : primary;
      return /\b(?:SLAs?|service[ -]levels?)\b/i.test(query.text)
        ? lane.filter(({ hit }) =>
            serviceLevel.test(hit.heading + "\n" + hit.body),
          )
        : lane;
    });
  }
  const evidence = budgeted(lanes).map(({ hit }) => hit);
  const missing =
    !identity &&
    !overview &&
    clauses.length > 1 &&
    lanes.some((lane) => !lane.length);
  return { evidence, lanes, clauses, identity, overview, context, missing };
}

function excerpt({ hit, state, anchors }: Candidate, overview: boolean) {
  const projects = state.stems.has("project");
  const lines = hit.body.split("\n");
  let best = 0;
  let bestWeight = 0;
  for (const [index, line] of lines.entries()) {
    const weight =
      overlap(line, state.stems) * 2 +
      overlap(line, state.related) +
      (identifiers(line).some((id) => anchors.includes(id)) ? 3 : 0);
    if (weight > bestWeight) [best, bestWeight] = [index, weight];
  }
  // Keep the source header and matching record together when a table has many IDs.
  const matched = lines.filter((line) =>
    identifiers(line).some((id) => anchors.includes(id)),
  );
  const header = lines.find(
    (line) => / {3,}|\t/.test(line) && !identifiers(line).length,
  );
  if (
    header &&
    matched.length &&
    matched.length < lines.length &&
    matched.some((line) => / {3,}|\t/.test(line))
  ) {
    return [header, ...matched.slice(0, 3)].join("\n").slice(0, 680);
  }
  const content = lines
    .slice(
      projects || overview ? best : Math.max(0, best - 1),
      best + (projects ? 5 : 3),
    )
    .join("\n")
    .trim();
  // Keep the matched row in view even when the preceding line is very long.
  return (
    content.length > 680 && bestWeight > 0
      ? lines
          .slice(best, best + 3)
          .join("\n")
          .trim()
      : content
  ).slice(0, 680);
}

export function localAnswer(
  result: Awaited<ReturnType<typeof retrieve>>,
): AnswerHit[] {
  const { lanes, identity, overview, clauses } = result;
  if (identity) {
    for (const { hit } of lanes.flat()) {
      if (
        !/résumé|resume|\bcv\b/i.test(hit.name) &&
        !lanes[0].some(({ hit }) =>
          /experience|education|skills/i.test(hit.body),
        )
      )
        continue;
      const name = hit.body.trim().split(/\n|\s{2,}|\|/)[0];
      if (
        /^\p{Lu}[\p{L}.'’\-]{1,30}(?: \p{Lu}[\p{L}.'’\-]{1,30}){1,3}$/u.test(
          name,
        ) &&
        !/^(?:professional|software|summary|curriculum|work|experience|education|selected|technical|project|contact)\b/i.test(
          name,
        )
      )
        return [{ ...hit, summary: name }];
    }
    return [];
  }
  const selected: AnswerHit[] = [];
  const seen = new Set<number>();
  for (const lane of lanes) {
    const byDoc = new Map<string, number>();
    for (const entry of lane) {
      const { hit, state } = entry;
      const count = byDoc.get(hit.doc) ?? 0;
      if (
        seen.has(hit.passageId) ||
        count >= (overview ? 1 : state.stems.has("project") ? 2 : 1)
      )
        continue;
      const summary = excerpt(entry, overview);
      if (!summary) continue;
      selected.push({ ...hit, summary });
      seen.add(hit.passageId);
      byDoc.set(hit.doc, count + 1);
      if (clauses.length > 1 && byDoc.size >= 2) break;
    }
  }
  return selected;
}
