const FIELDS = Object.entries({
  title: 1, alias: 0.96, workspaceTitle: 0.87, project: 0.85, cwd: 0.70, recentSnippet: 0.61,
  taskSubject: 0.58, summary: 0.56, id: 0.42,
});
const LITERAL_FIELDS = ['title', 'id', 'workspaceTitle', 'project', 'cwd'];
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const HAS_CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const MAX_TERMS = 96;

function normalize(value) {
  return String(value ?? '').normalize('NFKC')
    .replace(/\[REDACTED\]/gi, ' ')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(CJK_RUN, ' $& ')
    .toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim();
}

function termsOf(phrase) {
  const terms = new Set();
  const cjkPhrases = [];
  for (const word of phrase.split(' ').filter(Boolean)) {
    if (!HAS_CJK.test(word)) {
      terms.add(word);
      continue;
    }
    const chars = [...word];
    if (chars.length > 2) cjkPhrases.push(word);
    if (chars.length <= 2) terms.add(word);
    else {
      for (let i = 1; i < chars.length; i++) {
        if (chars[i - 1] !== chars[i]) terms.add(chars[i - 1] + chars[i]);
      }
      if (new Set(chars).size === 1) terms.add(chars[0] + chars[0]);
    }
  }
  return { terms: [...terms].slice(0, MAX_TERMS), cjkPhrases };
}

function oneEdit(term, word) {
  if (term.length > word.length) return oneEdit(word, term);
  if (word.length - term.length > 1) return false;
  let pivot = 0;
  while (pivot < term.length && term[pivot] === word[pivot]) pivot++;
  if (term.length < word.length) return term.slice(pivot) === word.slice(pivot + 1);
  if (term.slice(pivot + 1) === word.slice(pivot + 1)) return true;
  return term[pivot] === word[pivot + 1] && term[pivot + 1] === word[pivot] &&
    term.slice(pivot + 2) === word.slice(pivot + 2);
}

function wordQuality(term, field) {
  if (HAS_CJK.test(term)) return field.text.includes(term) ? 1 : 0;
  if (field.words.has(term)) return 1;
  if (term.length < 3) return 0;
  let quality = 0;
  for (const word of field.latin) {
    if (word.startsWith(term) && word.length - term.length <= 6) quality = Math.max(quality, 0.85);
    if (term.length < 4 || !/^[a-z]+$/.test(term) || !/^[a-z]+$/.test(word)) continue;
    if (oneEdit(term, word)) quality = Math.max(quality, 0.73);
    if (term[0] !== word[0] || word.length <= term.length || word.length > term.length + 3) continue;
    let index = 0;
    for (const char of word) if (char === term[index]) index++;
    if (index === term.length) quality = Math.max(quality, 0.56);
  }
  return quality;
}

export function indexSession(item) {
  const fieldTexts = FIELDS.flatMap(([name, weight]) => {
    if (name === 'project' && (item.workspaceTitle === item.project || (!item.workspaceTitle &&
        String(item.cwd || '').split(/[\\/]/).filter(Boolean).at(-1) === item.project))) return [];
    const values = name === 'alias' ? item.alias || [] : [item[name]];
    return values.map(normalize).filter(Boolean).map(text => {
      const words = new Set(text.split(' '));
      return { name, weight, text, words, latin: [...words].filter(word => !HAS_CJK.test(word)) };
    });
  });
  return { item, fields: fieldTexts, updated: Date.parse(item.updatedAt) || 0 };
}

function display(item, meta) {
  const { recentSnippet, taskSubject, alias, ...row } = item;
  if (!meta) return row;
  const { matchedOn, matchedTerms, score, relevance } = meta;
  const source = (matchedOn.includes('taskSubject') ? taskSubject :
    matchedOn.includes('recentSnippet') ? recentSnippet : matchedOn.includes('summary') ? item.summary : '') || '';
  const haystack = source.toLowerCase();
  const hit = matchedTerms.map(term => haystack.indexOf(term)).filter(position => position >= 0);
  const start = hit.length ? Math.max(0, Math.min(...hit) - 50) : 0;
  const snippet = (start ? '…' : '') + source.slice(start, start + (start ? 209 : 210));
  return { ...row, score, relevance, matchedOn, matchedTerms, snippet };
}

function newestFirst(left, right) {
  return right.updated - left.updated || left.item.id.localeCompare(right.item.id) ||
    left.item.agent.localeCompare(right.item.agent);
}

