'use strict';

require('dotenv').config();
const express = require('express');
const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------------------
// Configuration & Supported Gemini Model Catalog (Google AI Pro + AI Studio)
// ---------------------------------------------------------------------------

function envInt(name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const n = Number.parseInt(process.env[name], 10);
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
}

const PORT = envInt('PORT', 3000, { min: 1, max: 65535 });
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const GEMINI_TIMEOUT_MS = envInt('GEMINI_TIMEOUT_MS', 120_000, { min: 10_000 });
const GEMINI_MAX_RETRIES = envInt('GEMINI_MAX_RETRIES', 1, { max: 5 });
const GEMINI_ALLOW_FALLBACK = process.env.GEMINI_ALLOW_FALLBACK !== 'false';
const RESEARCH_TWO_STAGE = process.env.RESEARCH_TWO_STAGE !== 'false';
const RATE_LIMIT_WINDOW_MS = envInt('RATE_LIMIT_WINDOW_MS', 10 * 60_000, { min: 1_000 });
const RATE_LIMIT_MAX = envInt('RATE_LIMIT_MAX', 40, { min: 1 });
const MAX_CONCURRENT_JOBS = envInt('MAX_CONCURRENT_JOBS', 8, { min: 1 });

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const SAVED_FILE = path.join(DATA_DIR, 'saved.json');
const JOBS_FILE = path.join(DATA_DIR, 'jobs.json');
const MAX_SAVED = 200;
const MAX_JOBS = 60;
const MAX_SAVED_CONTENT = 250_000;
const MAX_SOURCES = 25;

// All current, non-deprecated Gemini text & research models accessible with a
// Google AI Pro subscription (via claimed monthly AI Studio API credits) + Free tier.
const MODEL_CATALOG = {
  'gemini-4-neon': {
    id: 'gemini-4-neon',
    label: 'Gemini 4 Neon',
    tier: 'pro',
    role: 'Frontier intelligence with fast end-to-end research & synthesis',
    thinkingLevels: ['low', 'medium', 'high', 'xhigh'],
    defaultThinking: 'high',
    supportsSearch: true,
    supportsUrlContext: true
  },
  'gemini-4-carbon': {
    id: 'gemini-4-carbon',
    label: 'Gemini 4 Carbon',
    tier: 'pro-credits',
    role: 'Strongest frontier reasoning for deep legal & strategic analysis',
    thinkingLevels: ['low', 'medium', 'high'],
    defaultThinking: 'medium',
    supportsSearch: true,
    supportsUrlContext: true
  },
  'gemini-4-hydrogen': {
    id: 'gemini-4-hydrogen',
    label: 'Gemini 4 Hydrogen',
    tier: 'all',
    role: 'Fast, balanced Gemini 4 default for web research, speeches & chat',
    thinkingLevels: ['low', 'medium', 'high', 'xhigh'],
    defaultThinking: 'high',
    supportsSearch: true,
    supportsUrlContext: true
  },
  'gemini-3.8-flash': {
    id: 'gemini-3.8-flash',
    label: 'Gemini 3.8 Flash',
    tier: 'all',
    role: 'Strong Gemini 3 workhorse with high reasoning accuracy',
    thinkingLevels: ['low', 'medium', 'high'],
    defaultThinking: 'medium',
    supportsSearch: true,
    supportsUrlContext: true
  },
  'gemini-3.1-pro-preview': {
    id: 'gemini-3.1-pro-preview',
    label: 'Gemini 3.1 Pro (Preview)',
    tier: 'pro-credits',
    role: 'Gemini 3 Pro reasoning preview model',
    thinkingLevels: ['low', 'medium', 'high'],
    defaultThinking: 'high',
    supportsSearch: true,
    supportsUrlContext: true
  },
  'gemini-3.6-flash': {
    id: 'gemini-3.6-flash',
    label: 'Gemini 3.6 Flash',
    tier: 'all',
    role: 'Efficient multi-step Flash model',
    thinkingLevels: ['minimal', 'low', 'medium', 'high'],
    defaultThinking: 'medium',
    supportsSearch: true,
    supportsUrlContext: true
  },
  'gemini-3.5-flash-lite': {
    id: 'gemini-3.5-flash-lite',
    label: 'Gemini 3.5 Flash-Lite',
    tier: 'all',
    role: 'Fastest low-cost Gemini 3.5 fallback model',
    thinkingLevels: ['minimal', 'low', 'medium', 'high'],
    defaultThinking: 'minimal',
    supportsSearch: true,
    supportsUrlContext: true
  },
  'gemini-3.1-flash-lite': {
    id: 'gemini-3.1-flash-lite',
    label: 'Gemini 3.1 Flash-Lite',
    tier: 'all',
    role: 'Ultra-low-cost high-throughput fallback model',
    thinkingLevels: ['minimal', 'low', 'medium', 'high'],
    defaultThinking: 'minimal',
    supportsSearch: true,
    supportsUrlContext: true
  },
  'gemini-3-flash-preview': {
    id: 'gemini-3-flash-preview',
    label: 'Gemini 3 Flash (Preview)',
    tier: 'all',
    role: 'Gemini 3 Flash preview model',
    thinkingLevels: ['minimal', 'low', 'medium', 'high'],
    defaultThinking: 'high',
    supportsSearch: true,
    supportsUrlContext: true
  }
};

// Transparently upgrade retired/deprecated model strings instead of failing.
const DEPRECATED_MODEL_ALIASES = {
  'gemini-4-argon': 'gemini-4-carbon',
  'gemini-2.5-pro': 'gemini-3.8-flash',
  'gemini-2.5-flash': 'gemini-3.5-flash-lite',
  'gemini-2.5-flash-lite': 'gemini-3.5-flash-lite',
  'gemini-2.0-flash': 'gemini-4-hydrogen',
  'gemini-2.0-flash-lite': 'gemini-3.5-flash-lite',
  'gemini-1.5-pro': 'gemini-4-neon',
  'gemini-1.5-flash': 'gemini-4-hydrogen'
};

