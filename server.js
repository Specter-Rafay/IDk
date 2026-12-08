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

const RESEARCH_SYSTEM_INSTRUCTION = `You are a senior United Nations legal researcher, foreign-policy analyst, and Best-Delegate Harvard MUN coach.

NON-NEGOTIABLE RESEARCH STANDARDS:
1. Factual rigor: Cite ONLY real, verifiable treaties, specific treaty articles, UN Charter chapters, real UN organs/agencies (e.g., UNCLOS, IMO, IAEA, UNCTAD, UNODC, ICJ, WTO), and documented geopolitical realities. NEVER invent fake UN resolution numbers, fake treaty articles, fake dates, or fabricated statistics. If you are not 100% certain of an exact number or resolution code, cite the exact treaty provision or verified qualitative fact instead.
2. Committee mandate accuracy: Respect the real legal powers of the committee. Only UNSC can invoke Chapter VII binding measures, sanctions, or peacekeeping mandates; UNGA committees (DISEC, SOCHUM, SPECPOL, ECOFIN, Legal), ECOSOC, and UNHRC can only recommend, urge, establish working groups, or request Secretary-General reports.
3. Authentic foreign policy: Represent the assigned country's real diplomatic posture, strategic dependencies, treaty ratification status, regional alliances, and non-negotiable red lines—never generic Western-centric or textbook platitudes.
4. Operational specificity: Every policy proposal must name a concrete mechanism, implementing body, verification or reporting loop, and safeguard against sovereignty overreach. Avoid empty filler like "raise awareness" or "encourage dialogue."
5. Crisp diplomatic prose: Write with precision, concrete nouns, and speakable cadence ready for committee floor delivery.`;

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

