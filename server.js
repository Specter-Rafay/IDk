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

const DATA_DIR = path.join(__dirname, 'data');
const SAVED_FILE = path.join(DATA_DIR, 'saved.json');
const JOBS_FILE = path.join(DATA_DIR, 'jobs.json');
const MAX_SAVED = 200;
const MAX_JOBS = 50;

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
  const blocked = /^\/(data(\/|$)|server\.js$\vert{}package(-lock)?\.json$|\.)/i;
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

async function requestModel(model, prompt, expectJson) {
  const url = `${GEMINI_API_BASE}/${encodeURIComponent(
    model
  )}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

  const generationConfig = {
    temperature: 0.7,
    ...(expectJson ? { responseMimeType: 'application/json' } : {})
  };

  if (/^gemini-4/i.test(model)) {
    generationConfig.thinkingConfig = { thinkingLevel: 'low' };
  }

  const body = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig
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

  const text = (data?.candidates?.[0]?.content?.parts || [])
    .filter((p) => !p.thought && typeof p.text === 'string')
    .map((p) => p.text)
    .join('\n')
    .trim();

  if (!text) {
    throw new Error('Empty response from Gemini API.');
  }

  return expectJson ? extractJson(text) : text;
}

async function callGemini(prompt, expectJson = false) {
  if (!GEMINI_API_KEY) {
    throw new Error(
      'GEMINI_API_KEY is missing. Add it in Render -> Environment Variables and redeploy.'
    );
  }

  const tried = new Set();
  const errors = [];

  for (const model of MODEL_CANDIDATES) {
    tried.add(model);
    try {
      return await requestModel(model, prompt, expectJson);
    } catch (err) {
      if (String(err.message || '').startsWith('API Key Error:')) throw err;
      errors.push(`${model}: ${err.message}`);
    }
  }

  const discovered = (await discoverGenerateContentModels()).filter((m) => !tried.has(m));
  for (const model of discovered.slice(0, 3)) {
    try {
      return await requestModel(model, prompt, expectJson);
    } catch (err) {
      if (String(err.message || '').startsWith('API Key Error:')) throw err;
      errors.push(`${model}: ${err.message}`);
    }
  }

  throw new Error(errors[0] || 'Failed to generate content from Gemini API.');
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

function formatModTopicsForSave(topics) {
  return topics
    .map((t, i) => `${i + 1}. [${t.phase || 'Topic'}] ${t.title || ''} (${t.timing || ''})\n${t.angle || ''}`)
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
    `Sponsors: ${p.sponsors}`,
    p.signatories ? `Signatories: ${p.signatories}` : '',
    preamb ? `Preambulatory Clauses:\n${preamb}` : '',
    operative ? `Operative Clauses:\n${operative}` : ''
  ]
    .filter(Boolean)
    .join('\n\n');
}

const GENERATORS = {
  'mod-topics': async (body) => {
    const { country, committee, agenda } = sanitizeDelegation(body);
    const prompt = `You are an expert Model United Nations (MUN) coach.
Delegation: ${country}
Committee: ${committee}
Agenda: ${agenda}

Generate exactly 18 moderated caucus topics ordered strictly in 3 phases:
- 6 with phase "Cause" (root drivers and historical context)
- 6 with phase "Problem" (active crises, humanitarian/economic impacts, institutional gaps)
- 6 with phase "Solution" (actionable mechanisms within ${committee}'s real UN mandate)

Return ONLY a JSON array of 18 objects with keys:
"phase" ("Cause" | "Problem" | "Solution"), "title" (concise topic name), "timing" (e.g. "10m / 60s"), "angle" (1-2 sentences on how ${country} should frame this topic).`;

    const raw = await callGemini(prompt, true);
    const topics = Array.isArray(raw) ? raw : [];
    return {
      payload: { topics },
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

    const prompt = `You are an award-winning MUN delegate representing ${country} in ${committee}.
Agenda: ${agenda}
Speech Type: ${speechType}${topic ? `\nSpecific Caucus Topic: ${topic}` : ''}
Target Speaking Time: ${seconds} seconds (MUST be strictly ${wordTarget})
Tone: ${tone} (Diplomatic = bridge-building & formal; Assertive = firm, direct & red-line driven; Persuasive = vivid hook & coalition-rallying)

Write a single, speakable MUN speech starting with "Honourable Chair, distinguished delegates,".
Open with a punchy, memorable hook backed by a real fact or treaty relevant to ${agenda} (do not invent fake UN resolution numbers). State ${country}'s real foreign policy stance, present one concrete proposal within ${committee}'s legal powers, and close cleanly. Output ONLY the speech text (no markdown headers, no notes).`;

    const speech = await callGemini(prompt, false);
    return {
      payload: { speech },
      saved: {
        type: `${speechType} Speech`,
        title: topic ? `${speechType}: ${topic}` : `${speechType} Speech (${seconds}s, ${tone})`,
        meta: `${country} • ${committee} • ${seconds}s • ${tone}`,
        content: speech
      }
    };
  },

  solutions: async (body) => {
    const { country, committee, agenda } = sanitizeDelegation(body);
    const mode = body?.mode === 'comprehensive' ? 'comprehensive' : 'acronym';

    const prompt = `You are an MUN policy strategist for ${country} in ${committee} on "${agenda}".
Mode: ${
      mode === 'acronym'
        ? 'Memorable 4-to-6 letter Acronym Framework'
        : 'Comprehensive 4-Pillar Non-Acronym Policy Framework'
    }.

Return ONLY valid JSON with keys:
- "name": framework title
- "tagline": 1-sentence summary
- "mandateCheck": 1-2 sentences verifying every proposal fits ${committee}'s real UN legal mandate
- "redLineCheck": 1-2 sentences verifying alignment with ${country}'s real foreign policy red lines
- "items": array of objects with keys "badge" (single letter for acronym, or "01"/"02" for pillars), "title", "detail" (2 concrete sentences).`;

    const raw = await callGemini(prompt, true);
    const framework = {
      name: raw?.name || 'Solution Framework',
      tagline: raw?.tagline || '',
      mandateCheck: raw?.mandateCheck || '',
      redLineCheck: raw?.redLineCheck || '',
      items: Array.isArray(raw?.items) ? raw.items : []
    };
    return {
      payload: { framework },
      saved: {
        type: 'Solution Framework',
        title: framework.name,
        meta: `${country} • ${committee} • ${mode}`,
        content: formatFrameworkForSave(framework)
      }
    };
  },

  rebuttal: async (body) => {
    const { country, committee, agenda } = sanitizeDelegation(body);
    const targetCountry = sanitizeText(body?.targetCountry, 'United States', 100);

    const prompt = `You are preparing an MUN rebuttal dossier for ${country} in ${committee} on "${agenda}" targeting ${targetCountry}.
Return ONLY valid JSON with keys:
- "target": "${targetCountry}"
- "role": short description of ${targetCountry}'s role in committee
- "record": 2-3 sentences summarizing ${targetCountry}'s real stance, voting record, and vulnerabilities on this agenda
- "pois": array of 4 sharp, single-sentence Points of Information (each under 20 words)
- "rightOfReply": a 35-second (70-85 word) formal diplomatic Right-of-Reply draft from ${country}.`;

    const raw = await callGemini(prompt, true);
    const dossier = {
      target: raw?.target || targetCountry,
      role: raw?.role || 'Committee Delegation',
      record: raw?.record || '',
      pois: Array.isArray(raw?.pois) ? raw.pois : [],
      rightOfReply: raw?.rightOfReply || ''
    };
    return {
      payload: { dossier },
      saved: {
        type: 'Rebuttal Dossier',
        title: `Rebuttal vs ${dossier.target}`,
        meta: `${country} • ${committee}`,
        content: formatDossierForSave(dossier)
      }
    };
  },

  paperwork: async (body) => {
    const { country, committee, agenda } = sanitizeDelegation(body);
    const docType = body?.docType === 'Working Paper' ? 'Working Paper' : 'Draft Resolution';
    const notes = sanitizeText(body?.notes, '', 4000);

    const prompt = `Draft a formal Harvard MUN ${docType} led by ${country} in ${committee} on "${agenda}".
${notes ? `Incorporate these saved ideas/frameworks:\n${notes}\n` : ''}
Return ONLY valid JSON with keys:
- "docType": "${docType}"
- "sponsors": comma-separated plausible allied sponsors starting with ${country}
- "signatories": comma-separated plausible signatories
- "preamb": array of 4 objects { "verb": "Italicized preambulatory phrase", "text": "clause without trailing comma" }
- "operative": array of 5 objects { "verb": "Action verb", "text": "concrete operative clause within ${committee}'s mandate without trailing punctuation" }`;

    const raw = await callGemini(prompt, true);
    const paperwork = {
      docType: raw?.docType || docType,
      sponsors: raw?.sponsors || country,
      signatories: raw?.signatories || '',
      preamb: Array.isArray(raw?.preamb) ? raw.preamb : [],
      operative: Array.isArray(raw?.operative) ? raw.operative : []
    };
    return {
      payload: { paperwork },
      saved: {
        type: paperwork.docType,
        title: `${paperwork.docType} — ${country}`,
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

  const job = upsertJob({
    id: `job-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    type,
    status: 'running',
    createdAt: new Date().toISOString(),
    completedAt: null,
    savedId: null,
    result: null,
    error: null
  });

  // Detached promise: keeps running and auto-saves even if the browser tab closes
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

  // Prevent unhandled rejection if the client disconnected before completion
  promise.catch(() => {});

  return { job, promise };
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, hasApiKey: Boolean(GEMINI_API_KEY), models: MODEL_CANDIDATES });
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
  res.status(202).json({ jobId: job.id, status: job.status });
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

module.exports = { app, startBackgroundJob, extractJson, sanitizeDelegation };