function normalizeModelId(raw) {
  const clean = String(raw || '').trim().toLowerCase().replace(/^models\//, '');
  if (!clean || clean === 'auto') return 'auto';
  if (DEPRECATED_MODEL_ALIASES[clean]) return DEPRECATED_MODEL_ALIASES[clean];
  if (MODEL_CATALOG[clean]) return clean;
  if (/^gemini-(1\.5|2\.0|2\.5)-/.test(clean)) return 'gemini-4-hydrogen';
  return null;
}

const DEFAULT_DEEP_ORDER = [
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.1-pro-preview',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3-flash-preview'
];

const DEFAULT_FAST_ORDER = [
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3-flash-preview',
  'gemini-4-carbon',
  'gemini-3.1-pro-preview'
];

const ENV_PINNED_MODEL = normalizeModelId(process.env.GEMINI_MODEL || 'auto') || 'auto';
const GEMINI_RESEARCH_MODEL =
  normalizeModelId(process.env.GEMINI_RESEARCH_MODEL) === 'auto' || !normalizeModelId(process.env.GEMINI_RESEARCH_MODEL)
    ? 'gemini-4-neon'
    : normalizeModelId(process.env.GEMINI_RESEARCH_MODEL);
const GEMINI_FAST_MODEL =
  normalizeModelId(process.env.GEMINI_FAST_MODEL) === 'auto' || !normalizeModelId(process.env.GEMINI_FAST_MODEL)
    ? 'gemini-4-hydrogen'
    : normalizeModelId(process.env.GEMINI_FAST_MODEL);
const GEMINI_MODEL = ENV_PINNED_MODEL === 'auto' ? GEMINI_RESEARCH_MODEL : ENV_PINNED_MODEL;

const ENV_FALLBACK_LIST = String(process.env.GEMINI_FALLBACK_MODELS || '')
  .split(',')
  .map((m) => normalizeModelId(m))
  .filter((m) => m && m !== 'auto');

function resolveModelChain({ requestedModel = null, taskTier = 'fast' } = {}) {
  const reqNorm = requestedModel ? normalizeModelId(requestedModel) : null;
  if (requestedModel && !reqNorm) {
    throw new HttpError(
      400,
      `Unsupported model "${requestedModel}". Choose "auto" or one of: ${Object.keys(MODEL_CATALOG).join(', ')}.`
    );
  }

  const baseOrder =
    ENV_FALLBACK_LIST.length
      ? ENV_FALLBACK_LIST
      : taskTier === 'deep'
        ? [GEMINI_RESEARCH_MODEL, ...DEFAULT_DEEP_ORDER]
        : [GEMINI_FAST_MODEL, ...DEFAULT_FAST_ORDER];

  const primary =
    reqNorm && reqNorm !== 'auto'
      ? reqNorm
      : ENV_PINNED_MODEL !== 'auto'
        ? ENV_PINNED_MODEL
        : baseOrder[0];

  const unique = [];
  const add = (id) => {
    if (id && MODEL_CATALOG[id] && !unique.includes(id)) unique.push(id);
  };
  add(primary);
  if (GEMINI_ALLOW_FALLBACK) {
    for (const id of baseOrder) add(id);
  }
  return unique;
}

const THINKING_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh'];

function clampThinkingLevel(modelId, requested = 'medium') {
  const spec = MODEL_CATALOG[modelId] || MODEL_CATALOG['gemini-4-hydrogen'];
  const allowed = spec.thinkingLevels;
  const req = String(requested || spec.defaultThinking).toLowerCase();
  if (allowed.includes(req)) return req;
  const idx = THINKING_ORDER.indexOf(req);
  if (idx === -1) return spec.defaultThinking;
  // Walk down first for unsupported upper levels (e.g. xhigh -> high on Carbon/3.x),
  // otherwise walk up (e.g. minimal -> low on Gemini 4 / 3.8 Flash).
  for (let i = idx - 1; i >= 0; i -= 1) if (allowed.includes(THINKING_ORDER[i])) return THINKING_ORDER[i];
  for (let i = idx + 1; i < THINKING_ORDER.length; i += 1) if (allowed.includes(THINKING_ORDER[i])) return THINKING_ORDER[i];
  return spec.defaultThinking;
}

const todayIso = () => new Date().toISOString().slice(0, 10);

function buildResearchSystemInstruction() {
  return `You are a sharp, experienced Model United Nations (MUN) strategist, diplomat, and United Nations legal researcher.
Current date: ${todayIso()}. Treat events up to this date as current reality when searching and citing facts.

NON-NEGOTIABLE RULES:
1. Plain, human, non-generic English:
   - Write like a smart, confident human delegate speaking to a real room—NOT like a generic AI essay.
   - Use simple, direct, clear words that every delegate in the room immediately understands.
   - NEVER use overused AI words or pretentious vocabulary: avoid "delve", "underscore", "testament", "tapestry", "multifaceted", "paramount", "imperative", "beacon", "galvanize", "unwavering", "holistic", "foster", "myriad", "catalyze", "utilize", "ramifications", "mitigate", "curtail", "equitable", "intricate", "pivotal", "nuanced", "robust", "landscape", "stands at a crossroads", or "in today's interconnected world".
   - Prefer short, punchy sentences and concrete everyday words ("use" not "utilize", "fair" not "equitable", "stop" not "curtail", "effect" not "ramification", "important" not "paramount").
2. Strict factual accuracy & zero fabrication:
   - Cite ONLY real, verifiable treaties, specific treaty articles, UN Charter chapters, real UN bodies (UNCLOS, IMO, IAEA, UNCTAD, UNODC, ICJ, ITLOS, WTO, OCHA, UNHCR, SIPRI, IMF, World Bank, EIA), real historical dates, real UN voting records, and documented events.
   - NEVER invent fake UN resolution numbers, fake treaty articles, fake quotes, or fake statistics. If you cannot verify an exact number, state the verified legal rule or plain documented fact instead.
   - Always include the year and institution/source when citing a statistic, resolution, or vote.
3. Committee mandate accuracy:
   - Respect what the committee can legally do. Only UNSC can pass binding Chapter VII measures, sanctions, or peacekeeping mandates. UNGA committees (DISEC, ECOFIN, SOCHUM, SPECPOL, Legal), ECOSOC, and UNHRC can only recommend, urge, call upon, create working groups, or request reports.
4. Real foreign policy—never textbook platitudes:
   - Reflect the assigned country's real national interests, treaty ratification status (signed, ratified, reservations, or non-party), alliances, trade/energy/security dependencies, domestic constraints, and hard red lines.
   - Give concrete, committee-usable ammunition: specific dates, specific articles, specific voting hypocrisy, and specific arguments that actually win rooms.`;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

class HttpError extends Error {
  constructor(
    status,
    message,
    { retryable = false, upstreamStatus = null, isApiKeyError = false, modelUnavailable = false } = {}
  ) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.retryable = retryable;
    this.upstreamStatus = upstreamStatus;
    this.isApiKeyError = isApiKeyError;
    this.modelUnavailable = modelUnavailable;
  }
}

const statusOf = (err) => {
  const s = Number(err?.status);
  return Number.isInteger(s) && s >= 400 && s <= 599 ? s : 500;
};
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ---------------------------------------------------------------------------
// Persistence (memory is source of truth; disk is atomic write-through)
// ---------------------------------------------------------------------------

function loadJsonArray(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn(`[storage] Read failed (${path.basename(filePath)}): ${err.message}`);
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    const backup = `${filePath}.corrupt-${Date.now()}`;
    try { fs.renameSync(filePath, backup); } catch {}
    console.warn(`[storage] ${path.basename(filePath)} was corrupt (${err.message}); moved to ${path.basename(backup)}.`);
    return [];
  }
}

function saveJsonArray(filePath, items) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(items, null, 2));
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    console.warn(`[storage] Write failed (${path.basename(filePath)}): ${err.message}`);
  }
}

let savedItems = loadJsonArray(SAVED_FILE).slice(0, MAX_SAVED);
let jobs = loadJsonArray(JOBS_FILE)
  .slice(0, MAX_JOBS)
  .map((j) => (j?.status === 'running' ? { ...j, status: 'interrupted', error: 'Server restarted before completion.' } : j));
saveJsonArray(JOBS_FILE, jobs);

let activeJobCount = 0;

const readSaved = () => savedItems;
function writeSaved(items) {
  savedItems = Array.isArray(items) ? items.slice(0, MAX_SAVED) : [];
  saveJsonArray(SAVED_FILE, savedItems);
}

