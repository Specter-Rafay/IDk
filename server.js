require('dotenv').config();
const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';

const DATA_DIR = path.join(__dirname, 'data');
const SAVED_FILE = path.join(DATA_DIR, 'saved.json');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(SAVED_FILE)) fs.writeFileSync(SAVED_FILE, JSON.stringify([], null, 2));

app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

function readSaved() {
  try {
    return JSON.parse(fs.readFileSync(SAVED_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function writeSaved(items) {
  fs.writeFileSync(SAVED_FILE, JSON.stringify(items, null, 2));
}

async function callGemini(prompt, expectJson = false) {
  if (!GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY is not set. Add it to your environment variables or .env file.');
  }
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
  const body = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.7,
      ...(expectJson ? { responseMimeType: 'application/json' } : {})
    }
  };
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const data = await resp.json();
  if (!resp.ok) {
    const msg = data?.error?.message || `Gemini API HTTP ${resp.status}`;
    throw new Error(msg);
  }
  const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('\n').trim();
  if (!text) throw new Error('Empty response from Gemini API.');
  if (expectJson) {
    const cleaned = text.replace(/^```json\s*/i, '').replace(/```$/, '').trim();
    return JSON.parse(cleaned);
  }
  return text;
}

const SLOT_WORDS = {
  30: '65 to 75 words',
  45: '95 to 110 words',
  60: '130 to 145 words',
  90: '195 to 215 words',
  120: '260 to 285 words'
};

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, hasApiKey: Boolean(GEMINI_API_KEY), model: GEMINI_MODEL });
});

// 1. Mod Topics (18 sequenced: 6 Causes, 6 Problems, 6 Solutions)
app.post('/api/generate/mod-topics', async (req, res) => {
  try {
    const { country, committee, agenda } = req.body;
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
    res.json({ topics });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. Speech Drafts (GSL or Mod with exact speaking time + tone)
app.post('/api/generate/speech', async (req, res) => {
  try {
    const { country, committee, agenda, speechType = 'Mod', topic = '', seconds = 60, tone = 'Diplomatic' } = req.body;
    const wordTarget = SLOT_WORDS[Number(seconds)] || '130 to 145 words';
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

// 3. Solution Frameworks (Acronym or Comprehensive)
app.post('/api/generate/solutions', async (req, res) => {
  try {
    const { country, committee, agenda, mode = 'acronym' } = req.body;
    const prompt = `You are an MUN policy strategist for ${country} in ${committee} on "${agenda}".
Mode: ${mode === 'acronym' ? 'Memorable 4-to-6 letter Acronym Framework' : 'Comprehensive 4-Pillar Non-Acronym Policy Framework'}.

Return ONLY valid JSON with keys:
- "name": framework title
- "tagline": 1-sentence summary
- "mandateCheck": 1-2 sentences verifying every proposal fits ${committee}'s real UN legal mandate
- "redLineCheck": 1-2 sentences verifying alignment with ${country}'s real foreign policy red lines
- "items": array of objects with keys "badge" (single letter for acronym, or "01"/"02" for pillars), "title", "detail" (2 concrete sentences).`;
    const framework = await callGemini(prompt, true);
    res.json({ framework });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 4. Rebuttal Research, POIs & Right of Reply
app.post('/api/generate/rebuttal', async (req, res) => {
  try {
    const { country, committee, agenda, targetCountry } = req.body;
    const prompt = `You are preparing an MUN rebuttal dossier for ${country} in ${committee} on "${agenda}" targeting ${targetCountry}.
Return ONLY valid JSON with keys:
- "target": "${targetCountry}"
- "role": short description of ${targetCountry}'s role in committee
- "record": 2-3 sentences summarizing ${targetCountry}'s real stance, voting record, and vulnerabilities on this agenda
- "pois": array of 4 sharp, single-sentence Points of Information (each under 20 words)
- "rightOfReply": a 35-second (70-85 word) formal diplomatic Right-of-Reply draft from ${country}.`;
    const dossier = await callGemini(prompt, true);
    res.json({ dossier });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 5. Harvard MUN Paperwork (Working Paper or Draft Resolution)
app.post('/api/generate/paperwork', async (req, res) => {
  try {
    const { country, committee, agenda, docType = 'Draft Resolution', notes = '' } = req.body;
    const prompt = `Draft a formal Harvard MUN ${docType} led by ${country} in ${committee} on "${agenda}".
${notes ? `Incorporate these saved ideas/frameworks:\n${notes}\n` : ''}
Return ONLY valid JSON with keys:
- "docType": "${docType}"
- "sponsors": comma-separated plausible allied sponsors starting with ${country}
- "signatories": comma-separated plausible signatories
- "preamb": array of 4 objects { "verb": "Italicized preambulatory phrase", "text": "clause without trailing comma" }
- "operative": array of 5 objects { "verb": "Action verb", "text": "concrete operative clause within ${committee}'s mandate without trailing punctuation" }`;
    const paperwork = await callGemini(prompt, true);
    res.json({ paperwork });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 6. Saved Folder CRUD
app.get('/api/saved', (_req, res) => {
  res.json({ items: readSaved() });
});

app.post('/api/saved', (req, res) => {
  const items = readSaved();
  const item = {
    id: 'sf-' + Date.now(),
    createdAt: new Date().toISOString(),
    type: req.body.type || 'Note',
    title: req.body.title || 'Untitled',
    meta: req.body.meta || '',
    content: req.body.content || ''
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
  console.log(`Placard Studio server running on http://localhost:${PORT}`);
});
