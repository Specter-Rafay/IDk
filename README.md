# Placard Studio — Free Full-Stack MUN Prep App

A complete, self-hosted alternative to Placardly with a Node.js + Express backend, live Google Gemini API generation, and a mobile-first UI for all 6 MUN prep tools:

1. **Mod Topics** — 18 sequenced topics (6 Causes, 6 Problems, 6 Solutions)
2. **Speech Studio (GSL & Mod)** — `30 sec`, `45 sec`, `1 min`, `1:30 min`, `2 min` slots + `Diplomatic`, `Assertive`, `Persuasive` tones + live word/time badges + one-click Regenerate
3. **Solution Frameworks** — Acronym or Comprehensive frameworks checked against committee mandate and country red lines
4. **Rebuttals & POIs** — Opponent record, 4 sharp POIs (<20 words), and a 35-second Right-of-Reply draft
5. **Harvard MUN Paperwork** — Working Papers & Draft Resolutions built from your saved items
6. **Saved Folder** — Persisted on the backend (`data/saved.json`) with export/print support

## Deploy Free in 2 Minutes on Render (Works from iPad/Phone!)

1. Create a free account on [GitHub](https://github.com) and upload the contents of this folder to a new repository.
2. Create a free account on [Render](https://render.com) (using Sign in with Google or GitHub).
3. Click **New + → Web Service** and connect your GitHub repo.
4. Set:
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Instance Type:** `Free`
5. Under **Environment Variables**, add:
   - Key: `GEMINI_API_KEY`
   - Value: *(paste a fresh free API key from https://aistudio.google.com/apikey)*
6. Click **Create Web Service**. Your live HTTPS URL will be ready in ~1 minute!

## Run Locally

```bash
cp .env.example .env
# Edit .env and paste your GEMINI_API_KEY
npm install
npm start
# Open http://localhost:3000
```
