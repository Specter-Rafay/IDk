require('dotenv').config();
const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const GEMINI_API_BASE = [
  'https:',
  '',
  'generativelanguage.googleapis.com',
  'v1beta',
  'models'
].join('/');

// Best available model first (Gemini 4 Hydrogen is the strongest free-tier Gemini 4 model;
// set GEMINI_MODEL=gemini-4-carbon or gemini-4-neon if using a paid API key).
// Other models are used ONLY if the primary model fails or is down.
const MODEL_CANDIDATES = Array.from(
  new Set(
    [
      (process.env.GEMINI_MODEL || '').trim(),
      'gemini-4-hydrogen',
      'gemini-3.5-flash-lite',
      'gemini-3.8-flash',
      'gemini-3.6-flash'
    ].filter(Boolean)
  )
);

const RESEARCH_SYSTEM_INSTRUCTION = `You are a sharp, experienced Model United Nations (MUN) strategist and United Nations legal researcher.

NON-NEGOTIABLE RULES:
1. Plain, human, non-generic English:
   - Write like a smart, confident human delegate speaking to a real room—NOT like a generic AI essay.
   - Use simple, direct, clear words that every delegate in the room immediately understands.
   - NEVER use overused AI words or pretentious vocabulary: avoid "delve", "underscore", "testament", "tapestry", "multifaceted", "paramount", "imperative", "beacon", "galvanize", "unwavering", "holistic", "foster", "myriad", "catalyze", "utilize", "ramifications", "mitigate", "curtail", "equitable", "intricate", "stands at a crossroads", or "in today's interconnected world".
   - Prefer short, punchy sentences and concrete everyday words ("use" not "utilize", "fair" not "equitable", "stop" not "curtail", "effect" not "ramification", "important" not "paramount").
2. Factual accuracy:
   - Cite ONLY real, verifiable treaties, specific treaty articles, UN Charter chapters, real UN bodies (UNCLOS, IMO, IAEA, UNCTAD, UNODC, ICJ, WTO), real historical dates, and documented events.
   - NEVER invent fake UN resolution numbers, fake treaty articles, or fake statistics. If an exact figure is uncertain, state the verified legal rule or plain fact instead.
3. Committee mandate accuracy:
   - Respect what the committee can legally do. Only UNSC can pass binding Chapter VII measures, sanctions, or peacekeeping mandates. UNGA committees, ECOSOC, and UNHRC can only recommend, urge, create working groups, or request reports.
4. Real foreign policy:
   - Reflect the assigned country's actual national interests, alliances, economic dependencies, treaty status, and red lines—never generic textbook platitudes.`;

const DATA_DIR = path.join(__dirname, 'data');
const SAVED_FILE = path.join(DATA_DIR, 'saved.json');
const JOBS_FILE = path.join(DATA_DIR, 'jobs.json');
const MAX_SAVED = 200;
const MAX_JOBS = 60;

let memorySaved = [];
let memoryJobs = [];

function loadJsonArray(filePath) {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, JSON.stringify([], null, 2));
      return [];
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveJsonArray(filePath, items) {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(items, null, 2));
  } catch {}
}

memorySaved = loadJsonArray(SAVED_FILE);
memoryJobs = loadJsonArray(JOBS_FILE).map((job) =>
  job.status === 'running'
    ? { ...job, status: 'interrupted', error: 'Server restarted before completion.' }
    : job
);
saveJsonArray(JOBS_FILE, memoryJobs);

app.use(express.json({ limit: '1mb' }));

const publicDir = path.join(__dirname, 'public');
if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir));
}

app.use((req, res, next) => {
  const blocked = /^\/(data(\/|$)|server\.js$|package(-lock)?\.json$|\.)/i;
  if (blocked.test(req.path)) return res.status(404).end();
  next();
});
app.use(express.static(__dirname));

app.get('/', (_req, res) => {
  const publicIndex = path.join(publicDir, 'index.html');
  const rootIndex = path.join(__dirname, 'index.html');
  if (fs.existsSync(publicIndex)) return res.sendFile(publicIndex);
  if (fs.existsSync(rootIndex)) return res.sendFile(rootIndex);
  res
    .status(404)
    .send('index.html not found. Place index.html in public/index.html or the repository root.');
});

function readSaved() {
  const data = loadJsonArray(SAVED_FILE);
  if (data.length || memorySaved.length === 0) {
    memorySaved = data;
  }
  return memorySaved;
}

function writeSaved(items) {
  memorySaved = Array.isArray(items) ? items.slice(0, MAX_SAVED) : [];
  saveJsonArray(SAVED_FILE, memorySaved);
}