function appendSavedItem({ type, title, meta, content }) {
  const item = {
    id: `sf-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    createdAt: new Date().toISOString(),
    type: String(type || 'Note').slice(0, 80),
    title: String(title || 'Untitled').slice(0, 200),
    meta: String(meta || '').slice(0, 300),
    content: String(content || '').slice(0, MAX_SAVED_CONTENT)
  };
  writeSaved([item, ...savedItems]);
  return { item, items: savedItems };
}

const readJobs = () => jobs;
function upsertJob(job) {
  const exists = jobs.some((j) => j.id === job.id);
  jobs = exists ? jobs.map((j) => (j.id === job.id ? job : j)) : [job, ...jobs].slice(0, MAX_JOBS);
  saveJsonArray(JOBS_FILE, jobs);
  return job;
}

// ---------------------------------------------------------------------------
// Model output & grounding helpers
// ---------------------------------------------------------------------------

function jsonSliceCandidates(text) {
  const out = [];
  for (const [open, close] of [['{', '}'], ['[', ']']]) {
    const start = text.indexOf(open);
    const end = text.lastIndexOf(close);
    if (start !== -1 && end > start) out.push({ start, slice: text.slice(start, end + 1) });
  }
  return out.sort((a, b) => a.start - b.start).map((c) => c.slice);
}

function extractJson(text) {
  const raw = String(text || '').trim();
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const attempts = fenced ? [fenced[1].trim(), raw] : [raw];
  for (const attempt of attempts) {
    for (const candidate of [attempt, ...jsonSliceCandidates(attempt)]) {
      try { return JSON.parse(candidate); } catch {}
    }
  }
  throw new Error('Model returned invalid JSON. Please tap Generate again.');
}

function titleFromUrl(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./i, '');
    const slug = u.pathname.replace(/\/+$/, '').slice(0, 50);
    return slug && slug !== '/' ? `${host}${slug}` : host;
  } catch {
    return url;
  }
}

function mergeSources(...lists) {
  const seen = new Set();
  const merged = [];
  for (const list of lists) {
    for (const src of Array.isArray(list) ? list : []) {
      const url = String(src?.url || '').trim();
      if (!url || !/^https?:\/\//i.test(url)) continue;
      const key = url.replace(/#.*$/, '');
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push({ title: String(src?.title || '').trim() || titleFromUrl(url), url });
      if (merged.length >= MAX_SOURCES) return merged;
    }
  }
  return merged;
}

function mergeStrings(...lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const item of Array.isArray(list) ? list : []) {
      const clean = String(item || '').trim();
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(clean);
    }
  }
  return out;
}

function extractGroundingSources(candidate) {
  const metadata = candidate?.groundingMetadata || {};
  const webSources = [];

  for (const chunk of Array.isArray(metadata.groundingChunks) ? metadata.groundingChunks : []) {
    const uri = chunk?.web?.uri;
    if (uri) webSources.push({ title: String(chunk.web.title || '').trim(), url: String(uri).trim() });
  }

  const urlMeta =
    candidate?.urlContextMetadata?.urlMetadata ||
    candidate?.urlContextMetadata?.url_metadata ||
    [];
  for (const entry of Array.isArray(urlMeta) ? urlMeta : []) {
    const url = entry?.retrievedUrl || entry?.retrieved_url;
    const status = String(entry?.urlRetrievalStatus || entry?.url_retrieval_status || '');
    if (!url || (status && /FAILED|UNSAFE|ERROR/i.test(status))) continue;
    webSources.push({ title: titleFromUrl(url), url: String(url).trim() });
  }

  return { sources: mergeSources(webSources), searchQueries: mergeStrings(metadata.webSearchQueries) };
}

function splitOverviewAndDetailed(text) {
  const raw = String(text || '').trim();
  const match = raw.match(/===\s*OVERVIEW\s*===([\s\S]*?)===\s*DETAILED\s*===([\s\S]*)/i);
  return match ? { overview: match[1].trim(), detailed: match[2].trim() } : { overview: '', detailed: raw };
}

// ---------------------------------------------------------------------------
// Strict JSON Schemas (supported across Gemini 4 & Gemini 3)
// ---------------------------------------------------------------------------

const S_STR = { type: 'string' };
const S_STR_ARR = { type: 'array', items: S_STR };
const sObj = (properties) => ({ type: 'object', properties, required: Object.keys(properties) });
const sArrOf = (properties) => ({ type: 'array', items: sObj(properties) });

const SCHEMAS = {
  modTopics: sArrOf({
    phase: { type: 'string', enum: ['Causes', 'Problems', 'Effects', 'Past Action', 'Solutions'] },
    title: S_STR,
    timing: S_STR,
    angle: S_STR
  }),
  research: sObj({
    overview: S_STR,
    detailedAnalysis: S_STR,
    historicalBackground: sArrOf({ period: S_STR, event: S_STR, whyItMatters: S_STR }),
    ourCountryProfile: sObj({
      stance: S_STR,
      keyInterests: S_STR_ARR,
      pastActions: S_STR_ARR,
      alliesAndRivals: S_STR,
      redLines: S_STR_ARR,
      vulnerabilities: S_STR_ARR
    }),
    legalFrameworks: sArrOf({ name: S_STR, whatItDoes: S_STR, gapOrLimit: S_STR }),
    keyFactsAndStats: sArrOf({ fact: S_STR, context: S_STR })
  }),
  solutions: sObj({
    name: S_STR,
    tagline: S_STR,
    mandateCheck: S_STR,
    redLineCheck: S_STR,
    items: sArrOf({ badge: S_STR, title: S_STR, detail: S_STR })
  }),
  rebuttal: sObj({
    target: S_STR,
    role: S_STR,
    record: S_STR,
    pois: S_STR_ARR,
    rightOfReply: S_STR
  }),
  paperwork: sObj({
    docType: S_STR,
    docNumber: S_STR,
    sponsors: S_STR,
    signatories: S_STR,
    preamb: sArrOf({ verb: S_STR, text: S_STR }),
    operative: sArrOf({ verb: S_STR, text: S_STR })
  })
};

function buildCasePrepSchema(stanceMode) {
  const props = {
    countries: S_STR,
    stanceMode: { type: 'string', enum: ['against', 'favor', 'both'] },
    overview: S_STR,
    detailedAnalysis: S_STR
  };
  if (stanceMode !== 'favor') {
    props.caseAgainst = sObj({
      coreArgument: S_STR,
      contradictions: sArrOf({ point: S_STR, proof: S_STR }),
      hardQuestions: S_STR_ARR,
      counterTheirDefense: sArrOf({ theirExcuse: S_STR, yourReply: S_STR })
    });
  }
  if (stanceMode !== 'against') {
    props.caseInFavor = sObj({
      coreArgument: S_STR,
      sharedInterests: sArrOf({ point: S_STR, proof: S_STR }),
      defensePoints: S_STR_ARR,
      jointProposals: S_STR_ARR
    });
  }
  return sObj(props);
}

// ---------------------------------------------------------------------------
// Multi-Model Gemini Client (smart routing, thinking clamping & failover)
// ---------------------------------------------------------------------------

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const BLOCKED_FINISH_REASONS = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII']);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function requestModel(modelId, contents, options = {}) {
  const spec = MODEL_CATALOG[modelId] || MODEL_CATALOG['gemini-4-hydrogen'];
  const {
    expectJson = false,
    jsonSchema = null,
    enforceJsonMime = expectJson,
    thinkingLevel = spec.defaultThinking,
    useSearch = false,
    useUrlContext = false,
    systemInstruction = buildResearchSystemInstruction()
  } = options;

  const effectiveThinking = clampThinkingLevel(modelId, thinkingLevel);
  const effectiveSearch = Boolean(useSearch && spec.supportsSearch);
  const effectiveUrlContext = Boolean(useUrlContext && spec.supportsUrlContext);

  const url = `${GEMINI_API_BASE}/${encodeURIComponent(modelId)}:generateContent`;
  const generationConfig = { thinkingConfig: { thinkingLevel: effectiveThinking } };
  if (expectJson && enforceJsonMime) {
    generationConfig.responseMimeType = 'application/json';
    if (jsonSchema) generationConfig.responseJsonSchema = jsonSchema;
  }

  const tools = [];
  if (effectiveSearch) tools.push({ googleSearch: {} });
  if (effectiveUrlContext) tools.push({ urlContext: {} });

  const body = {
    systemInstruction: { parts: [{ text: systemInstruction }] },
    contents,
    generationConfig,
    ...(tools.length ? { tools } : {})
  };

  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS)
    });
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new HttpError(504, `${modelId} took longer than ${Math.round(GEMINI_TIMEOUT_MS / 1000)}s.`, {
        modelUnavailable: true
      });
    }
    throw new HttpError(502, `Could not reach the Gemini API: ${err?.message || err}`, { retryable: true });
  }

  const rawText = await resp.text();
  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    throw new HttpError(502, `Unexpected response from ${modelId} (HTTP ${resp.status}).`, {
      retryable: RETRYABLE_STATUS.has(resp.status),
      upstreamStatus: resp.status
    });
  }

  if (!resp.ok) {
    const msg = data?.error?.message || `Gemini API HTTP ${resp.status}`;
    const isInvalidKey =
      resp.status === 401 ||
      /api[_ ]?key.*(invalid|not valid|expired|missing|revoked)|API_KEY_INVALID/i.test(msg);
    if (isInvalidKey) {
      throw new HttpError(500, `API Key Error: ${msg}`, { upstreamStatus: resp.status, isApiKeyError: true });
    }
    // 403/404/429/503 on a specific model (e.g., paid-only model on free key, or per-model quota/overload)
    // triggers automatic failover to the next model in the catalog.
    const modelUnavailable =
      resp.status === 403 ||
      resp.status === 404 ||
      resp.status === 429 ||
      resp.status === 503 ||
      /billing|paid tier|quota|not found|not supported for generateContent|permission/i.test(msg);
    throw new HttpError(resp.status === 429 ? 429 : 502, `${modelId}: ${msg}`, {
      retryable: RETRYABLE_STATUS.has(resp.status) && !modelUnavailable,
      upstreamStatus: resp.status,
      modelUnavailable
    });
  }

  const blockReason = data?.promptFeedback?.blockReason;
  if (blockReason) {
    throw new HttpError(422, `The request was blocked by safety filters (${blockReason}). Try rephrasing it.`);
  }

  const candidate = data?.candidates?.[0] || {};
  const finishReason = candidate.finishReason || '';
  const text = (candidate?.content?.parts || [])
    .filter((p) => !p.thought && typeof p.text === 'string')
    .map((p) => p.text)
    .join('\n')
    .trim();

  if (!text) {
    if (BLOCKED_FINISH_REASONS.has(finishReason)) {
      throw new HttpError(422, `The response was blocked by safety filters (${finishReason}). Try rephrasing it.`);
    }
    throw new HttpError(502, `Empty response from ${modelId}${finishReason ? ` (${finishReason})` : ''}.`, {
      retryable: true
    });
  }

  let parsed = text;
  if (expectJson) {
    try {
      parsed = extractJson(text);
    } catch (err) {
      const cutOff = finishReason === 'MAX_TOKENS' ? ' The answer was cut off before it finished.' : '';
      throw new HttpError(502, `${err.message}${cutOff}`, { retryable: true });
    }
  }

  const { sources, searchQueries } = extractGroundingSources(candidate);
  return {
    data: parsed,
    sources,
    searchQueries,
    modelUsed: modelId,
    thinkingUsed: effectiveThinking,
    usedSearch: effectiveSearch
  };
}

async function withRetries(fn, maxRetries = GEMINI_MAX_RETRIES) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      if (!err?.retryable || attempt >= maxRetries) throw err;
      const delay = Math.min(6_000, 1_000 * 2 ** attempt) + Math.floor(Math.random() * 400);
      console.warn(`[gemini] ${err.message} — retrying in ${delay}ms`);
      await sleep(delay);
    }
  }
}

const isHardStop = (err) => Boolean(err?.isApiKeyError || err?.status === 422);

/**
 * Calls a single model with a clean tool/schema degradation ladder:
 *   1. Requested tools + strict JSON schema
 *   2. If 400 on tools + schema: keep tools, parse JSON via prompt + extractJson
 *   3. If urlContext fails: drop urlContext, keep googleSearch
 *   4. Last resort (only if search tool itself rejects): no search, restore strict JSON schema
 */
async function callSingleModelWithToolFallback(modelId, contents, opts) {
  const plans = [opts];
  const hasTools = Boolean(opts.useSearch || opts.useUrlContext);
  if (opts.expectJson && hasTools) plans.push({ ...opts, enforceJsonMime: false, jsonSchema: null });
  if (opts.useUrlContext && opts.useSearch) plans.push({ ...opts, useUrlContext: false, enforceJsonMime: false, jsonSchema: null });
  if (hasTools) plans.push({ ...opts, useSearch: false, useUrlContext: false, enforceJsonMime: Boolean(opts.expectJson) });

  let lastErr;
  for (let i = 0; i < plans.length; i += 1) {
    try {
      return await withRetries(() => requestModel(modelId, contents, plans[i]), i === 0 ? GEMINI_MAX_RETRIES : 0);
    } catch (err) {
      lastErr = err;
      // Stop tool degradation immediately on invalid key, safety block, or model-level unavailability (403/404/429/503/504).
      if (isHardStop(err) || err.modelUnavailable || i === plans.length - 1) throw err;
      console.warn(`[gemini:${modelId}] Tool plan ${i + 1} failed (${err.message}); trying plan ${i + 2}.`);
    }
  }
  throw lastErr;
}

/**
 * Runs across the resolved model chain (e.g. gemini-4-neon -> gemini-4-carbon ->
 * gemini-4-hydrogen -> gemini-3.8-flash -> ...), automatically failing over if a
 * model hits quota, tier limits, overload, or unavailability.
 */
async function callGeminiFull(promptOrContents, options = {}) {
  const opts = typeof options === 'boolean' ? { expectJson: options } : { ...options };
  if (!GEMINI_API_KEY) {
    throw new HttpError(503, 'GEMINI_API_KEY is missing. Add it in Render -> Environment Variables and redeploy.');
  }

  const contents = Array.isArray(promptOrContents)
    ? promptOrContents
    : [{ role: 'user', parts: [{ text: String(promptOrContents) }] }];

  const modelsToTry = resolveModelChain({
    requestedModel: opts.model,
    taskTier: opts.taskTier || 'fast'
  });

  let lastErr;
  for (let i = 0; i < modelsToTry.length; i += 1) {
    const modelId = modelsToTry[i];
    try {
      return await callSingleModelWithToolFallback(modelId, contents, opts);
    } catch (err) {
      lastErr = err;
      if (isHardStop(err) || i === modelsToTry.length - 1) throw err;
      console.warn(`[gemini] ${modelId} unavailable (${err.message}); failing over to ${modelsToTry[i + 1]}.`);
    }
  }
  throw lastErr;
}

// ---------------------------------------------------------------------------
// Input sanitising & Saved Vault formatting
// ---------------------------------------------------------------------------

const SLOT_WORDS = {
  30: '65 to 75 words',
  45: '95 to 110 words',
  60: '130 to 145 words',
  90: '195 to 215 words',
  120: '260 to 285 words'
};

const asArray = (v) => (Array.isArray(v) ? v : []);
const asString = (v, fb = '') => (v == null ? fb : String(v));
const optionalIndex = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
const bulletList = (items) => asArray(items).map((x) => `- ${x}`).join('\n');

function sanitizeText(value, fallback, maxLen = 400) {
  const clean = String(value ?? '').trim().slice(0, maxLen);
  return clean || fallback;
}

function sanitizeDelegation(body = {}) {
  const src = body && typeof body === 'object' ? body : {};
  return {
    country: sanitizeText(src.country, 'Pakistan', 100),
    committee: sanitizeText(src.committee, 'United Nations Security Council (UNSC)', 160),
    agenda: sanitizeText(
      src.agenda,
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
  return 'Solutions';
}

function formatModTopicsForSave(topics) {
  return topics
    .map((t, i) => `${String(i + 1).padStart(2, '0')}. [${t.phase || 'Topic'}] ${t.title || ''} (${t.timing || '10m / 60s'})\n${t.angle || ''}`)
    .join('\n\n');
}

function formatFrameworkForSave(fw) {
  const items = asArray(fw.items).map((it) => `${it?.badge || '-'} — ${it?.title || ''}: ${it?.detail || ''}`).join('\n');
  return [
    fw.tagline,
    fw.mandateCheck ? `Mandate Check: ${fw.mandateCheck}` : '',
    fw.redLineCheck ? `Red-Line Check: ${fw.redLineCheck}` : '',
    items
  ].filter(Boolean).join('\n\n');
}

function formatDossierForSave(d) {
  const pois = asArray(d.pois).map((p, i) => `${i + 1}. ${p}`).join('\n');
  const srcs = asArray(d.sources).map((s) => `- ${s.title}: ${s.url}`).join('\n');
  return [
    `Target: ${d.target} (${d.role})`,
    d.record ? `Record: ${d.record}` : '',
    pois ? `POIs:\n${pois}` : '',
    d.rightOfReply ? `Right of Reply:\n${d.rightOfReply}` : '',
    srcs ? `Sources:\n${srcs}` : ''
  ].filter(Boolean).join('\n\n');
}

function formatPaperworkForSave(p) {
  const preamb = asArray(p.preamb).map((c) => `${c?.verb || ''} ${c?.text || ''},`).join('\n');
  const operative = asArray(p.operative).map((c, i) => `${i + 1}. ${c?.verb || ''} ${c?.text || ''};`).join('\n');
  return [
    `${p.docType} ${p.docNumber || '1.0'}`,
    `Sponsors: ${p.sponsors}`,
    p.signatories ? `Signatories: ${p.signatories}` : '',
    preamb ? `Preambulatory Clauses:\n${preamb}` : '',
    operative ? `Operative Clauses:\n${operative}` : ''
  ].filter(Boolean).join('\n\n');
}

function formatResearchForSave(r) {
  const p = r.ourCountryProfile || {};
  const history = asArray(r.historicalBackground).map((h) => `- ${h?.period}: ${h?.event} — ${h?.whyItMatters}`).join('\n');
  const facts = asArray(r.keyFactsAndStats).map((f) => `- ${f?.fact}: ${f?.context}`).join('\n');
  const laws = asArray(r.legalFrameworks).map((l) => `- ${l?.name}: ${l?.whatItDoes} | Gap: ${l?.gapOrLimit}`).join('\n');
  const srcs = asArray(r.sources).map((s) => `- ${s.title}: ${s.url}`).join('\n');
  return [
    `QUICK OVERVIEW:\n${r.overview || ''}`,
    r.detailedAnalysis ? `DETAILED ANALYSIS:\n${r.detailedAnalysis}` : '',
    history ? `HISTORICAL BACKGROUND:\n${history}` : '',
    p.stance ? `OUR COUNTRY STANCE:\n${p.stance}` : '',
    p.keyInterests?.length ? `KEY INTERESTS:\n${bulletList(p.keyInterests)}` : '',
    p.pastActions?.length ? `PAST ACTIONS & VOTES:\n${bulletList(p.pastActions)}` : '',
    p.alliesAndRivals ? `ALLIES, RIVALS & SWING STATES:\n${p.alliesAndRivals}` : '',
    p.redLines?.length ? `RED LINES:\n${bulletList(p.redLines)}` : '',
    p.vulnerabilities?.length ? `VULNERABILITIES & COUNTERS:\n${bulletList(p.vulnerabilities)}` : '',
    laws ? `TREATIES & LEGAL FRAMEWORKS:\n${laws}` : '',
    facts ? `KEY FACTS & NUMBERS:\n${facts}` : '',
    srcs ? `SOURCES:\n${srcs}` : ''
  ].filter(Boolean).join('\n\n');
}

function formatCasePrepForSave(cp) {
  const parts = [
    `Countries: ${cp.countries}`,
    `QUICK OVERVIEW:\n${cp.overview || ''}`,
    cp.detailedAnalysis ? `DETAILED ANALYSIS:\n${cp.detailedAnalysis}` : ''
  ];
  if (cp.caseAgainst?.coreArgument) {
    parts.push(`CASE AGAINST:\n${cp.caseAgainst.coreArgument}`);
    const contradictions = asArray(cp.caseAgainst.contradictions).map((c, i) => `${i + 1}. ${c?.point}: ${c?.proof}`).join('\n');
    if (contradictions) parts.push(`Contradictions & Weak Spots:\n${contradictions}`);
    const pois = asArray(cp.caseAgainst.hardQuestions).map((q, i) => `${i + 1}. ${q}`).join('\n');
    if (pois) parts.push(`Hard POIs:\n${pois}`);
    const counters = asArray(cp.caseAgainst.counterTheirDefense)
      .map((c, i) => `${i + 1}. Their excuse: ${c?.theirExcuse}\n   Your reply: ${c?.yourReply}`)
      .join('\n');
    if (counters) parts.push(`Countering Their Defense:\n${counters}`);
  }
  if (cp.caseInFavor?.coreArgument) {
    parts.push(`CASE IN FAVOR:\n${cp.caseInFavor.coreArgument}`);
    const shared = asArray(cp.caseInFavor.sharedInterests).map((s, i) => `${i + 1}. ${s?.point}: ${s?.proof}`).join('\n');
    if (shared) parts.push(`Shared Interests:\n${shared}`);
    const defs = asArray(cp.caseInFavor.defensePoints).map((d, i) => `${i + 1}. ${d}`).join('\n');
    if (defs) parts.push(`Defense Points:\n${defs}`);
    const joints = asArray(cp.caseInFavor.jointProposals).map((j, i) => `${i + 1}. ${j}`).join('\n');
    if (joints) parts.push(`Joint Proposals:\n${joints}`);
  }
  const srcs = asArray(cp.sources).map((s) => `- ${s.title}: ${s.url}`).join('\n');
  if (srcs) parts.push(`Sources:\n${srcs}`);
  return parts.filter(Boolean).join('\n\n');
}

// ---------------------------------------------------------------------------
// Two-stage Deep Research engine
//   Stage 1 (fast tier: Hydrogen -> Neon -> ...): live Google Search + URL Context
//   Stage 2 (deep tier: Neon -> Carbon -> Hydrogen -> ...): high-thinking synthesis
// ---------------------------------------------------------------------------

async function runTwoStageResearch({
  evidencePrompt,
  synthesisPromptBuilder,
  singleStagePrompt,
  jsonSchema,
  model,
  thinkingLevel,
  onStage
}) {
  if (!RESEARCH_TWO_STAGE) {
    return callGeminiFull(singleStagePrompt, {
      model,
      taskTier: 'deep',
      expectJson: true,
      jsonSchema,
      thinkingLevel: thinkingLevel || 'high',
      useSearch: true,
      useUrlContext: true
    });
  }

  let evidenceRes = null;
  try {
    onStage?.('Searching live sources and primary documents');
    evidenceRes = await callGeminiFull(evidencePrompt, {
      model,
      taskTier: 'fast',
      expectJson: false,
      thinkingLevel: 'medium',
      useSearch: true,
      useUrlContext: true
    });
  } catch (err) {
    if (isHardStop(err)) throw err;
    console.warn(`[research] Stage 1 failed (${err.message}); falling back to single-stage search.`);
  }

  if (evidenceRes?.data) {
    onStage?.('Synthesizing verified MUN briefing');
    const needSearchInStage2 = !evidenceRes.sources?.length;
    const synthRes = await callGeminiFull(synthesisPromptBuilder(evidenceRes.data), {
      model,
      taskTier: 'deep',
      expectJson: true,
      jsonSchema,
      thinkingLevel: thinkingLevel || 'high',
      useSearch: needSearchInStage2,
      useUrlContext: false
    });
    return {
      data: synthRes.data,
      sources: mergeSources(evidenceRes.sources, synthRes.sources),
      searchQueries: mergeStrings(evidenceRes.searchQueries, synthRes.searchQueries),
      modelUsed: synthRes.modelUsed,
      evidenceModelUsed: evidenceRes.modelUsed,
      usedSearch: Boolean(evidenceRes.usedSearch || synthRes.usedSearch)
    };
  }

  onStage?.('Running live research');
  return callGeminiFull(singleStagePrompt, {
    model,
    taskTier: 'deep',
    expectJson: true,
    jsonSchema,
    thinkingLevel: thinkingLevel || 'high',
    useSearch: true,
    useUrlContext: true
  });
}

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

const GENERATORS = {
  'mod-topics': async (body) => {
    const { country, committee, agenda } = sanitizeDelegation(body);
    const prompt = `Use Google Search to check the latest real-world developments (up to ${todayIso()}) and build an 18-topic Moderated Caucus roadmap for:
- Delegation: ${country}
- Committee: ${committee}
- Agenda: ${agenda}

Write every title and angle in clear, plain, sharp English—no stiff academic jargon or generic AI phrasing.

Order the 18 topics strictly across 5 phases with zero overlap:
- 4 with phase "Causes" (root disputes, treaty gray areas, historical triggers)
- 3 with phase "Problems" (active dangers right now, miscalculation risks, enforcement gaps)
- 3 with phase "Effects" (real economic, energy, trade, or human costs—especially for ${country} and developing nations)
- 3 with phase "Past Action" (real treaties, UN resolutions, or regional deals and why they failed to stop the issue)
- 5 with phase "Solutions" (practical, concrete fixes strictly inside ${committee}'s real powers)

Return ONLY a JSON array of 18 objects with keys:
- "phase": "Causes" | "Problems" | "Effects" | "Past Action" | "Solutions"
- "title": direct, easy-to-understand motion title (8–15 words)
- "timing": e.g. "10m / 60s" or "9m / 45s"
- "angle": 2 plain-English sentences naming the real verified fact, treaty article, or recent event to focus on and how ${country} should steer the caucus.`;

    const res = await callGeminiFull(prompt, {
      model: body?.model,
      taskTier: 'fast',
      expectJson: true,
      jsonSchema: SCHEMAS.modTopics,
      thinkingLevel: body?.thinkingLevel || 'low',
      useSearch: true
    });
    const list = Array.isArray(res.data) ? res.data : asArray(res.data?.topics);
    const topics = list.slice(0, 18).map((t) => ({
      phase: normalizePhase(t?.phase),
      title: asString(t?.title, 'Untitled Topic').trim(),
      timing: asString(t?.timing, '10m / 60s').trim(),
      angle: asString(t?.angle).trim()
    }));
    if (!topics.length) throw new HttpError(502, 'The model returned no topics. Please tap Generate again.');
    return {
      payload: { topics, sources: res.sources || [], modelUsed: res.modelUsed },
      saved: {
        type: 'Mod Topics',
        title: `${topics.length} Mod Topics — ${country}`,
        meta: `${committee} • ${agenda} • ${res.modelUsed}`,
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

    const prompt = `Use Google Search briefly to verify one sharp, real, up-to-date fact, statistic, or treaty article, then write a natural, human-sounding MUN speech for ${country} in ${committee}.
Agenda: ${agenda}
Speech Type: ${isGsl ? "General Speakers' List (GSL) Opening Statement" : 'Moderated Caucus Speech'}${topic ? `\nSpecific Caucus Topic: ${topic}` : ''}
Target Speaking Time: ${seconds} seconds (MUST be strictly ${wordTarget})
Tone: ${tone} (Diplomatic = calm, respectful, bridge-building; Assertive = firm, blunt, red-line driven; Persuasive = vivid real-life hook, rallying allies)

CRITICAL VOICE RULES:
- Make it sound like a sharp real person speaking at a podium—NOT a generic AI speech.
- Use clear, plain English words everyone in the room gets instantly. Cut fancy words.
- Keep sentences short and rhythmic so the delegate can deliver them cleanly out loud without stumbling.

STRUCTURE (4–5 short paragraphs separated by blank lines):
1. Start with: "Honourable Chair, distinguished delegates."
2. Real Hook: One real, verified fact, number (with year & source org), or specific treaty article. Never invent fake numbers or resolutions.
3. Why it hits home: Connect the problem directly to ${country}'s real national stake (economy, energy, security, or people).
4. Clear Stance & Proposal: State ${country}'s real red line and one practical step ${committee} can legally take.
5. ${isGsl ? 'End by formally yielding remaining time to the Chair.' : 'End with one strong, memorable closing line.'}

Output ONLY the speech text (no headers, no notes, no markdown, no citation brackets).`;

    const res = await callGeminiFull(prompt, {
      model: body?.model,
      taskTier: 'fast',
      expectJson: false,
      thinkingLevel: body?.thinkingLevel || 'low',
      useSearch: true
    });
    return {
      payload: {
        speech: res.data,
        speechType,
        topic,
        seconds,
        tone,
        sources: res.sources || [],
        modelUsed: res.modelUsed,
        topicIndex: optionalIndex(body?.topicIndex)
      },
      saved: {
        type: isGsl ? 'GSL' : 'Speech',
        title: topic || `${isGsl ? 'GSL Opening' : 'Mod Speech'} (${seconds}s, ${tone})`,
        meta: `${seconds}s • ${tone} • ${country} • ${committee} • ${res.modelUsed}`,
        content: res.data
      }
    };
  },

  research: async (body, { onStage } = {}) => {
    const { country, committee, agenda } = sanitizeDelegation(body);
    const focusNote = sanitizeText(body?.focus, '', 300);

    const evidencePrompt = `Today is ${todayIso()}. Conduct deep, multi-angle live web research (using Google Search and reading key pages via URL context) to build a raw, fact-verified intelligence dossier for an MUN delegate.
- Our Country: ${country}
- Committee: ${committee}
- Agenda: ${agenda}${focusNote ? `\n- Extra focus requested: ${focusNote}` : ''}

Run separate, targeted searches to gather concrete, verified evidence across ALL SIX tracks below. Quote exact dates, resolution numbers, treaty articles, vote tallies, institutions, and figures. If a number cannot be verified, explicitly note what IS verified instead of guessing.

TRACK 1 — CURRENT GROUND REALITY (up to ${todayIso()}):
- Latest events, flashpoints, recent UNSC/UNGA/regional meetings, active disputes, sanctions, or diplomatic talks.

TRACK 2 — CHRONOLOGICAL TIMELINE:
- 8–10 turning points from the root origin of the issue right up to recent developments, with exact years and why each event still shapes today's positions.

TRACK 3 — PRIMARY LAW, TREATIES & UN RESOLUTIONS:
- Exact treaties, exact articles, UN Charter chapters, real UN resolutions (exact number + year), ICJ/WTO/IMO/IAEA rulings, and whether ${country} has signed/ratified/reserved them. Identify the exact legal loophole or enforcement failure.

TRACK 4 — ${country}'S ACTUAL FOREIGN POLICY RECORD:
- Official Ministry of Foreign Affairs / UN Mission statements, real UN voting record (For/Against/Abstain with resolution numbers & years), economic/energy/trade/security exposure, alliances, rivals, specific persuadable swing states, hard red lines, and the top 5 criticisms rivals throw at ${country} in debate.

TRACK 5 — VERIFIED NUMBERS & PRIMARY DATA:
- 10 concrete, floor-ready statistics from primary institutions (UNCTAD, EIA, IMF, World Bank, SIPRI, IMO, OCHA, UNHCR, IAEA, WHO, etc.) with exact year and source name—including figures tying directly to ${country} or developing states.

TRACK 6 — COMMITTEE MANDATE & BLOC MAP:
- What ${committee} can legally pass vs cannot pass, what major blocs want, where draft resolutions usually deadlock, and a realistic winning coalition path for ${country}.

Write thorough, structured research notes in plain English.`;

    const outputSpec = `Synthesize an exhaustive, floor-ready MUN Research Vault for ${country} in ${committee} on "${agenda}"${focusNote ? ` (extra focus: ${focusNote})` : ''}.

QUALITY RULES:
- Use clear, plain, sharp human English—zero AI buzzwords, zero textbook fluff.
- ONLY cite resolution numbers, treaty articles, dates, votes, and statistics that are genuinely verified. Never guess or invent numbers.
- Make every point tactically useful in committee: a delegate reading this should be able to dominate GSL, Mod Caucuses, POIs, and Resolution drafting immediately.

Return ONLY valid JSON matching the exact schema with these keys:
- "overview": Crisp 2-paragraph executive brief (130–170 words) covering the bottom line of the crisis today, the central clash in ${committee}, and ${country}'s main goal.
- "detailedAnalysis": Deep, thorough 650–900 word strategic briefing separated by blank lines with clear plain-text headings:
  CURRENT GROUND REALITY
  ROOT CAUSES & LEGAL FAULT LINES
  ECONOMIC & SECURITY RIPPLE EFFECTS (especially on ${country})
  MAJOR BLOC POSITIONS & DEADLOCK POINTS
  HOW ${country.toUpperCase()} WINS THIS COMMITTEE
- "historicalBackground": array of 8–10 chronological objects { "period": "Exact Year or Era", "event": "Specific verified event", "whyItMatters": "2 plain sentences explaining why it shapes today's debate and how ${country} can cite it" }
- "ourCountryProfile": object with keys:
  - "stance": 4–5 clear sentences on ${country}'s official position, treaty ratification status, and diplomatic angle
  - "keyInterests": array of 6 concrete economic, energy, trade, security, or diplomatic stakes of ${country} (with verified numbers where available)
  - "pastActions": array of 6 real past actions, official statements, UN votes (with resolution numbers/years), or treaties involving ${country}
  - "alliesAndRivals": 4–5 sentences mapping Core Allies, Key Rivals/Blockers, and 3–4 specific Swing Delegations ${country} can win over and what wins them
  - "redLines": array of 5 specific resolution clauses or precedents ${country} will NEVER accept—and why
  - "vulnerabilities": array of 5 strings formatted as "Attack: [specific criticism rivals will throw at ${country}] -> Counter: [crisp 2-sentence plain-English floor reply]"
- "legalFrameworks": array of 7 real treaties, UN Charter articles, UN resolutions, or international bodies: { "name": "Exact Name & Article/Number", "whatItDoes": "Plain-English explanation + whether ${country} is a party", "gapOrLimit": "Exact loophole, veto trap, or enforcement limit" }
- "keyFactsAndStats": array of 10 verified, hard-hitting facts or numbers: { "fact": "Short punchy headline number or verified fact", "context": "1–2 sentences naming exact source org + year and how to drop it into a speech or POI" }`;

    const res = await runTwoStageResearch({
      evidencePrompt,
      synthesisPromptBuilder: (dossier) =>
        `Below is a freshly gathered, live-verified research dossier (date: ${todayIso()}). Audit it carefully—keep ONLY verified facts, dates, articles, resolutions, and statistics, and drop anything uncertain.\n\n=== VERIFIED EVIDENCE DOSSIER ===\n${dossier}\n=== END DOSSIER ===\n\n${outputSpec}`,
      singleStagePrompt: `Today is ${todayIso()}. Use Google Search and URL context to research deeply, then:\n\n${outputSpec}`,
      jsonSchema: SCHEMAS.research,
      model: body?.model,
      thinkingLevel: body?.thinkingLevel || 'high',
      onStage
    });

    const raw = res.data || {};
    const profile = raw.ourCountryProfile || {};
    const research = {
      overview: asString(raw.overview),
      detailedAnalysis: asString(raw.detailedAnalysis),
      historicalBackground: asArray(raw.historicalBackground),
      ourCountryProfile: {
        stance: asString(profile.stance),
        keyInterests: asArray(profile.keyInterests),
        pastActions: asArray(profile.pastActions),
        alliesAndRivals: asString(profile.alliesAndRivals),
        redLines: asArray(profile.redLines),
        vulnerabilities: asArray(profile.vulnerabilities)
      },
      legalFrameworks: asArray(raw.legalFrameworks),
      keyFactsAndStats: asArray(raw.keyFactsAndStats),
      sources: res.sources || [],
      searchQueries: res.searchQueries || [],
      usedSearch: res.usedSearch,
      modelUsed: res.modelUsed,
      evidenceModelUsed: res.evidenceModelUsed || res.modelUsed
    };

    return {
      payload: { research },
      saved: {
        type: 'Research Vault',
        title: `Full Research — ${country} on ${agenda.slice(0, 65)}`,
        meta: `${committee} • ${research.sources.length} live sources • ${res.modelUsed}`,
        content: formatResearchForSave(research)
      }
    };
  },

  'case-prep': async (body, { onStage } = {}) => {
    const { country, committee, agenda } = sanitizeDelegation(body);
    const targetCountries = sanitizeText(body?.targetCountries, 'United States', 200);
    const rawMode = String(body?.stanceMode || 'both').toLowerCase();
    const stanceMode = ['against', 'favor', 'both'].includes(rawMode) ? rawMode : 'both';
    const focus = sanitizeText(body?.focus, '', 300);

    const evidencePrompt = `Today is ${todayIso()}. Conduct live, targeted web research (Google Search + URL context) on ${targetCountries} for our MUN delegation (${country}) in ${committee} on "${agenda}"${focus ? ` (focus: ${focus})` : ''}.

Gather verified primary evidence across these tracks:
1. TREATY HYPOCRISY & LEGAL RECORD: Which relevant treaties (e.g., UNCLOS, NPT, Rome Statute, Paris Agreement, WTO, Geneva Conventions, regional pacts) has ${targetCountries} ratified, refused to ratify, withdrawn from, or violated?
2. UN VOTING RECORD & VETOES: Specific real UNSC/UNGA resolutions (exact numbers + years) where ${targetCountries} voted No, abstained, vetoed, or contradicted its own stated principles.
3. RECENT ACTIONS VS PUBLIC STATEMENTS (up to ${todayIso()}): Concrete incidents, military/sanctions/trade moves, or policy shifts that expose weak spots or clarify their true motives.
4. BILATERAL TIES WITH ${country}: Trade, energy, defense, aid, diplomatic partnerships, and friction points between ${country} and ${targetCountries}.
5. LIKELY COMMITTEE DEFENSE & SHARED GROUND: How ${targetCountries} defends its record publicly, and realistic policy overlaps where ${country} and ${targetCountries} could cooperate.

State exact years, sources, and resolution numbers. Never guess.`;

    const outputSpec = `Build a razor-sharp, floor-ready MUN Case Prep file for our delegation (${country}) in ${committee} on "${agenda}".
Selected Country/Countries: ${targetCountries}
Case Mode: ${
      stanceMode === 'against'
        ? 'CASE AGAINST ONLY (expose contradictions, weak spots, and attack points)'
        : stanceMode === 'favor'
          ? 'CASE IN FAVOR ONLY (defend them, highlight shared goals, and build a coalition)'
          : 'BOTH — build a full Case Against AND a full Case In Favor so we can either challenge or ally with them'
    }${focus ? `\nSpecific Angle / Focus: ${focus}` : ''}

Use plain, direct, sharp English—no overly fancy words or generic AI fluff. Ground every claim in real treaties, real UN votes, and documented dates/facts.

Return ONLY valid JSON with keys:
- "countries": "${targetCountries}"
- "stanceMode": "${stanceMode}"
- "overview": 3 crisp sentences summarizing ${targetCountries}'s real role on this agenda and the bottom-line tactical angle for ${country}
- "detailedAnalysis": 4–5 thorough paragraphs (450–650 words separated by blank lines) breaking down ${targetCountries}'s real history on this topic, domestic/geopolitical motives, treaty & UN voting record, likely committee playbook, and exact tactical guidance for ${country}${
      stanceMode === 'favor'
        ? ''
        : `
- "caseAgainst": {
    "coreArgument": "3 blunt, direct sentences summarizing the strongest case against ${targetCountries}",
    "contradictions": [ 6 objects { "point": "Short bold claim", "proof": "2–3 plain sentences with exact real treaty, UN vote, date, or documented incident" } ],
    "hardQuestions": [ 6 lethal, plain-English Points of Information (each under 18 words, phrased as tight yes/no traps backed by a real fact) ],
    "counterTheirDefense": [ 5 objects { "theirExcuse": "Exact defense ${targetCountries} will use on the floor", "yourReply": "Your 2-sentence plain-English counterpunch with real evidence" } ]
  }`
    }${
      stanceMode === 'against'
        ? ''
        : `
- "caseInFavor": {
    "coreArgument": "3 direct sentences summarizing the strongest case for partnering with or defending ${targetCountries}",
    "sharedInterests": [ 5 objects { "point": "Concrete shared goal or bilateral tie with ${country}", "proof": "2–3 plain sentences with real diplomatic/economic/treaty proof" } ],
    "defensePoints": [ 5 clear, ready-to-say ways to defend ${targetCountries} if another bloc attacks them on the floor ],
    "jointProposals": [ 5 concrete operative clauses or initiatives ${country} and ${targetCountries} could realistically co-sponsor in ${committee} ]
  }`
    }`;

    const res = await runTwoStageResearch({
      evidencePrompt,
      synthesisPromptBuilder: (dossier) =>
        `Below is a freshly gathered, live-verified intelligence dossier (date: ${todayIso()}). Keep ONLY verified facts, votes, treaties, and dates.\n\n=== VERIFIED EVIDENCE DOSSIER ===\n${dossier}\n=== END DOSSIER ===\n\n${outputSpec}`,
      singleStagePrompt: `Today is ${todayIso()}. Use Google Search and URL context to verify real treaties, votes, and recent events, then:\n\n${outputSpec}`,
      jsonSchema: buildCasePrepSchema(stanceMode),
      model: body?.model,
      thinkingLevel: body?.thinkingLevel || 'high',
      onStage
    });

    const raw = res.data || {};
    const casePrep = {
      countries: asString(raw.countries, targetCountries) || targetCountries,
      stanceMode,
      overview: asString(raw.overview || raw.summary),
      detailedAnalysis: asString(raw.detailedAnalysis),
      caseAgainst: stanceMode === 'favor' ? null : raw.caseAgainst || null,
      caseInFavor: stanceMode === 'against' ? null : raw.caseInFavor || null,
      sources: res.sources || [],
      searchQueries: res.searchQueries || [],
      usedSearch: res.usedSearch,
      modelUsed: res.modelUsed,
      evidenceModelUsed: res.evidenceModelUsed || res.modelUsed
    };

    return {
      payload: { casePrep },
      saved: {
        type: 'Case Prep',
        title: `Case Prep (${stanceMode}) — ${casePrep.countries}`,
        meta: `${country} • ${committee} • ${casePrep.sources.length} sources • ${res.modelUsed}`,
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

    const prompt = `Use Google Search to check real existing UN bodies, regional mechanisms, and current gaps (up to ${todayIso()}), then design a practical, committee-defensible MUN solution framework for ${country} in ${committee} on "${agenda}".
Mode: ${
      mode === 'acronym'
        ? `Memorable ${pillars}-letter Acronym Framework (exactly ${pillars} pillars whose first letters spell a clean, easy-to-remember word)`
        : `Comprehensive ${pillars}-Pillar Non-Acronym Policy Framework (exactly ${pillars} pillars numbered 01 to 0${pillars})`
    }
Focus area: ${focus}

Write in clear, direct, plain English—no inflated corporate or AI jargon. Each pillar must name:
1. A real, concrete mechanism (not vague "raise awareness" fluff),
2. A real existing UN or regional body to run/coordinate it (never invent fake agencies),
3. How it is funded/monitored without violating national sovereignty or triggering an automatic P5 veto.

Return ONLY valid JSON with keys:
- "name": framework title
- "tagline": 1 plain sentence explaining the big idea
- "mandateCheck": 2–3 clear sentences verifying every pillar fits ${committee}'s real legal authority
- "redLineCheck": 2–3 clear sentences verifying it protects ${country}'s real foreign-policy red lines
- "items": array of exactly ${pillars} objects with keys "badge" (single uppercase letter or "01".."0${pillars}"), "title", "detail" (3–4 concrete, plain-English sentences).`;

    const res = await callGeminiFull(prompt, {
      model: body?.model,
      taskTier: 'deep',
      expectJson: true,
      jsonSchema: SCHEMAS.solutions,
      thinkingLevel: body?.thinkingLevel || 'high',
      useSearch: true
    });
    const raw = res.data || {};
    const framework = {
      name: asString(raw.name) || 'Solution Framework',
      tagline: asString(raw.tagline),
      mandateCheck: asString(raw.mandateCheck),
      redLineCheck: asString(raw.redLineCheck),
      items: asArray(raw.items).slice(0, pillars),
      sources: res.sources || [],
      modelUsed: res.modelUsed
    };
    return {
      payload: { framework },
      saved: {
        type: 'Framework',
        title: framework.name,
        meta: `${country} • ${committee} • ${pillars} pillars • ${res.modelUsed}`,
        content: formatFrameworkForSave(framework)
      }
    };
  },

  rebuttal: async (body) => {
    const { country, committee, agenda } = sanitizeDelegation(body);
    const targetCountry = sanitizeText(body?.targetCountry, 'United States', 100);

    const prompt = `Use Google Search and URL context to verify ${targetCountry}'s actual treaties, UN votes, and recent actions up to ${todayIso()}, then prepare a sharp, plain-English MUN rebuttal dossier for ${country} in ${committee} on "${agenda}", targeting ${targetCountry}.
Use clear, spoken English—no overly fancy words. Ground every claim in real, verifiable contradictions (e.g. preaching a treaty they haven't ratified, voting against what they claim to support, or documented recent incidents with years).

Return ONLY valid JSON with keys:
- "target": "${targetCountry}"
- "role": short label of ${targetCountry}'s committee role and bloc
- "record": 4 clear sentences summarizing ${targetCountry}'s real stance, exact treaty/UN voting record (with years), and top 2 documented weak spots
- "pois": array of 5 lethal, plain-English single-sentence Points of Information (each under 18 words, engineered as tight yes/no traps backed by a real fact)
- "rightOfReply": a 35-second (70–85 word) calm, direct diplomatic Right-of-Reply draft from ${country}.`;

    const res = await callGeminiFull(prompt, {
      model: body?.model,
      taskTier: 'deep',
      expectJson: true,
      jsonSchema: SCHEMAS.rebuttal,
      thinkingLevel: body?.thinkingLevel || 'high',
      useSearch: true,
      useUrlContext: true
    });
    const raw = res.data || {};
    const dossier = {
      target: asString(raw.target) || targetCountry,
      role: asString(raw.role) || 'Committee Delegation',
      record: asString(raw.record),
      pois: asArray(raw.pois),
      rightOfReply: asString(raw.rightOfReply),
      sources: res.sources || [],
      modelUsed: res.modelUsed
    };
    return {
      payload: { dossier },
      saved: {
        type: 'Rebuttal',
        title: `Rebuttal vs ${dossier.target}`,
        meta: `${country} • ${committee} • ${res.modelUsed}`,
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

    const prompt = `Use Google Search to verify real existing treaties and real UN resolution numbers relevant to "${agenda}" (up to ${todayIso()}), then draft a formal Harvard MUN ${docType} (Number ${docNumber}) led by ${mainSubmitters} in ${committee}.
${otherSignatories ? `Preferred signatories: ${otherSignatories}\n` : ''}${notes ? `Incorporate these saved speeches/frameworks/research:\n${notes}\n` : ''}
DRAFTING RULES:
- Cite ONLY verified real treaties, Charter articles, and real UN resolutions. NEVER invent a fake resolution number.
- Strictly match ${committee}'s legal powers: only UNSC may use binding Chapter VII verbs like "Decides" or "Demands"; UNGA/ECOSOC/UNHRC must use "Calls upon", "Urges", "Recommends", "Requests", "Encourages", "Invites".
- Make every operative clause concrete and actionable (real UN/regional body, clear timeline or reporting mechanism, voluntary or realistic funding, respects sovereignty).

Return ONLY valid JSON with keys:
- "docType": "${docType}"
- "docNumber": "${docNumber}"
- "sponsors": comma-separated sponsors starting with ${mainSubmitters}
- "signatories": comma-separated signatories${otherSignatories ? ` including ${otherSignatories}` : ''}
- "preamb": array of 6 objects { "verb": "Preambulatory phrase (e.g. Recalling, Deeply concerned, Reaffirming)", "text": "clause text without trailing comma" }
- "operative": array of 7 objects { "verb": "Operative action verb", "text": "concrete, implementable clause text without trailing semicolon or period" }`;

    const res = await callGeminiFull(prompt, {
      model: body?.model,
      taskTier: 'deep',
      expectJson: true,
      jsonSchema: SCHEMAS.paperwork,
      thinkingLevel: body?.thinkingLevel || 'high',
      useSearch: true
    });
    const raw = res.data || {};
    const paperwork = {
      docType: asString(raw.docType) || docType,
      docNumber: asString(raw.docNumber) || docNumber,
      sponsors: asString(raw.sponsors) || mainSubmitters,
      signatories: asString(raw.signatories) || otherSignatories,
      preamb: asArray(raw.preamb),
      operative: asArray(raw.operative),
      sources: res.sources || [],
      modelUsed: res.modelUsed
    };
    return {
      payload: { paperwork },
      saved: {
        type: paperwork.docType,
        title: `${paperwork.docType} ${paperwork.docNumber} — ${country}`,
        meta: `${committee} • Sponsors: ${paperwork.sponsors} • ${res.modelUsed}`,
        content: formatPaperworkForSave(paperwork)
      }
    };
  }
};

// ---------------------------------------------------------------------------
// Background jobs & chat helpers
// ---------------------------------------------------------------------------

function startBackgroundJob(type, body = {}) {
  const generator = Object.prototype.hasOwnProperty.call(GENERATORS, type) ? GENERATORS[type] : null;
  if (!generator) throw new HttpError(400, `Unsupported generation type: ${type}`);
  if (activeJobCount >= MAX_CONCURRENT_JOBS) {
    throw new HttpError(429, 'The server is busy with other generations. Please try again in a moment.');
  }
  // Fail fast on an invalid requested model before enqueuing a job.
  if (body?.model) resolveModelChain({ requestedModel: body.model });

  const jobMeta = {
    speechType: body?.speechType ? String(body.speechType).slice(0, 40) : null,
    topicIndex: optionalIndex(body?.topicIndex),
    topic: body?.topic ? String(body.topic).slice(0, 120) : null,
    targetCountry: body?.targetCountry ? String(body.targetCountry).slice(0, 80) : null,
    targetCountries: body?.targetCountries ? String(body.targetCountries).slice(0, 120) : null,
    requestedModel: body?.model ? String(body.model).slice(0, 60) : 'auto'
  };

  let job = upsertJob({
    id: `job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    type,
    status: 'running',
    stage: 'Starting',
    meta: jobMeta,
    createdAt: new Date().toISOString(),
    completedAt: null,
    savedId: null,
    result: null,
    error: null
  });

  const onStage = (stage) => {
    job = upsertJob({ ...job, stage: String(stage) });
  };

  activeJobCount += 1;
  const promise = (async () => {
    try {
      const { payload, saved } = await generator(body, { onStage });
      const { item } = appendSavedItem(saved);
      job = upsertJob({
        ...job,
        status: 'completed',
        stage: 'Done',
        completedAt: new Date().toISOString(),
        savedId: item.id,
        result: payload,
        error: null
      });
      return { payload, savedId: item.id };
    } catch (err) {
      console.error(`[job ${job.id}] ${type} failed: ${err.message}`);
      job = upsertJob({
        ...job,
        status: 'failed',
        stage: 'Failed',
        completedAt: new Date().toISOString(),
        error: err.message || 'Generation failed.'
      });
      throw err;
    } finally {
      activeJobCount -= 1;
    }
  })();

  promise.catch(() => {});
  return { job, promise };
}

