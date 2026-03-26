# 🤖 Intelligent Resume Assistant
### Agentic AI System for Hiring Intelligence
An AI-powered resume analysis API that parses PDF/text resumes into structured data and answers recruiter queries with strict guardrails — never fabricating information, always returning machine-readable JSON.

## ✨ Features

- 📄 **Resume Parsing** — Extracts name, skills, experience, and education from PDF or plain-text resumes
- 💬 **Chat Interface** — Answer open-ended recruiter queries like "Is this candidate suitable for a data engineer role?"
- 🔍 **Skill Matching** — Compare candidate skills against job requirements with a numeric match score
- 🧠 **Session Memory** — Maintains conversation context across multiple queries per session
- 🛡️ **Guardrails** — Never hallucinate; always states "Not mentioned in resume" when data is absent
- 📦 **Structured Output** — Every response follows a fixed JSON schema with confidence scores
- ⚡ **Fallback Engine** — Stays functional even when OpenAI is unavailable

---

## 🚀 Setup Instructions

### Prerequisites

- Node.js **18+**
- npm **9+**
- An active **OpenAI API key** with access to `gpt-4o-mini`

### 1. Clone the repository

```bash
git clone https://github.com/your-username/intelligent-resume-assistant.git
cd intelligent-resume-assistant
```

### 2. Install dependencies

```bash
npm install
```

This installs: `express`, `openai`, `multer`, `pdf-parse`, `dotenv`.

### 3. Configure environment variables

```bash
# macOS / Linux
cp .env.example .env

# Windows
copy .env.example .env
```

Open `.env` and set your real OpenAI key:

```env
OPENAI_API_KEY=sk-proj-<your-actual-key-here>
PORT=5000
```

> ⚠️ **Never commit `.env` to version control.** It is excluded via `.gitignore`.

### 4. Start the server

```bash
# Production
npm run start

# Development (auto-restart on changes — requires nodemon)
npm run dev
```

The server starts at **http://localhost:5000**

### 5. Test it

Open your browser at `http://localhost:5000` for the built-in chat UI, or use curl:

```bash
# Upload a resume
curl -X POST http://localhost:5000/api/upload-resume \
  -F "resumeFile=@sample_resume.txt"

# Query the assistant
curl -X POST http://localhost:5000/api/query \
  -H "Content-Type: application/json" \
  -d '{
    "resume": { "name": "Jane Doe", "skills": ["Python", "SQL"], "experience": [], "education": [] },
    "query": "What skills does the candidate have?",
    "sessionId": "session-001"
  }'
```

---

## 📡 API Reference

| Method | Route | Content-Type | Description |
|--------|-------|-------------|-------------|
| `GET` | `/` | — | Serves the built-in frontend chat UI |
| `POST` | `/api/upload-resume` | `multipart/form-data` | Parse a PDF or TXT resume into structured JSON |
| `POST` | `/api/skill-match` | `application/json` | Compare candidate skills vs. required skills |
| `POST` | `/api/query` | `application/json` | Answer a hiring question about a resume |

### `POST /api/upload-resume`

**Request:** `multipart/form-data` with field `resumeFile` (`.pdf` or `.txt`)

**Response:**
```json
{
  "name": "Jane Alexandra Doe",
  "skills": ["Python", "SQL", "Machine Learning", "React", "AWS"],
  "experience": [
    { "role": "Software Engineer", "company": "Acme Corp", "duration": "Jan 2021 - Present", "description": "Built customer dashboards using React and D3" }
  ],
  "education": [
    { "degree": "M.S. Data Science", "institution": "Tech Institute", "year": "2018" }
  ]
}
```

### `POST /api/skill-match`

**Request:**
```json
{
  "candidateSkills": ["Python", "SQL", "React"],
  "requiredSkills": ["Python", "Java", "SQL", "Docker"]
}
```

**Response:**
```json
{
  "score": 0.5,
  "matched": ["Python", "SQL"],
  "missing": ["Java", "Docker"]
}
```

### `POST /api/query`