function appendSavedItem({ type, title, meta, content }) {
  const item = {
    id: `sf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    createdAt: new Date().toISOString(),
    type: String(type || 'Note').slice(0, 80),
    title: String(title || 'Untitled').slice(0, 200),
    meta: String(meta || '').slice(0, 300),
    content: String(content || '')
  };
  const nextItems = [item, ...readSaved()].slice(0, MAX_SAVED);
  writeSaved(nextItems);
  return { item, items: nextItems };
}

function readJobs() {
  return memoryJobs;
}

function upsertJob(job) {
  const exists = memoryJobs.some((j) => j.id === job.id);
  memoryJobs = exists
    ? memoryJobs.map((j) => (j.id === job.id ? job : j))
    : [job, ...memoryJobs].slice(0, MAX_JOBS);
  saveJsonArray(JOBS_FILE, memoryJobs);
  return job;
}

function extractJson(text) {
  const cleaned = String(text || '')
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const arrStart = cleaned.indexOf('[');
    const objStart = cleaned.indexOf('{');
    const start =
      arrStart !== -1 && (objStart === -1 || arrStart < objStart) ? arrStart : objStart;
    const end = start === arrStart ? cleaned.lastIndexOf(']') : cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error('Model returned invalid JSON. Please tap Generate again.');
  }
}

function extractGroundingSources(candidate) {
  const metadata = candidate?.groundingMetadata || {};
  const chunks = Array.isArray(metadata.groundingChunks) ? metadata.groundingChunks : [];
  const seen = new Set();
  const sources = [];
  for (const chunk of chunks) {
    const uri = chunk?.web?.uri;
    const title = chunk?.web?.title || uri;
    if (uri && !seen.has(uri)) {
      seen.add(uri);
      sources.push({ title: String(title).trim(), url: String(uri).trim() });
    }
  }
  const searchQueries = Array.isArray(metadata.webSearchQueries)
    ? metadata.webSearchQueries.map((q) => String(q).trim()).filter(Boolean)
    : [];
  return { sources, searchQueries };
}

async function discoverGenerateContentModels() {
  try {
    const url = `${GEMINI_API_BASE}?key=${encodeURIComponent(GEMINI_API_KEY)}`;
    const resp = await fetch(url);
    if (!resp.ok) return [];
    const data = await resp.json();
    return (data.models || [])
      .filter(
        (m) =>
          Array.isArray(m.supportedGenerationMethods) &&
          m.supportedGenerationMethods.includes('generateContent') &&
          /^models\/gemini-/i.test(m.name || '') &&
          !/(tts|image|audio|embedding|transcribe|robotics|computer-use)/i.test(m.name || '')
      )
      .map((m) => m.name.replace(/^models\//, ''));
  } catch {
    return [];
  }
}

async function requestModel(model, contents, options = {}) {
  const {
    expectJson = false,
    temperature = 0.5,
    thinkingLevel = 'low',
    useSearch = false,
    systemInstruction = RESEARCH_SYSTEM_INSTRUCTION
  } = options;

  const url = `${GEMINI_API_BASE}/${encodeURIComponent(
    model
  )}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

  const isGemini4 = /^gemini-4/i.test(model);
  const generationConfig = {};

  // Per Google's Gemini 4 migration guide, omit temperature on Gemini 4 models
  if (!isGemini4) {
    generationConfig.temperature = temperature;
  } else {
    generationConfig.thinkingConfig = { thinkingLevel };
  }

  // Avoid pairing responseMimeType=application/json with google_search tool
  if (expectJson && !useSearch) {
    generationConfig.responseMimeType = 'application/json';
  }

  const body = {
    systemInstruction: { parts: [{ text: systemInstruction }] },
    contents,
    generationConfig,
    ...(useSearch ? { tools: [{ google_search: {} }] } : {})
  };

  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  const rawText = await resp.text();
  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    throw new Error(`Unexpected response from Gemini (${resp.status})`);
  }

  if (!resp.ok) {
    const msg = data?.error?.message || `Gemini API HTTP ${resp.status}`;
    if (resp.status === 401 || resp.status === 403 || /api key/i.test(msg)) {
      throw new Error(`API Key Error: ${msg}`);
    }
    throw new Error(msg);
  }

  const candidate = data?.candidates?.[0] || {};
  const text = (candidate?.content?.parts || [])
    .filter((p) => !p.thought && typeof p.text === 'string')
    .map((p) => p.text)
    .join('\n')
    .trim();

  if (!text) {
    throw new Error('Empty response from Gemini API.');
  }

  const { sources, searchQueries } = extractGroundingSources(candidate);
  return {
    data: expectJson ? extractJson(text) : text,
    sources,
    searchQueries,
    modelUsed: model
  };
}