function buildChatContents(rawMessages) {
  const merged = [];
  for (const m of asArray(rawMessages).slice(-16)) {
    const text = String(m?.text ?? '').trim().slice(0, 4000);
    if (!text) continue;
    const role = m?.role === 'model' ? 'model' : 'user';
    const last = merged[merged.length - 1];
    if (last && last.role === role) last.parts[0].text += `\n\n${text}`;
    else merged.push({ role, parts: [{ text }] });
  }
  while (merged.length && merged[0].role !== 'user') merged.shift();
  while (merged.length && merged[merged.length - 1].role !== 'user') merged.pop();
  return merged;
}

function buildChatSystemInstruction({ country, committee, agenda }) {
  return `${buildResearchSystemInstruction()}

ACTIVE DELEGATION CONTEXT:
- Country: ${country}
- Committee: ${committee}
- Agenda: ${agenda}

RESEARCH QUALITY RULES FOR CHAT:
- When web search is enabled, actively search for primary UN documents, real voting records, treaty articles, and latest developments up to ${todayIso()}. If the user pastes a URL, read it carefully using URL context.
- Back claims with exact years, institution names, resolution numbers, or treaty articles. Never guess a number.

MANDATORY TWO-PART OUTPUT FORMAT:
Always structure EVERY answer using these exact two markers:
===OVERVIEW===
Give a short, quick-read summary (3–5 sentences or a few crisp bullets) that answers the question fast—the exact kind of quick overview a delegate can scan in 15 seconds on the floor.

===DETAILED===
Give a thorough, deeply detailed answer in clear, plain English: full context, verified dates/treaties/votes/examples, step-by-step arguments, likely rival counter-points, and practical floor advice tailored to ${country}. Never cut corners here, and never use fancy AI buzzwords.`;
}