export function rankSessions(index, query, fuzzy) {
  const literal = query.trim().toLowerCase();
  if (!literal) return [...index].sort(newestFirst).map(row => display(row.item));
  if (!fuzzy) return index.filter(({ item }) => LITERAL_FIELDS
    .some(field => String(item[field] ?? '').toLowerCase().includes(literal)))
    .sort(newestFirst).map(row => display(row.item));
  const phrase = normalize(query);
  if (!phrase) return [];
  const { terms, cjkPhrases } = termsOf(phrase);
  const count = terms.map(term => index.reduce((total, row) =>
    total + Number(row.fields.some(field => HAS_CJK.test(term) ? field.text.includes(term) : field.words.has(term))), 0));
  const weights = count.map(n => n ? Math.min(2.35, 1 + Math.log((index.length + 1) / (n + 1)) * 0.32) : 1);
  const maxWeight = weights.reduce((total, weight) => total + weight, 0);
  const idSearch = /^[a-z0-9_-]{8,80}$/.test(literal);
  const time = Date.now();
  const scored = [];

  for (const row of index) {
    const matches = new Set();
    const matchedTerms = [];
    let coverage = 0;
    let strength = 0;
    for (let i = 0; i < terms.length; i++) {
      let best = 0;
      let quality = 0;
      for (const field of row.fields) {
        const match = wordQuality(terms[i], field);
        if (!match) continue;
        matches.add(field.name);
        best = Math.max(best, field.weight * match);
        quality = Math.max(quality, match);
      }
      if (best) {
        matchedTerms.push(terms[i]);
        strength += weights[i] * best;
        coverage += weights[i] * quality;
      }
    }
    const explicitId = idSearch && row.item.id.toLowerCase().startsWith(literal);
    if (!strength && !explicitId) continue;
    if (explicitId) matches.add('id');
    let phraseBonus = 0;
    for (const field of row.fields) {
      const found = field.text.includes(phrase);
      const contiguous = cjkPhrases.reduce((longest, part) =>
        field.text.includes(part) ? Math.max(longest, [...part].length) : longest, 0);
      phraseBonus = Math.max(phraseBonus, found ? field.weight * (field.text === phrase ? 0.14 : 0.09) :
        field.weight * Math.min(0.07, contiguous * 0.012));
    }
    const ageDays = row.updated ? Math.max(0, (time - row.updated) / 86_400_000) : Infinity;
    const textScore = 0.19 * coverage / maxWeight + 0.65 * strength / maxWeight + phraseBonus;
    const score = Math.max(explicitId ? 0.97 : 0, textScore * (1 + 0.035 / (1 + ageDays / 21)));
    scored.push({ ...row, meta: { score: Number((100 * score).toFixed(3)),
      relevance: Number(Math.min(1, score).toFixed(4)),
      matchedTerms: matchedTerms.slice(0, 32), matchedOn: FIELDS.map(([field]) => field).filter(field => matches.has(field)) } });
  }
  return scored.sort((a, b) => b.meta.score - a.meta.score || newestFirst(a, b))
    .map(row => display(row.item, row.meta));
}

export function recommendSession(items, query, fuzzy) {
  const empty = { bestMatch: null, confidence: 'low', ambiguous: false, needsConfirmation: true };
  if (!query.trim()) return { ...empty, reason: '尚未提供关键词。' };
  if (!fuzzy) return { ...empty, reason: '精确模式仅筛选文本，请确认目标会话。' };
  if (!items.length) return { ...empty, reason: '未找到相关会话，请补充项目或关键词。' };
  const [first, second] = items;
  const { agent, id, title, project, workspaceTitle, relevance } = first;
  const bestMatch = { agent, id, title, project: project || workspaceTitle || null, relevance };
  const gap = second ? relevance - second.relevance : 1;
  const shortTopic = /^\p{Script=Han}{3,7}$/u.test(query.trim()) && second?.relevance >= 0.45 &&
    !normalize(title).includes(normalize(query)) && !first.matchedOn.includes('alias');
  const ambiguous = Boolean(second && (shortTopic || gap < Math.max(0.045, relevance * 0.1)));
  const confidence = relevance >= 0.77 && !ambiguous ? 'high' : relevance >= 0.52 ? 'medium' : 'low';
  const needsConfirmation = ambiguous || confidence === 'low' || Boolean(first.archived);
  const reason = first.archived ? '最相关会话已归档，请确认可接单的会话。' :
    shortTopic ? '短词命中多个相关会话，请确认项目或补充主题。' :
    ambiguous ? '前两条结果分数接近，请用项目、标题或会话 ID 消歧。' :
    confidence === 'low' ? '最高相关度偏低，请确认后再派单。' : '首选会话与关键词匹配，并且领先下一条结果。';
  return { bestMatch, confidence, ambiguous, needsConfirmation, reason };
}