async function callGeminiFull(promptOrContents, options = {}) {
  const opts = typeof options === 'boolean' ? { expectJson: options } : options;
  if (!GEMINI_API_KEY) {
    throw new Error(
      'GEMINI_API_KEY is missing. Add it in Render -> Environment Variables and redeploy.'
    );
  }

  const contents = Array.isArray(promptOrContents)
    ? promptOrContents
    : [{ role: 'user', parts: [{ text: String(promptOrContents) }] }];

  const tried = new Set();
  const errors = [];

  const attemptModel = async (model) => {
    try {
      return await requestModel(model, contents, opts);
    } catch (err) {
      if (String(err.message || '').startsWith('API Key Error:')) throw err;
      // If Google Search grounding fails on this model, retry the SAME best model without search before falling back
      if (opts.useSearch) {
        try {
          return await requestModel(model, contents, { ...opts, useSearch: false });
        } catch (retryErr) {
          if (String(retryErr.message || '').startsWith('API Key Error:')) throw retryErr;
          throw retryErr;
        }
      }
      throw err;
    }
  };

  for (const model of MODEL_CANDIDATES) {
    tried.add(model);
    try {
      return await attemptModel(model);
    } catch (err) {
      if (String(err.message || '').startsWith('API Key Error:')) throw err;
      errors.push(`${model}: ${err.message}`);
    }
  }

  const discovered = (await discoverGenerateContentModels()).filter((m) => !tried.has(m));
  for (const model of discovered.slice(0, 3)) {
    try {
      return await attemptModel(model);
    } catch (err) {
      if (String(err.message || '').startsWith('API Key Error:')) throw err;
      errors.push(`${model}: ${err.message}`);
    }
  }

  throw new Error(errors[0] || 'Failed to generate content from Gemini API.');
}

async function callGemini(prompt, options = {}) {
  const res = await callGeminiFull(prompt, options);
  return res.data;
}

const SLOT_WORDS = {
  30: '65 to 75 words',
  45: '95 to 110 words',
  60: '130 to 145 words',
  90: '195 to 215 words',
  120: '260 to 285 words'
};

function sanitizeText(value, fallback, maxLen = 400) {
  const clean = String(value || '').trim().slice(0, maxLen);
  return clean || fallback;
}

function sanitizeDelegation(body = {}) {
  return {
    country: sanitizeText(body.country, 'Pakistan', 100),
    committee: sanitizeText(body.committee, 'United Nations Security Council (UNSC)', 160),
    agenda: sanitizeText(
      body.agenda,
      'Preventing military escalations and safeguarding international maritime security in the Persian Gulf',
      400
    )
  };
}

function normalizePhase(phase) {
  const p = String(phase || '').trim().toLowerCase();
  if (p.includes('cause')) return 'Causes';
  if (p.includes('problem')) return 'Problems';
  if (p.includes('effect')) return 'Effects';
  if (p.includes('past')) return 'Past Action';
  if (p.includes('solution')) return 'Solutions';
  return 'Solutions';
}

function formatModTopicsForSave(topics) {
  return topics
    .map(
      (t, i) =>
        `${String(i + 1).padStart(2, '0')}. [${t.phase || 'Topic'}] ${t.title || ''} (${t.timing || '10m / 60s'})\n${t.angle || ''}`
    )
    .join('\n\n');
}

function formatFrameworkForSave(fw) {
  const items = (fw.items || [])
    .map((it) => `${it.badge || '-'} — ${it.title || ''}: ${it.detail || ''}`)
    .join('\n');
  return [
    fw.tagline,
    fw.mandateCheck ? `Mandate Check: ${fw.mandateCheck}` : '',
    fw.redLineCheck ? `Red-Line Check: ${fw.redLineCheck}` : '',
    items
  ]
    .filter(Boolean)
    .join('\n\n');
}

function formatDossierForSave(d) {
  const pois = (d.pois || []).map((p, i) => `${i + 1}. ${p}`).join('\n');
  return [
    `Target: ${d.target} (${d.role})`,
    d.record ? `Record: ${d.record}` : '',
    pois ? `POIs:\n${pois}` : '',
    d.rightOfReply ? `Right of Reply:\n${d.rightOfReply}` : ''
  ]
    .filter(Boolean)
    .join('\n\n');
}

function formatPaperworkForSave(p) {
  const preamb = (p.preamb || []).map((c) => `${c.verb || ''} ${c.text || ''},`).join('\n');
  const operative = (p.operative || [])
    .map((c, i) => `${i + 1}. ${c.verb || ''} ${c.text || ''};`)
    .join('\n');
  return [
    `${p.docType} ${p.docNumber || '1.0'}`,
    `Sponsors: ${p.sponsors}`,
    p.signatories ? `Signatories: ${p.signatories}` : '',
    preamb ? `Preambulatory Clauses:\n${preamb}` : '',
    operative ? `Operative Clauses:\n${operative}` : ''
  ]
    .filter(Boolean)
    .join('\n\n');
}

function formatResearchForSave(r) {
  const history = (r.historicalBackground || [])
    .map((h) => `- ${h.period}: ${h.event} (${h.whyItMatters})`)
    .join('\n');
  const facts = (r.keyFactsAndStats || [])
    .map((f) => `- ${f.fact}: ${f.context}`)
    .join('\n');
  const laws = (r.legalFrameworks || [])
    .map((l) => `- ${l.name}: ${l.whatItDoes} | Gap: ${l.gapOrLimit}`)
    .join('\n');
  const srcs = (r.sources || []).map((s) => `- ${s.title}: ${s.url}`).join('\n');
  return [
    `Overview:\n${r.overview || ''}`,
    history ? `Historical Background:\n${history}` : '',
    r.ourCountryProfile?.stance ? `Our Country Stance:\n${r.ourCountryProfile.stance}` : '',
    laws ? `Treaties & Legal Frameworks:\n${laws}` : '',
    facts ? `Key Facts & Numbers:\n${facts}` : '',
    srcs ? `Sources:\n${srcs}` : ''
  ]
    .filter(Boolean)
    .join('\n\n');
}