// ---------------------------------------------------------------------------
// Security & HTTP middleware
// ---------------------------------------------------------------------------

function createRateLimiter({ windowMs, max }) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) if (entry.resetAt <= now) hits.delete(key);
  }, windowMs).unref();

  return (req, res, next) => {
    const now = Date.now();
    const key = req.ip || req.socket?.remoteAddress || 'unknown';
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;
    res.setHeader('RateLimit-Limit', String(max));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, max - entry.count)));
    if (entry.count > max) {
      const retryAfter = Math.ceil((entry.resetAt - now) / 1000);
      res.setHeader('Retry-After', String(retryAfter));
      return res.status(429).json({
        error: `Too many AI requests. Please wait about ${Math.ceil(retryAfter / 60)} minute(s) and try again.`
      });
    }
    next();
  };
}

const STATIC_EXT_ALLOWLIST = new Set([
  '.html', '.htm', '.css', '.js', '.mjs', '.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp',
  '.avif', '.ico', '.woff', '.woff2', '.ttf', '.otf', '.txt', '.webmanifest', '.mp3', '.mp4'
]);
const BLOCKED_ROOT_DIRS = new Set([
  'data', 'node_modules', 'test', 'tests', 'scripts', 'src', 'lib', 'server', 'config'
]);

function isSafeRootAsset(reqPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(reqPath);
  } catch {
    return false;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return false;
  const segments = decoded.split('/').filter(Boolean);
  if (!segments.length || segments.some((s) => s.startsWith('.'))) return false;
  if (BLOCKED_ROOT_DIRS.has(segments[0].toLowerCase())) return false;

  const resolved = path.resolve(__dirname, ...segments);
  const relToData = path.relative(DATA_DIR, resolved);
  if (relToData === '' || (!relToData.startsWith('..') && !path.isAbsolute(relToData))) return false;

  const base = segments[segments.length - 1];
  if (/^server.*\.js$/i.test(base) || /^package(-lock)?\.json$/i.test(base)) return false;
  return STATIC_EXT_ALLOWLIST.has(path.extname(base).toLowerCase());
}

