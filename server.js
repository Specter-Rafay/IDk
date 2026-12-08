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
let memorySaved = [];

try {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(SAVED_FILE)) {
    fs.writeFileSync(SAVED_FILE, JSON.stringify([], null, 2));
  } else {
    memorySaved = JSON.parse(fs.readFileSync(SAVED_FILE, 'utf8'));
  }
} catch {
  memorySaved = [];
}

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
  try {
    const data = JSON.parse(fs.readFileSync(SAVED_FILE, 'utf8'));
    if (Array.isArray(data)) {
      memorySaved = data;
      return data;
    }
  } catch {}
  return memorySaved;
}

function writeSaved(items) {
  memorySaved = Array.isArray(items) ? items : [];
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(SAVED_FILE, JSON.stringify(memorySaved, null, 2));
  } catch {}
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

function sanitizeDelegation(body = {}) {
  return {
    country: String(body.country || 'Pakistan').trim(),
    committee: String(body.committee || 'United Nations Security Council (UNSC)').trim(),
    agenda: String(
      body.agenda ||
        'Preventing military escalations and safeguarding international maritime security in the Persian Gulf'
    ).trim()
  };
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, hasApiKey: Boolean(GEMINI_API_KEY), models: MODEL_CANDIDATES });
});

app.post('/api/generate/mod-topics', async (req, res) => {
  try {
    const { country, committee, agenda } = sanitizeDelegation(req.body);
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

    const topics = await callGemini(prompt, true);
    res.json({ topics: Array.isArray(topics) ? topics : [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/generate/speech', async (req, res) => {
  try {
    const { country, committee, agenda } = sanitizeDelegation(req.body);
    const speechType = String(req.body?.speechType || 'Mod').trim();
    const topic = String(req.body?.topic || '').trim();
    const seconds = Number(req.body?.seconds) || 60;
    const tone = String(req.body?.tone || 'Diplomatic').trim();
    const wordTarget = SLOT_WORDS[seconds] || '130 to 145 words';

    const prompt = `You are an award-winning MUN delegate representing ${country} in ${committee}.
Agenda: ${agenda}
Speech Type: ${speechType}${topic ? `\nSpecific Caucus Topic: ${topic}` : ''}
Target Speaking Time: ${seconds} seconds (MUST be strictly ${wordTarget})
Tone: ${tone} (Diplomatic = bridge-building & formal; Assertive = firm, direct & red-line driven; Persuasive = vivid hook & coalition-rallying)

Write a single, speakable MUN speech starting with "Honourable Chair, distinguished delegates,".
Open with a punchy, memorable hook backed by a real fact or treaty relevant to ${agenda} (do not invent fake UN resolution numbers). State ${country}'s real foreign policy stance, present one concrete proposal within ${committee}'s legal powers, and close cleanly. Output ONLY the speech text (no markdown headers, no notes).`;

    const speech = await callGemini(prompt, false);
    res.json({ speech });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/generate/solutions', async (req, res) => {
  try {
    const { country, committee, agenda } = sanitizeDelegation(req.body);
    const mode = req.body?.mode === 'comprehensive' ? 'comprehensive' : 'acronym';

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

    const framework = await callGemini(prompt, true);
    res.json({
      framework: {
        name: framework?.name || 'Solution Framework',
        tagline: framework?.tagline || '',
        mandateCheck: framework?.mandateCheck || '',
        redLineCheck: framework?.redLineCheck || '',
        items: Array.isArray(framework?.items) ? framework.items : []
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/generate/rebuttal', async (req, res) => {
  try {
    const { country, committee, agenda } = sanitizeDelegation(req.body);
    const targetCountry = String(req.body?.targetCountry || 'United States').trim();

    const prompt = `You are preparing an MUN rebuttal dossier for ${country} in ${committee} on "${agenda}" targeting ${targetCountry}.
Return ONLY valid JSON with keys:
- "target": "${targetCountry}"
- "role": short description of ${targetCountry}'s role in committee
- "record": 2-3 sentences summarizing ${targetCountry}'s real stance, voting record, and vulnerabilities on this agenda
- "pois": array of 4 sharp, single-sentence Points of Information (each under 20 words)
- "rightOfReply": a 35-second (70-85 word) formal diplomatic Right-of-Reply draft from ${country}.`;

    const dossier = await callGemini(prompt, true);
    res.json({
      dossier: {
        target: dossier?.target || targetCountry,
        role: dossier?.role || 'Committee Delegation',
        record: dossier?.record || '',
        pois: Array.isArray(dossier?.pois) ? dossier.pois : [],
        rightOfReply: dossier?.rightOfReply || ''
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/generate/paperwork', async (req, res) => {
  try {
    const { country, committee, agenda } = sanitizeDelegation(req.body);
    const docType = req.body?.docType === 'Working Paper' ? 'Working Paper' : 'Draft Resolution';
    const notes = String(req.body?.notes || '').trim();

    const prompt = `Draft a formal Harvard MUN ${docType} led by ${country} in ${committee} on "${agenda}".
${notes ? `Incorporate these saved ideas/frameworks:\n${notes}\n` : ''}
Return ONLY valid JSON with keys:
- "docType": "${docType}"
- "sponsors": comma-separated plausible allied sponsors starting with ${country}
- "signatories": comma-separated plausible signatories
- "preamb": array of 4 objects { "verb": "Italicized preambulatory phrase", "text": "clause without trailing comma" }
- "operative": array of 5 objects { "verb": "Action verb", "text": "concrete operative clause within ${committee}'s mandate without trailing punctuation" }`;

    const paperwork = await callGemini(prompt, true);
    res.json({
      paperwork: {
        docType: paperwork?.docType || docType,
        sponsors: paperwork?.sponsors || country,
        signatories: paperwork?.signatories || '',
        preamb: Array.isArray(paperwork?.preamb) ? paperwork.preamb : [],
        operative: Array.isArray(paperwork?.operative) ? paperwork.operative : []
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/saved', (_req, res) => {
  res.json({ items: readSaved() });
});

app.post('/api/saved', (req, res) => {
  const items = readSaved();
  const item = {
    id: `sf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    createdAt: new Date().toISOString(),
    type: String(req.body?.type || 'Note'),
    title: String(req.body?.title || 'Untitled'),
    meta: String(req.body?.meta || ''),
    content: String(req.body?.content || '')
  };
  items.unshift(item);
  writeSaved(items);
  res.json({ item, items });
});

app.delete('/api/saved/:id', (req, res) => {
  const items = readSaved().filter((x) => x.id !== req.params.id);
  writeSaved(items);
  res.json({ items });
});

app.listen(PORT, () => {
  console.log(`Placard Studio server running on port ${PORT}`);
});