function formatCasePrepForSave(cp) {
  const parts = [`Countries: ${cp.countries}`, cp.summary || ''];
  if (cp.caseAgainst?.coreArgument) {
    parts.push(`CASE AGAINST:\n${cp.caseAgainst.coreArgument}`);
    const pois = (cp.caseAgainst.hardQuestions || []).map((q, i) => `${i + 1}. ${q}`).join('\n');
    if (pois) parts.push(`Hard POIs:\n${pois}`);
  }
  if (cp.caseInFavor?.coreArgument) {
    parts.push(`CASE IN FAVOR:\n${cp.caseInFavor.coreArgument}`);
    const defs = (cp.caseInFavor.defensePoints || []).map((d, i) => `${i + 1}. ${d}`).join('\n');
    if (defs) parts.push(`Defense Points:\n${defs}`);
  }
  const srcs = (cp.sources || []).map((s) => `- ${s.title}: ${s.url}`).join('\n');
  if (srcs) parts.push(`Sources:\n${srcs}`);
  return parts.filter(Boolean).join('\n\n');
}

const GENERATORS = {
  'mod-topics': async (body) => {
    const { country, committee, agenda } = sanitizeDelegation(body);
    const prompt = `Build an 18-topic Moderated Caucus roadmap for:
- Delegation: ${country}
- Committee: ${committee}
- Agenda: ${agenda}

Write every title and angle in clear, plain, sharp English—no stiff academic jargon or generic AI phrasing.

Order the 18 topics strictly across 5 phases with zero overlap:
- 4 with phase "Causes" (root disputes, legal gray areas, historical triggers)
- 3 with phase "Problems" (active dangers, miscalculation risks, missing rules)
- 3 with phase "Effects" (real economic, energy, trade, or human costs—especially for ${country} and developing nations)
- 3 with phase "Past Action" (real treaties, UN actions, or regional deals and why they failed to stop the issue)
- 5 with phase "Solutions" (practical, concrete fixes strictly inside ${committee}'s real powers)

Return ONLY a JSON array of 18 objects with keys:
- "phase": "Causes" | "Problems" | "Effects" | "Past Action" | "Solutions"
- "title": direct, easy-to-understand motion title (8–15 words)
- "timing": e.g. "10m / 60s" or "9m / 45s"
- "angle": 2 plain-English sentences naming the real fact or treaty to focus on and how ${country} should angle it.`;

    const res = await callGeminiFull(prompt, {
      expectJson: true,
      temperature: 0.45,
      thinkingLevel: 'low'
    });
    const topics = (Array.isArray(res.data) ? res.data : []).map((t) => ({
      phase: normalizePhase(t?.phase),
      title: String(t?.title || 'Untitled Topic').trim(),
      timing: String(t?.timing || '10m / 60s').trim(),
      angle: String(t?.angle || '').trim()
    }));
    return {
      payload: { topics, modelUsed: res.modelUsed },
      saved: {
        type: 'Mod Topics',
        title: `18 Mod Topics — ${country}`,
        meta: `${committee} • ${agenda}`,
        content: formatModTopicsForSave(topics)
      }
    };
  },

  speech: async (body) => {
    const { country, committee, agenda } = sanitizeDelegation(body);
    const speechType = sanitizeText(body?.speechType, 'Mod', 40);
    const topic = sanitizeText(body?.topic, '', 250);
    const rawSeconds = Number(body?.seconds);
    const seconds = SLOT_WORDS[rawSeconds] ? rawSeconds : 60;
    const tone = sanitizeText(body?.tone, 'Diplomatic', 40);
    const wordTarget = SLOT_WORDS[seconds];
    const isGsl = speechType.toUpperCase() === 'GSL';

    const prompt = `Write a natural, human-sounding MUN speech for ${country} in ${committee}.
Agenda: ${agenda}
Speech Type: ${isGsl ? "General Speakers' List (GSL) Opening Statement" : 'Moderated Caucus Speech'}${
      topic ? `\nSpecific Caucus Topic: ${topic}` : ''
    }
Target Speaking Time: ${seconds} seconds (MUST be strictly ${wordTarget})
Tone: ${tone} (Diplomatic = calm, respectful, bridge-building; Assertive = firm, blunt, red-line driven; Persuasive = vivid real-life hook, rallying allies)

CRITICAL VOICE RULES:
- Make it sound like a sharp real person speaking at a podium—NOT a generic AI speech.
- Use clear, plain English words everyone in the room gets instantly. Cut fancy words ("delve", "paramount", "imperative", "multifaceted", "testament", "ramifications", "utilize", "foster", "mitigate").
- Keep sentences short and rhythmic so the delegate can speak them cleanly out loud.

STRUCTURE (4–5 short paragraphs separated by blank lines):
1. Start with: "Honourable Chair, distinguished delegates."
2. Real Hook: One real fact, number, or treaty article with its real source (e.g., UNCLOS Article 38, EIA, UNCTAD, IMO). Never invent fake numbers or resolutions.
3. Why it hits home: Connect the problem directly to ${country}'s real national stake (economy, energy, security, or people).
4. Clear Stance & Proposal: State ${country}'s real red line and one practical step ${committee} can legally take.
5. ${isGsl ? 'End by formally yielding remaining time to the Chair.' : 'End with one strong, memorable closing line.'}

Output ONLY the speech text (no headers, no notes, no markdown).`;

    const res = await callGeminiFull(prompt, {
      expectJson: false,
      temperature: 0.6,
      thinkingLevel: 'low'
    });
    return {
      payload: {
        speech: res.data,
        speechType,
        topic,
        seconds,
        tone,
        modelUsed: res.modelUsed,
        topicIndex: typeof body?.topicIndex === 'number' ? body.topicIndex : null
      },
      saved: {
        type: isGsl ? 'GSL' : 'Speech',
        title: topic ? topic : `${isGsl ? 'GSL Opening' : 'Mod Speech'} (${seconds}s, ${tone})`,
        meta: `${seconds}s • ${tone} • ${country} • ${committee}`,
        content: res.data
      }
    };
  },

  research: async (body) => {
    const { country, committee, agenda } = sanitizeDelegation(body);
    const focusNote = sanitizeText(body?.focus, '', 300);

    const prompt = `Use Google Search to gather comprehensive, up-to-date, verified internet research for an MUN delegate preparing for:
- Our Country: ${country}
- Committee: ${committee}
- Agenda: ${agenda}${focusNote ? `\n- Extra focus requested: ${focusNote}` : ''}

Write everything in clear, plain, easy-to-understand English—no inflated jargon. Give the delegate EVERY essential piece of information they need to dominate committee.

Return ONLY valid JSON (no markdown fences) with these exact keys:
- "overview": 2–3 clear paragraphs explaining the agenda, why it is urgent today, and the main divide in the international community.
- "historicalBackground": array of 6–8 chronological objects { "period": "Year or Era", "event": "What happened", "whyItMatters": "1–2 plain sentences on why this still shapes today's debate" }
- "ourCountryProfile": object with keys:
  - "stance": 2–3 clear sentences on ${country}'s official position on this agenda
  - "keyInterests": array of 4 concrete economic, security, or diplomatic interests of ${country}
  - "pastActions": array of 4 real past actions, statements, votes, or treaties involving ${country}
  - "alliesAndRivals": 2–3 sentences mapping who ${country} can work with and who pushes against it
  - "redLines": array of 3 things ${country} will NEVER accept in a resolution
  - "vulnerabilities": array of 3 criticisms other countries might throw at ${country} (and how to handle them)
- "legalFrameworks": array of 5 real treaties, UN Charter articles, UN resolutions, or international bodies relevant to the topic: { "name": "Name", "whatItDoes": "Plain-English explanation", "gapOrLimit": "Why it hasn't fully solved the issue" }
- "keyFactsAndStats": array of 6 verified facts or statistics from real sources: { "fact": "Short headline number or fact", "context": "1–2 sentences naming the source/organization and why it matters in debate" }`;

    const res = await callGeminiFull(prompt, {
      expectJson: true,
      temperature: 0.35,
      thinkingLevel: 'medium',
      useSearch: true
    });

    const raw = res.data || {};
    const research = {
      overview: String(raw.overview || ''),
      historicalBackground: Array.isArray(raw.historicalBackground) ? raw.historicalBackground : [],
      ourCountryProfile: {
        stance: String(raw.ourCountryProfile?.stance || ''),
        keyInterests: Array.isArray(raw.ourCountryProfile?.keyInterests) ? raw.ourCountryProfile.keyInterests : [],
        pastActions: Array.isArray(raw.ourCountryProfile?.pastActions) ? raw.ourCountryProfile.pastActions : [],
        alliesAndRivals: String(raw.ourCountryProfile?.alliesAndRivals || ''),
        redLines: Array.isArray(raw.ourCountryProfile?.redLines) ? raw.ourCountryProfile.redLines : [],
        vulnerabilities: Array.isArray(raw.ourCountryProfile?.vulnerabilities) ? raw.ourCountryProfile.vulnerabilities : []
      },
      legalFrameworks: Array.isArray(raw.legalFrameworks) ? raw.legalFrameworks : [],
      keyFactsAndStats: Array.isArray(raw.keyFactsAndStats) ? raw.keyFactsAndStats : [],
      sources: res.sources || [],
      searchQueries: res.searchQueries || [],
      modelUsed: res.modelUsed
    };

    return {
      payload: { research },
      saved: {
        type: 'Research Vault',
        title: `Full Research — ${country} on ${agenda.slice(0, 65)}`,
        meta: `${committee} • ${research.sources.length} live sources`,
        content: formatResearchForSave(research)
      }
    };
  },

  'case-prep': async (body) => {
    const { country, committee, agenda } = sanitizeDelegation(body);
    const targetCountries = sanitizeText(body?.targetCountries, 'United States', 200);
    const rawMode = String(body?.stanceMode || 'both').toLowerCase();
    const stanceMode = ['against', 'favor', 'both'].includes(rawMode) ? rawMode : 'both';
    const focus = sanitizeText(body?.focus, '', 300);

    const prompt = `Use Google Search to build a deep, plain-English MUN Case Prep file for our delegation (${country}) in ${committee} on "${agenda}".
Selected Country/Countries: ${targetCountries}
Case Mode: ${
      stanceMode === 'against'
        ? 'CASE AGAINST ONLY (expose contradictions, weak spots, and attack points)'
        : stanceMode === 'favor'
          ? 'CASE IN FAVOR ONLY (defend them, highlight shared goals, and build a coalition)'
          : 'BOTH — build a full Case Against AND a full Case In Favor so we can either challenge or ally with them'
    }${focus ? `\nSpecific Angle / Focus: ${focus}` : ''}

Use plain, direct, sharp English—no overly fancy words or generic AI fluff. Ground every point in real treaties, real votes, and documented facts.

Return ONLY valid JSON (no markdown fences) with keys:
- "countries": "${targetCountries}"
- "stanceMode": "${stanceMode}"
- "summary": 2–3 clear sentences explaining ${targetCountries}'s real role on this agenda and how they affect ${country}
- "caseAgainst": ${
      stanceMode === 'favor'
        ? 'null'
        : `{
    "coreArgument": "2–3 direct sentences summarizing the strongest case against ${targetCountries}",
    "contradictions": [ 4 objects { "point": "Short bold claim", "proof": "2 plain sentences with real historical/treaty/voting proof" } ],
    "hardQuestions": [ 4 short, sharp Points of Information (each under 18 words, plain English) ],
    "counterTheirDefense": [ 3 objects { "theirExcuse": "What ${targetCountries} will likely say to defend itself", "yourReply": "Your 1–2 sentence plain-English counterpunch" } ]
  }`
    }
- "caseInFavor": ${
      stanceMode === 'against'
        ? 'null'
        : `{
    "coreArgument": "2–3 direct sentences summarizing the strongest case in favor of working with or defending ${targetCountries}",
    "sharedInterests": [ 3 objects { "point": "Shared goal or strength", "proof": "2 plain sentences with real diplomatic/economic proof" } ],
    "defensePoints": [ 3 clear ways to defend ${targetCountries} if another bloc attacks them on the floor ],
    "jointProposals": [ 3 concrete clauses or ideas ${country} and ${targetCountries} could co-sponsor together ]
  }`
    }`;

    const res = await callGeminiFull(prompt, {
      expectJson: true,
      temperature: 0.35,
      thinkingLevel: 'medium',
      useSearch: true
    });

    const raw = res.data || {};
    const casePrep = {
      countries: raw.countries || targetCountries,
      stanceMode,
      summary: String(raw.summary || ''),
      caseAgainst: raw.caseAgainst || null,
      caseInFavor: raw.caseInFavor || null,
      sources: res.sources || [],
      modelUsed: res.modelUsed
    };

    return {
      payload: { casePrep },
      saved: {
        type: 'Case Prep',
        title: `Case Prep (${stanceMode}) — ${casePrep.countries}`,
        meta: `${country} • ${committee} • ${casePrep.sources.length} sources`,
        content: formatCasePrepForSave(casePrep)
      }
    };
  },

  solutions: async (body) => {
    const { country, committee, agenda } = sanitizeDelegation(body);
    const mode = body?.mode === 'comprehensive' ? 'comprehensive' : 'acronym';
    const rawPillars = Number(body?.pillars);
    const pillars = [3, 4, 5, 6].includes(rawPillars) ? rawPillars : 5;
    const focus = sanitizeText(body?.focus, 'Whole agenda', 250);

    const prompt = `Design a practical, committee-defensible MUN solution framework for ${country} in ${committee} on "${agenda}".
Mode: ${
      mode === 'acronym'
        ? `Memorable ${pillars}-letter Acronym Framework (exactly ${pillars} pillars whose first letters spell a clean, easy-to-remember word)`
        : `Comprehensive ${pillars}-Pillar Non-Acronym Policy Framework (exactly ${pillars} pillars numbered 01 to 0${pillars})`
    }
Focus area: ${focus}

Write in clear, direct, plain English—no inflated corporate or AI jargon. Each pillar must name a real mechanism, a real implementing UN/regional body, and how it works without breaking sovereignty.

Return ONLY valid JSON with keys:
- "name": framework title
- "tagline": 1 plain sentence explaining the big idea
- "mandateCheck": 2 clear sentences verifying every pillar fits ${committee}'s real legal authority
- "redLineCheck": 2 clear sentences verifying it protects ${country}'s real foreign-policy red lines
- "items": array of exactly ${pillars} objects with keys "badge" (single uppercase letter or "01".."0${pillars}"), "title", "detail" (2–3 concrete, plain-English sentences).`;

    const res = await callGeminiFull(prompt, {
      expectJson: true,
      temperature: 0.45,
      thinkingLevel: 'medium'
    });
    const raw = res.data || {};
    const framework = {
      name: raw?.name || 'Solution Framework',
      tagline: raw?.tagline || '',
      mandateCheck: raw?.mandateCheck || '',
      redLineCheck: raw?.redLineCheck || '',
      items: Array.isArray(raw?.items) ? raw.items : [],
      modelUsed: res.modelUsed
    };
    return {
      payload: { framework },
      saved: {
        type: 'Framework',
        title: framework.name,
        meta: `${country} • ${committee} • ${pillars} pillars`,
        content: formatFrameworkForSave(framework)
      }
    };
  },

  rebuttal: async (body) => {
    const { country, committee, agenda } = sanitizeDelegation(body);
    const targetCountry = sanitizeText(body?.targetCountry, 'United States', 100);

    const prompt = `Prepare a sharp, plain-English MUN rebuttal dossier for ${country} in ${committee} on "${agenda}", targeting ${targetCountry}.
Use clear, spoken English—no overly fancy words. Ground every point in ${targetCountry}'s real record, treaties, and contradictions.

Return ONLY valid JSON with keys:
- "target": "${targetCountry}"
- "role": short label of ${targetCountry}'s committee role
- "record": 3 clear sentences summarizing ${targetCountry}'s real stance, voting/treaty record, and top 2 weak spots
- "pois": array of 4 sharp, plain-English single-sentence Points of Information (each under 18 words)
- "rightOfReply": a 35-second (70–85 word) calm, direct diplomatic Right-of-Reply draft from ${country}.`;

    const res = await callGeminiFull(prompt, {
      expectJson: true,
      temperature: 0.4,
      thinkingLevel: 'medium'
    });
    const raw = res.data || {};
    const dossier = {
      target: raw?.target || targetCountry,
      role: raw?.role || 'Committee Delegation',
      record: raw?.record || '',
      pois: Array.isArray(raw?.pois) ? raw.pois : [],
      rightOfReply: raw?.rightOfReply || '',
      modelUsed: res.modelUsed
    };
    return {
      payload: { dossier },
      saved: {
        type: 'Rebuttal',
        title: `Rebuttal vs ${dossier.target}`,
        meta: `${country} • ${committee}`,
        content: formatDossierForSave(dossier)
      }
    };
  },

  paperwork: async (body) => {
    const { country, committee, agenda } = sanitizeDelegation(body);
    const docType = body?.docType === 'Working Paper' ? 'Working Paper' : 'Draft Resolution';
    const docNumber = sanitizeText(body?.docNumber, '1.0', 20);
    const mainSubmitters = sanitizeText(body?.mainSubmitters, country, 250);
    const otherSignatories = sanitizeText(body?.otherSignatories, '', 400);
    const notes = sanitizeText(body?.notes, '', 4500);

    const prompt = `Draft a formal Harvard MUN ${docType} (Number ${docNumber}) led by ${mainSubmitters} in ${committee} on "${agenda}".
${otherSignatories ? `Preferred signatories: ${otherSignatories}\n` : ''}${
      notes ? `Incorporate these saved speeches/frameworks:\n${notes}\n` : ''
    }
Keep clauses legally accurate, concrete, and readable—only UNSC may use binding Chapter VII verbs like "Decides"; other committees must use "Calls upon", "Urges", "Recommends", "Requests". Never invent fake resolution numbers.

Return ONLY valid JSON with keys:
- "docType": "${docType}"
- "docNumber": "${docNumber}"
- "sponsors": comma-separated sponsors starting with ${mainSubmitters}
- "signatories": comma-separated signatories${otherSignatories ? ` including ${otherSignatories}` : ''}
- "preamb": array of 5 objects { "verb": "Preambulatory phrase", "text": "clause text without trailing comma" }
- "operative": array of 6 objects { "verb": "Operative action verb", "text": "concrete clause text without trailing semicolon or period" }`;

    const res = await callGeminiFull(prompt, {
      expectJson: true,
      temperature: 0.4,
      thinkingLevel: 'medium'
    });
    const raw = res.data || {};
    const paperwork = {
      docType: raw?.docType || docType,
      docNumber: raw?.docNumber || docNumber,
      sponsors: raw?.sponsors || mainSubmitters,
      signatories: raw?.signatories || otherSignatories,
      preamb: Array.isArray(raw?.preamb) ? raw.preamb : [],
      operative: Array.isArray(raw?.operative) ? raw.operative : [],
      modelUsed: res.modelUsed
    };
    return {
      payload: { paperwork },
      saved: {
        type: paperwork.docType,
        title: `${paperwork.docType} ${paperwork.docNumber} — ${country}`,
        meta: `${committee} • Sponsors: ${paperwork.sponsors}`,
        content: formatPaperworkForSave(paperwork)
      }
    };
  }
};