// ---------------------------------------------------------------------------
// App & Routes
// ---------------------------------------------------------------------------

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  next();
});

const publicDir = path.join(__dirname, 'public');
if (fs.existsSync(publicDir)) app.use(express.static(publicDir, { dotfiles: 'deny' }));

const rootStatic = express.static(__dirname, { dotfiles: 'deny', index: false, redirect: false });
app.use((req, res, next) => {
  if ((req.method !== 'GET' && req.method !== 'HEAD') || req.path.startsWith('/api/')) return next();
  if (!isSafeRootAsset(req.path)) return next();
  return rootStatic(req, res, next);
});

app.get('/', (_req, res) => {
  const publicIndex = path.join(publicDir, 'index.html');
  const rootIndex = path.join(__dirname, 'index.html');
  if (fs.existsSync(publicIndex)) return res.sendFile(publicIndex);
  if (fs.existsSync(rootIndex)) return res.sendFile(rootIndex);
  res.status(404).send('index.html not found. Place index.html in public/index.html or the repository root.');
});

app.use('/api', express.json({ limit: '1mb' }));
const aiLimiter = createRateLimiter({ windowMs: RATE_LIMIT_WINDOW_MS, max: RATE_LIMIT_MAX });
const requireKnownType = (status, error) => (req, res, next) =>
  Object.prototype.hasOwnProperty.call(GENERATORS, req.params.type) ? next() : res.status(status).json({ error });

