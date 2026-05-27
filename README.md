# AutoRec – Recruiting Automation

Browser-based recruiting automation app powered by Claude. Seven stages cover the full search lifecycle: job intake, boolean generation, candidate screening, outreach, clarification messages, candidate writeups, and interview prep emails.

## Setup

### 1. Prerequisites
- Node.js 18+
- An Anthropic API key

### 2. Install
```bash
git clone <repo>
cd autorec
npm install
```

### 3. Configure
```bash
cp .env.example .env
# Edit .env and set ANTHROPIC_API_KEY=your_key_here
```

### 4. Run
```bash
npm start
# or for development with auto-reload:
npm run dev
```

Open **http://localhost:3000** in your browser.

---

## Features

- **Multiple concurrent searches** – add as many roles as you need via the sidebar; each stores its own JD and all stage outputs
- **Persistent state** – everything is saved to `localStorage`; reload the page and nothing is lost
- **Streaming** – all Claude responses stream token-by-token in real time
- **File uploads** – drag-drop or click to upload PDF, Word (.docx), or .txt JDs in Stage 1
- **Editable outputs** – every generated output is editable in-place; edits are auto-saved
- **Refinement** – every stage has a refinement box; describe what's off and hit Refine (or Cmd+Enter) to rewrite in place
- **Copy buttons** – per-output and per-boolean-string copy buttons

## The 7 Stages

| # | Stage | What it does |
|---|-------|-------------|
| 1 | Job Intake | Reads JD/notes → auto-fills confirmation email template |
| 2 | Boolean Generator | Generates 5 LinkedIn Recruiter boolean strings |
| 3 | Candidate Screener | Rates pasted LinkedIn profiles YES / MAYBE / NO, batches accumulate |
| 4 | Outreach | Writes a LinkedIn cold outreach message |
| 5 | Clarification | Pre-call message for MAYBE candidates naming the gap |
| 6 | Candidate Writeup | 6-bullet shortlist writeup mapped to JD requirements |
| 7 | Interview Prep | Full multi-section interview prep email |

## Tech Stack

- **Backend**: Node.js + Express
- **AI**: Anthropic SDK (`@anthropic-ai/sdk`) with streaming
- **File parsing**: `pdf-parse` (PDF), `mammoth` (Word)
- **Frontend**: Vanilla JS + CSS, no build step required
- **Persistence**: Browser `localStorage`