**Request:**
```json
{
  "resume": { "...parsed resume object..." },
  "query": "Is this candidate suitable for a data engineer role?",
  "sessionId": "session-abc123"
}
```

**Response:** See [Response Format](#-response-format) below.

---

## 🏗️ Architecture Overview

The system is structured into **five logical layers**, all within a single `index.js` for simplicity:

```
┌──────────────────────────────────────────────────────────────┐
│                      CLIENT / BROWSER                        │
└────────────┬─────────────────────────────┬───────────────────┘
             │  POST /api/upload-resume     │  POST /api/query
             ▼                             ▼
┌─────────────────────┐      ┌─────────────────────────────────┐
│   INGEST LAYER      │      │          QUERY ROUTE            │
│  Multer (memory)    │      │  1. getMissingFields()          │
│  pdf-parse / UTF-8  │      │  2. memory[sessionId] update    │
│  parseTextResume()  │      │  3. Build system + user prompt  │
│  → structured JSON  │      └────────────────┬────────────────┘
└─────────────────────┘                       │
                                              ▼
                             ┌────────────────────────────────┐
                             │       INFERENCE LAYER          │
                             │   OpenAI GPT-4o-mini           │
                             │   temperature: 0               │
                             │   max_tokens: 500              │
                             └────────────────┬───────────────┘
                                              │  success / fail
                             ┌────────────────▼───────────────┐
                             │       GUARDRAIL LAYER          │
                             │  Schema validate JSON          │
                             │  → fail: wrap in safe envelope │
                             │  → API error: getFallback()    │
                             └────────────────┬───────────────┘
                                              │
                             { answer, confidence, source, missing_data }
```

### Layer Breakdown

**1. Ingest Layer**
Multer buffers the uploaded file in memory (no disk writes). `pdf-parse` extracts raw text from PDFs; plain text files are decoded from UTF-8. The raw string is fed into `parseTextResume()`.

**2. Tool Layer (Internal Agentic Tools)**
Two deterministic tools run without LLM involvement:
- `parseTextResume()` — regex-driven parser for name, skills, experience, education
- `/api/skill-match` — exact case-insensitive comparison with a numeric score

**3. Memory Layer**
An in-process object keyed by `sessionId` stores the resume snapshot and a timestamped query history. Previous queries are injected into the LLM prompt for conversation awareness.

**4. Inference Layer**
`/api/query` sends the parsed resume JSON + the user query to `gpt-4o-mini` with `temperature: 0` and a strict system prompt. The model is instructed to answer only from the provided data.

**5. Guardrail Layer**
The response is schema-validated. If the LLM returns malformed JSON, it's wrapped in a safe envelope. If OpenAI is unavailable, `getFallbackAnswer()` produces a deterministic response from the parsed resume alone.

---

## 🧠 Agentic Intelligence Layer

### 1. Role Alignment

The LLM is given a strict professional identity via the system prompt:

```
You are an Intelligent Resume Assistant strictly aligned to hiring domain.
- Always answer based on provided resume data only.
- Do NOT hallucinate.
- If requested data is missing, respond with "Not mentioned in resume".
- Output valid JSON with keys: answer, confidence, source, missing_data.
- Use concise, professional recruiter tone.
```

Combined with `temperature: 0`, this makes the model behave deterministically and domain-constrained rather than as a general-purpose assistant.

### 2. Context Management

Structured memory is maintained per session:

```javascript
const memory = {};

// On each /api/query call:
if (sessionId) {
  if (!memory[sessionId]) {
    memory[sessionId] = { resume, history: [] };
  }
  memory[sessionId].history.push({ query, timestamp: new Date().toISOString() });
}
```

Previous queries are appended to the user prompt, enabling follow-up questions to work correctly within a session.

### 3. Tool Usage — LLM vs. Deterministic

| Task | Tool Used | Reason |
|------|-----------|--------|
| Parse resume structure | `parseTextResume()` (regex) | Deterministic, fast, grounded in raw text — LLM would hallucinate structure |
| Skill gap analysis | `/api/skill-match` (exact match) | 100% reliable; LLM could make unintended semantic leaps |
| Natural language Q&A | GPT-4o-mini | Required for open-ended questions with nuanced reasoning |
| LLM unavailable | `getFallbackAnswer()` (keyword match) | Keeps API functional during rate limits / quota exhaustion |

### 4. Guardrails

Implemented at four levels:

| Level | Mechanism |
|-------|-----------|
| Prompt instruction | "Do NOT hallucinate" + "answer based on resume data only" |
| Temperature | `temperature: 0` eliminates stochastic variation |
| Schema validation | All four required fields (`answer`, `confidence`, `source`, `missing_data`) are type-checked |
| Independent audit | `getMissingFields()` always populates `missing_data` regardless of what the LLM says |

### 5. Structured Output

Every response from `/api/query` follows this schema — no exceptions:

```json
{
  "answer": "Based on the resume, the candidate has skills in Python, SQL...",
  "confidence": 0.92,
  "source": "resume",
  "missing_data": []
}
```

**Confidence scoring:**

| Score | Meaning |
|-------|---------|
| `0.90–0.95` | LLM returned valid JSON; data directly from resume |
| `0.75–0.85` | LLM returned valid JSON; some resume sections missing |
| `0.70–0.80` | LLM response failed schema validation; safe wrapper applied |
| `0.25` | OpenAI unavailable; deterministic fallback engine used |

---

## ⚖️ Design Decisions & Trade-offs

| Decision | Rationale | Trade-off |
|----------|-----------|-----------|
| **`temperature: 0`** | Maximises determinism; reduces hallucination risk for factual hiring queries | Slightly less fluid prose output |
| **Deterministic parser first, LLM second** | Avoids LLM cost/latency for the parse step; parser output is grounded in raw text | Regex rules need maintenance for unusual resume formats |
| **In-memory session store** | Zero infrastructure dependencies; trivial to run locally | History lost on server restart; not suitable for multi-instance deployment |
| **Multer memory storage (no disk writes)** | Simpler security posture; no temp-file cleanup | Large PDFs increase heap pressure |
| **Schema validation with safe fallback envelope** | Ensures downstream consumers always receive machine-readable JSON | Malformed LLM replies reduce answer quality |
| **Fallback answer engine** | Keeps the API functional when OpenAI quota is exhausted | Fallback answers are keyword-matched only — less nuanced |
| **Single-file architecture** | Easy to read, run, and review; no build step required | Should be split into modules (`/routes`, `/tools`, `/middleware`) for production |
| **`gpt-4o-mini` over `gpt-4o`** | Lower cost and latency for structured Q&A tasks | Slightly lower reasoning capability on complex multi-step inferences |
| **Commented-out legacy route preserved** | Shows evolution of logic for reviewers | Should be removed (or git-branched) in a production codebase |

---

## 📁 Project Structure

```
intelligent-resume-assistant/
├── index.js              # Main server — parser, tools, memory, routes
├── public/
│   └── index.html        # Built-in frontend chat UI
├── sample_resume.txt     # Example resume for quick testing
├── .env                  # Secret environment variables (NOT committed)
├── .env.example          # Template for new developers
├── package.json          # Dependencies and npm scripts
└── package-lock.json     # Locked dependency tree
```

---

## 📦 Response Format

All `/api/query` responses follow this fixed schema:

```json
{
  "answer":       "string  — human-readable answer to the query",
  "confidence":   0.92,
  "source":       "resume | inference",
  "missing_data": ["skills", "education"]
}
```

- **`answer`** — The response to the recruiter's question
- **`confidence`** — How grounded the answer is in resume data (0.0 – 1.0)
- **`source`** — Whether the answer came directly from the resume or was inferred
- **`missing_data`** — Fields absent from the resume (empty array if all fields present)

---

## 🔐 Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `OPENAI_API_KEY` | **Yes** | — | Your OpenAI secret key. Server refuses to start without it. |
| `PORT` | No | `5000` | TCP port the Express server listens on. |

---

*Built as part of the Intelligent Resume Assistant technical assignment.*