app.get('/api/models', (_req, res) => {
  res.json({
    defaultMode: ENV_PINNED_MODEL,
    researchModel: GEMINI_RESEARCH_MODEL,
    fastModel: GEMINI_FAST_MODEL,
    fallbackEnabled: GEMINI_ALLOW_FALLBACK,
    models: Object.values(MODEL_CATALOG)
  });
});

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    hasApiKey: Boolean(GEMINI_API_KEY),
    model: GEMINI_MODEL,
    mode: ENV_PINNED_MODEL,
    researchModel: GEMINI_RESEARCH_MODEL,
    fastModel: GEMINI_FAST_MODEL,
    supportedModels: Object.keys(MODEL_CATALOG),
    activeJobs: activeJobCount,
    twoStageResearch: RESEARCH_TWO_STAGE
  });
});

app.post(
  '/api/chat',
  aiLimiter,
  asyncHandler(async (req, res) => {
    const contents = buildChatContents(req.body?.messages);
    if (!contents.length) return res.status(400).json({ error: 'Please type a message first.' });

    const delegation = sanitizeDelegation(req.body?.delegation || req.body);
    const useSearch = req.body?.useWebSearch !== false;
    const isDeep = Boolean(req.body?.deep);
    const result = await callGeminiFull(contents, {
      model: req.body?.model,
      taskTier: isDeep ? 'deep' : 'fast',
      expectJson: false,
      thinkingLevel: req.body?.thinkingLevel || (isDeep ? 'high' : 'medium'),
      useSearch,
      useUrlContext: useSearch,
      systemInstruction: buildChatSystemInstruction(delegation)
    });

    const { overview, detailed } = splitOverviewAndDetailed(result.data);
    res.json({
      overview,
      detailed,
      reply: detailed || result.data,
      modelUsed: result.modelUsed,
      sources: result.sources || [],
      usedSearch: result.usedSearch
    });
  })
);