function startBackgroundJob(type, body) {
  const generator = GENERATORS[type];
  if (!generator) {
    throw new Error(`Unsupported generation type: ${type}`);
  }

  const jobMeta = {
    speechType: body?.speechType || null,
    topicIndex: typeof body?.topicIndex === 'number' ? body.topicIndex : null,
    topic: body?.topic ? String(body.topic).slice(0, 120) : null,
    targetCountry: body?.targetCountry ? String(body.targetCountry).slice(0, 80) : null,
    targetCountries: body?.targetCountries ? String(body.targetCountries).slice(0, 120) : null
  };

  const job = upsertJob({
    id: `job-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    type,
    status: 'running',
    meta: jobMeta,
    createdAt: new Date().toISOString(),
    completedAt: null,
    savedId: null,
    result: null,
    error: null
  });

  const promise = (async () => {
    try {
      const { payload, saved } = await generator(body);
      const { item } = appendSavedItem(saved);
      upsertJob({
        ...job,
        status: 'completed',
        completedAt: new Date().toISOString(),
        savedId: item.id,
        result: payload,
        error: null
      });
      return { payload, savedId: item.id };
    } catch (err) {
      upsertJob({
        ...job,
        status: 'failed',
        completedAt: new Date().toISOString(),
        error: err.message || 'Generation failed.'
      });
      throw err;
    }
  })();

  promise.catch(() => {});
  return { job, promise };
}

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    hasApiKey: Boolean(GEMINI_API_KEY),
    primaryModel: MODEL_CANDIDATES[0],
    models: MODEL_CANDIDATES
  });
});

app.post('/api/chat', async (req, res) => {
  try {
    const rawMessages = Array.isArray(req.body?.messages) ? req.body.messages : [];
    const { country, committee, agenda } = sanitizeDelegation(req.body?.delegation || req.body);
    const useWebSearch = req.body?.useWebSearch !== false;

    const contents = rawMessages
      .slice(-16)
      .map((m) => ({
        role: m?.role === 'model' ? 'model' : 'user',
        parts: [{ text: String(m?.text || '').trim().slice(0, 4000) }]
      }))
      .filter((m) => m.parts[0].text.length > 0);

    if (!contents.length) {
      return res.status(400).json({ error: 'Please type a message first.' });
    }

    const chatSystemInstruction = `${RESEARCH_SYSTEM_INSTRUCTION}

ACTIVE DELEGATION CONTEXT:
- Country: ${country}
- Committee: ${committee}
- Agenda: ${agenda}

CHAT BEHAVIOR:
- Answer any question the delegate asks—fact checks, quick POIs, speech rewrites, mod ideas, country research, or MUN rules.
- Keep answers direct, clear, and easy to read. Use plain English without fancy words.
- When using Google Search, stick to real verified facts.`;

    const result = await callGeminiFull(contents, {
      expectJson: false,
      temperature: 0.55,
      thinkingLevel: 'low',
      useSearch: useWebSearch,
      systemInstruction: chatSystemInstruction
    });

    res.json({
      reply: result.data,
      modelUsed: result.modelUsed,
      sources: result.sources || []
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/jobs', (_req, res) => {
  const jobs = readJobs().map(({ result, ...summary }) => summary);
  res.json({ jobs });
});

app.get('/api/jobs/:id', (req, res) => {
  const job = readJobs().find((j) => j.id === req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found.' });
  res.json({ job });
});

app.post('/api/jobs/:type', (req, res) => {
  if (!GENERATORS[req.params.type]) {
    return res.status(400).json({ error: 'Invalid generation type.' });
  }
  const { job } = startBackgroundJob(req.params.type, req.body || {});
  res.status(202).json({ jobId: job.id, status: job.status, type: job.type, meta: job.meta });
});

for (const type of Object.keys(GENERATORS)) {
  app.post(`/api/generate/${type}`, async (req, res) => {
    const { job, promise } = startBackgroundJob(type, req.body || {});
    try {
      const { payload, savedId } = await promise;
      if (!res.headersSent && !res.writableEnded) {
        res.json({ ...payload, jobId: job.id, savedId });
      }
    } catch (err) {
      if (!res.headersSent && !res.writableEnded) {
        res.status(500).json({ error: err.message, jobId: job.id });
      }
    }
  });
}

app.get('/api/saved', (_req, res) => {
  res.json({ items: readSaved() });
});

app.post('/api/saved', (req, res) => {
  const { item, items } = appendSavedItem({
    type: req.body?.type,
    title: req.body?.title,
    meta: req.body?.meta,
    content: req.body?.content
  });
  res.json({ item, items });
});

app.delete('/api/saved/:id', (req, res) => {
  const items = readSaved().filter((x) => x.id !== req.params.id);
  writeSaved(items);
  res.json({ items });
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Placard Studio server running on port ${PORT}`);
  });
}

module.exports = { app, startBackgroundJob, extractJson, sanitizeDelegation, extractGroundingSources };
