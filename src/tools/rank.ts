/**
 * BM25 ranking over tool metadata for the catalog search. Follows the same rules as pi's built-in
 * `tool_search` ranker (which pi does not export):
 * - tools that match more of the query's terms rank first, whatever their scores;
 * - a term in the tool name outweighs any number of mentions in the description;
 * - a query that is exactly a tool name (or its last `__` segment) ranks that tool first.
 */

export interface SearchDocument {
	name: string;
	/** Description plus parameter names and descriptions. */
	text: string;
	/** Namespace name and description, for example an MCP server. Shared by all its tools. */
	namespaceText?: string;
}

export interface RankedMatch {
	name: string;
	score: number;
}

const STOP_WORDS = new Set(
	"a an and are as at be by for from in is it of on or that the this to with".split(" "),
);

const NAME_WEIGHT = 3;
const NAMESPACE_WEIGHT = 0.5;
const K1 = 1.2;
const B = 0.75;

function stem(term: string): string {
	if (term.length > 4 && term.endsWith("ies")) return `${term.slice(0, -3)}y`;
	if (term.length > 4 && /(ches|shes|sses|xes|zes)$/.test(term)) return term.slice(0, -2);
	if (term.length > 3 && term.endsWith("s") && !term.endsWith("ss")) return term.slice(0, -1);
	return term;
}

/** Splits identifiers and prose into lowercase, singular terms without stop words. */
export function tokenize(text: string): string[] {
	return text
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u)
		.filter((w) => w.length > 0 && !STOP_WORDS.has(w))
		.map(stem);
}

function normalizeName(name: string): string {
	return name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_]/g, "_");
}

export function rankTools(query: string, documents: SearchDocument[], limit: number): RankedMatch[] {
	const queryTerms = new Set(tokenize(query));
	if (queryTerms.size === 0 || documents.length === 0 || limit <= 0) return [];

	const indexed = documents.map((doc) => {
		const counts = new Map<string, number>();
		for (const term of tokenize(doc.text)) counts.set(term, (counts.get(term) ?? 0) + 1);
		const segments = doc.name.split("__");
		return {
			name: doc.name,
			nameTerms: new Set(tokenize(doc.name)),
			localTerms: [...new Set(tokenize(segments[segments.length - 1] ?? doc.name))],
			counts,
			length: [...counts.values()].reduce((a, b) => a + b, 0),
			nsTerms: new Set(tokenize(doc.namespaceText ?? "")),
		};
	});
	const avgLength = indexed.reduce((n, d) => n + d.length, 0) / indexed.length || 1;
	const idf = new Map<string, number>();
	for (const term of queryTerms) {
		const df = indexed.filter(
			(d) => d.nameTerms.has(term) || d.counts.has(term) || d.nsTerms.has(term),
		).length;
		idf.set(term, Math.log(1 + (indexed.length - df + 0.5) / (df + 0.5)));
	}
	const fullNameBonus = [...idf.values()].reduce((a, b) => a + b, 0);
	const exactQuery = normalizeName(query);

	const matches: (RankedMatch & { covered: number; exact: boolean })[] = [];
	for (const d of indexed) {
		const norm = K1 * (1 - B + (B * d.length) / avgLength);
		let score = 0;
		let covered = 0;
		for (const term of queryTerms) {
			const count = d.counts.get(term) ?? 0;
			const weight =
				(d.nameTerms.has(term) ? NAME_WEIGHT : 0) +
				(d.nsTerms.has(term) ? NAMESPACE_WEIGHT : 0) +
				(count * (K1 + 1)) / (count + norm);
			if (weight > 0) covered++;
			score += (idf.get(term) ?? 0) * weight;
		}
		if (score === 0) continue;
		if (d.localTerms.length > 0 && d.localTerms.every((t) => queryTerms.has(t))) score += fullNameBonus;
		const name = normalizeName(d.name);
		const exact = name === exactQuery || name.endsWith(`__${exactQuery}`);
		matches.push({ name: d.name, score, covered, exact });
	}
	return matches
		.sort((a, b) => Number(b.exact) - Number(a.exact) || b.covered - a.covered || b.score - a.score)
		.slice(0, limit)
		.map(({ name, score }) => ({ name, score }));
}