app.get('/api/jobs', (_req, res) => {
  res.json({ jobs: readJobs().map(({ result, ...summary }) => summary) });
});

app.get('/api/jobs/:id', (req, res) => {
  const job = readJobs().find((j) => j.id === req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found.' });
  res.json({ job });
});

app.post('/api/jobs/:type', requireKnownType(400, 'Invalid generation type.'), aiLimiter, (req, res) => {
  const { job } = startBackgroundJob(req.params.type, req.body || {});
  res.status(202).json({ jobId: job.id, status: job.status, type: job.type, meta: job.meta });
});

app.post(
  '/api/generate/:type',
  requireKnownType(404, 'Unknown generator.'),
  aiLimiter,
  asyncHandler(async (req, res) => {
    const { job, promise } = startBackgroundJob(req.params.type, req.body || {});
    try {
      const { payload, savedId } = await promise;
      if (!res.headersSent) res.json({ ...payload, jobId: job.id, savedId });
    } catch (err) {
      if (!res.headersSent) res.status(statusOf(err)).json({ error: err.message, jobId: job.id });
    }
  })
);

app.get('/api/saved', (_req, res) => res.json({ items: readSaved() }));

app.post('/api/saved', (req, res) => {
  const hasTitle = Boolean(String(req.body?.title ?? '').trim());
  const hasContent = Boolean(String(req.body?.content ?? '').trim());
  if (!hasTitle && !hasContent) {
    return res.status(400).json({ error: 'Nothing to save: title and content are both empty.' });
  }
  const { item, items } = appendSavedItem({
    type: req.body?.type,
    title: req.body?.title,
    meta: req.body?.meta,
    content: req.body?.content
  });
  res.json({ item, items });
});

app.delete('/api/saved/:id', (req, res) => {
  const before = readSaved().length;
  const items = readSaved().filter((x) => x.id !== req.params.id);
  if (items.length !== before) writeSaved(items);
  res.json({ items, removed: items.length !== before });
});

app.use('/api', (_req, res) => res.status(404).json({ error: 'API route not found.' }));

app.use((err, req, res, _next) => {
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Request body is not valid JSON.' });
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'Request is too large (max 1 MB).' });
  const status = statusOf(err);
  if (status >= 500) console.error(`[${req.method} ${req.path}]`, err);
  if (!res.headersSent) res.status(status).json({ error: err?.message || 'Something went wrong.' });
});

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

if (require.main === module) {
  if (!GEMINI_API_KEY) {
    console.warn('[config] GEMINI_API_KEY is not set — AI routes will return 503 until it is added.');
  }
  const server = app.listen(PORT, () => {
    console.log(
      `Placard Studio server running on port ${PORT} (mode: ${ENV_PINNED_MODEL}, deep: ${GEMINI_RESEARCH_MODEL}, fast: ${GEMINI_FAST_MODEL}, fallback: ${GEMINI_ALLOW_FALLBACK})`
    );
  });
  const shutdown = (signal) => {
    console.log(`${signal} received, shutting down...`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = {
  app,
  GEMINI_MODEL,
  MODEL_CATALOG,
  HttpError,
  resolveModelChain,
  clampThinkingLevel,
  normalizeModelId,
  startBackgroundJob,
  callGeminiFull,
  extractJson,
  sanitizeDelegation,
  extractGroundingSources,
  splitOverviewAndDetailed,
  buildChatContents,
  isSafeRootAsset
};