async function requestModel(model, prompt, options = {}) {
  const { expectJson = false, temperature = 0.5, thinkingLevel = 'low' } = options;
  const url = `${GEMINI_API_BASE}/${encodeURIComponent(
    model
  )}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

  const generationConfig = {
    temperature,
    ...(expectJson ? { responseMimeType: 'application/json' } : {})
  };

  if (/^gemini-4/i.test(model)) {
    generationConfig.thinkingConfig = { thinkingLevel };
  }

  const body = {
    systemInstruction: { parts: [{ text: RESEARCH_SYSTEM_INSTRUCTION }] },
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

async function callGemini(prompt, options = {}) {
  const opts = typeof options === 'boolean' ? { expectJson: options } : options;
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
      return await requestModel(model, prompt, opts);
    } catch (err) {
      if (String(err.message || '').startsWith('API Key Error:')) throw err;
      errors.push(`${model}: ${err.message}`);
    }
  }

  const discovered = (await discoverGenerateContentModels()).filter((m) => !tried.has(m));
  for (const model of discovered.slice(0, 3)) {
    try {
      return await requestModel(model, prompt, opts);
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

const GENERATORS = {
  'mod-topics': async (body) => {
    const { country, committee, agenda } = sanitizeDelegation(body);
    const prompt = `Build an authoritative 18-topic Moderated Caucus roadmap for:
- Delegation: ${country}
- Committee: ${committee}
- Agenda: ${agenda}

Order the 18 topics strictly across 5 analytical phases with zero overlap or generic filler:
- 4 with phase "Causes" (legal ambiguities, competing territorial/treaty interpretations, structural geopolitical drivers)
- 3 with phase "Problems" (active flashpoints, miscalculation risks, missing crisis-communication or verification mechanisms)
- 3 with phase "Effects" (quantifiable economic, energy-supply, insurance/shipping, or humanitarian spillovers, especially relevant to ${country} and developing states)
- 3 with phase "Past Action" (specific real treaties, UN Charter instruments, IMO/UN/regional frameworks and exactly where enforcement broke down)
- 5 with phase "Solutions" (concrete, legally sound mechanisms strictly inside ${committee}'s real mandate)

Return ONLY a JSON array of 18 objects with keys:
- "phase": "Causes" | "Problems" | "Effects" | "Past Action" | "Solutions"
- "title": sharp, motion-ready moderated caucus title (8–16 words)
- "timing": e.g. "10m / 60s" or "9m / 45s"
- "angle": 2 research-dense sentences naming the exact treaty/legal principle or empirical risk speeches should examine, and how ${country} should frame it to advance its national interest.`;

    const raw = await callGemini(prompt, {
      expectJson: true,
      temperature: 0.45,
      thinkingLevel: 'low'
    });
    const topics = (Array.isArray(raw) ? raw : []).map((t) => ({
      phase: normalizePhase(t?.phase),
      title: String(t?.title || 'Untitled Topic').trim(),
      timing: String(t?.timing || '10m / 60s').trim(),
      angle: String(t?.angle || '').trim()
    }));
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
    const isGsl = speechType.toUpperCase() === 'GSL';

    const prompt = `Draft a Best-Delegate-caliber MUN speech for ${country} in ${committee}.
Agenda: ${agenda}
Speech Type: ${isGsl ? "General Speakers' List (GSL) Opening Statement" : 'Moderated Caucus Speech'}${
      topic ? `\nSpecific Caucus Topic: ${topic}` : ''
    }
Target Speaking Time: ${seconds} seconds (MUST stay strictly within ${wordTarget})
Tone: ${tone} (Diplomatic = bridge-building, legalistic, measured; Assertive = firm, red-line driven, calling out unilateralism; Persuasive = vivid real-world hook, coalition-rallying)

REQUIRED STRUCTURE (4–5 crisp paragraphs separated by blank lines):
1. Salutation: "Honourable Chair, distinguished delegates."
2. Evidence Hook: Open with one concrete, verifiable statistic, geographic/economic reality, or treaty article naming its real source (e.g., UNCLOS Article 38, US EIA, UNCTAD, IMO, UN Charter Chapter VI). Never invent fake numbers or resolution codes.
3. Causal Analysis & National Stake: Explain the underlying legal or strategic mechanism and link it directly to ${country}'s real national interest (economic, energy, security, or diplomatic).
4. Policy Position & Red Line: State ${country}'s authentic foreign-policy stance and non-negotiable red line.
5. Actionable Proposal & Close: Put forward one concrete, mandate-compliant priority for ${committee}, and ${
      isGsl ? 'close by formally yielding your remaining time to the Chair.' : 'close with a decisive final line.'
    }

Output ONLY the speakable speech text—no headings, no stage directions, no markdown.`;

    const speech = await callGemini(prompt, {
      expectJson: false,
      temperature: 0.6,
      thinkingLevel: 'low'
    });
    return {
      payload: {
        speech,
        speechType,
        topic,
        seconds,
        tone,
        topicIndex: typeof body?.topicIndex === 'number' ? body.topicIndex : null
      },
      saved: {
        type: isGsl ? 'GSL' : 'Speech',
        title: topic ? topic : `${isGsl ? 'GSL Opening' : 'Mod Speech'} (${seconds}s, ${tone})`,
        meta: `${seconds}s • ${tone} • ${country} • ${committee}`,
        content: speech
      }
    };
  },

  solutions: async (body) => {
    const { country, committee, agenda } = sanitizeDelegation(body);
    const mode = body?.mode === 'comprehensive' ? 'comprehensive' : 'acronym';
    const rawPillars = Number(body?.pillars);
    const pillars = [3, 4, 5, 6].includes(rawPillars) ? rawPillars : 5;
    const focus = sanitizeText(body?.focus, 'Whole agenda', 250);

    const prompt = `Design a deeply researched, committee-defensible MUN solution architecture for ${country} in ${committee} on "${agenda}".
Mode: ${
      mode === 'acronym'
        ? `Memorable ${pillars}-letter Acronym Framework (exactly ${pillars} pillars whose first letters spell a real, diplomatic acronym)`
        : `Comprehensive ${pillars}-Pillar Non-Acronym Policy Framework (exactly ${pillars} pillars numbered 01 to 0${pillars})`
    }
Focus area: ${focus}

QUALITY BAR FOR EVERY PILLAR:
- Name a concrete operational mechanism (e.g., maritime deconfliction hotline, AIS transponders, joint verification cell, insurance risk pool, UNSG reporting window).
- Name the real implementing UN/regional body (e.g., IMO, UNSC subsidiary body, GCC, IORA, UNCTAD, IAEA) and how compliance/funding works without violating sovereignty.
- Cite real legal basis where relevant (UN Charter articles, UNCLOS, SOLAS, etc.).

Return ONLY valid JSON with keys:
- "name": framework title (include the acronym if acronym mode)
- "tagline": 1 crisp sentence explaining the strategic logic
- "mandateCheck": 2 sentences verifying every pillar fits ${committee}'s exact UN Charter / legal authority (distinguishing binding vs. recommendatory powers)
- "redLineCheck": 2 sentences verifying full alignment with ${country}'s real foreign-policy red lines and regional balance
- "items": array of exactly ${pillars} objects with keys "badge" (single uppercase letter for acronym, or "01".."0${pillars}" for comprehensive), "title" (concise pillar title), "detail" (2–3 concrete sentences specifying mechanism, implementing body, and verification/safeguard).`;

    const raw = await callGemini(prompt, {
      expectJson: true,
      temperature: 0.45,
      thinkingLevel: 'medium'
    });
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

    const prompt = `Prepare a rigorous MUN opposition-research and rebuttal dossier for ${country} in ${committee} on "${agenda}", targeting ${targetCountry}.

RESEARCH REQUIREMENTS:
- Ground the dossier in ${targetCountry}'s real, documented foreign-policy record, treaty ratification status (e.g., whether it ratified UNCLOS or key conventions), real UN voting patterns, military/sanctions posture, and strategic contradictions on this agenda.
- Every Point of Information (POI) must be a razor-sharp single question (strictly under 20 words) that exposes a concrete contradiction or forces an uncomfortable commitment—never generic questions.
- The Right of Reply must be a calm, surgical, 35-second (70–85 word) diplomatic rebuttal from ${country} that turns ${targetCountry}'s likely attack back onto international law and multilateralism.

Return ONLY valid JSON with keys:
- "target": "${targetCountry}"
- "role": concise label of ${targetCountry}'s committee/geopolitical role (e.g., "P5 Member • Maritime Coalition Lead")
- "record": 3–4 dense sentences detailing ${targetCountry}'s documented stance, treaty/voting record, and top 2 rhetorical vulnerabilities
- "pois": array of 4 sharp, single-sentence Points of Information (each under 20 words)
- "rightOfReply": a 35-second (70–85 word) formal diplomatic Right-of-Reply draft from ${country}.`;

    const raw = await callGemini(prompt, {
      expectJson: true,
      temperature: 0.4,
      thinkingLevel: 'medium'
    });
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

    const prompt = `Draft an award-winning Harvard MUN ${docType} (Number ${docNumber}) led by ${mainSubmitters} in ${committee} on "${agenda}".
${otherSignatories ? `Preferred signatories: ${otherSignatories}\n` : ''}${
      notes ? `Incorporate and synthesize these saved speeches/frameworks from the delegate's prep:\n${notes}\n` : ''
    }
HARVARD MUN DRAFTING STANDARDS:
- Preambulatory clauses: 5 distinct, standard italicized phrases (e.g., "Reaffirming", "Guided by", "Deeply concerned by", "Recognizing", "Emphasizing") citing real legal instruments (UN Charter, UNCLOS, IMO conventions, verified principles)—never fake resolution numbers.
- Operative clauses: 6 concrete, numbered clauses with authoritative verbs strictly matching ${committee}'s real mandate (only UNSC may use "Decides" or binding Chapter VII language; other committees use "Calls upon", "Urges", "Recommends", "Requests", "Encourages"). Include specific implementing bodies, reporting timelines, verification mechanisms, and review/sunset clauses.

Return ONLY valid JSON with keys:
- "docType": "${docType}"
- "docNumber": "${docNumber}"
- "sponsors": comma-separated plausible allied sponsors starting with ${mainSubmitters}
- "signatories": comma-separated plausible signatories${otherSignatories ? ` including ${otherSignatories}` : ''}
- "preamb": array of 5 objects { "verb": "Preambulatory phrase", "text": "clause text without trailing comma" }
- "operative": array of 6 objects { "verb": "Operative action verb", "text": "detailed, actionable clause text without trailing semicolon or period" }`;

    const raw = await callGemini(prompt, {
      expectJson: true,
      temperature: 0.4,
      thinkingLevel: 'medium'
    });
    const paperwork = {
      docType: raw?.docType || docType,
      docNumber: raw?.docNumber || docNumber,
      sponsors: raw?.sponsors || mainSubmitters,
      signatories: raw?.signatories || otherSignatories,
      preamb: Array.isArray(raw?.preamb) ? raw.preamb : [],
      operative: Array.isArray(raw?.operative) ? raw.operative : []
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
    targetCountry: body?.targetCountry ? String(body.targetCountry).slice(0, 80) : null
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

module.exports = { app, startBackgroundJob, extractJson, sanitizeDelegation };
