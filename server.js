require('dotenv').config();
const express = require('express');
const multer = require('multer');
const Anthropic = require('@anthropic-ai/sdk');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

if (!process.env.ANTHROPIC_API_KEY) {
  console.warn('WARN: ANTHROPIC_API_KEY not in .env — must be supplied via the app UI.');
}

// client is created per-request so the key can come from the browser UI
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ── File upload → text extraction ──────────────────────────────────────────
app.post('/api/upload', upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file provided' });
  const ext = path.extname(req.file.originalname).toLowerCase();
  try {
    let text = '';
    if (ext === '.pdf') {
      const pdfParse = require('pdf-parse');
      const data = await pdfParse(req.file.buffer);
      text = data.text;
    } else if (ext === '.docx' || ext === '.doc') {
      const mammoth = require('mammoth');
      const result = await mammoth.extractRawText({ buffer: req.file.buffer });
      text = result.value;
    } else if (ext === '.txt') {
      text = req.file.buffer.toString('utf-8');
    } else {
      return res.status(400).json({ error: 'Unsupported file type. Use PDF, Word (.docx), or .txt' });
    }
    res.json({ text: text.trim() });
  } catch (err) {
    console.error('Upload error:', err);
    res.status(500).json({ error: 'Failed to extract text: ' + err.message });
  }
});

// ── Prompt builders ─────────────────────────────────────────────────────────
function buildStage1Prompt(jd) {
  return `You are a specialist recruiter's assistant. A recruiter has shared a job description and/or brief notes from a client call.

Source material:
${jd}

Extract available information and populate this confirmation email template. Leave a field's value completely blank if the information is genuinely not present in the source - do not guess or fabricate anything. Return only the email body with no preamble or commentary.

---
Hi,

Thank you for your time today. As discussed, if you can confirm the details below this will form the basis of the search that we conduct. Feel free to add/edit anything as you see fit.

Title:
Reporting to:
Business need for the hire:
Wider team and where this role sits:
Essential skills required to interview a candidate:
Questions to screen candidates:
Interview Process:
Selling points of the role/company:
Location:
Salary:
Benefits:
Bonus:
Visa Sponsorship/Relocation package etc:
Ideal Start Date:
CV Feedback & Interview Feedback agreed SLAs:

As soon as you respond confirming the above, we will begin the search.

Best,
---`;
}

function buildStage2Prompt(jd) {
  return `You are an expert recruiter who uses LinkedIn Recruiter daily. Generate exactly 5 Boolean search strings from this job description.

Job Description:
${jd}

Generate exactly these 5 labeled searches. Each must be a valid LinkedIn Recruiter Boolean string using AND, OR, NOT, and quotes as needed.

Title Search 1: [Primary job title with closest synonyms and seniority variants]
Title Search 2: [Alternative or adjacent titles, broader angle - roles that often transition into this position]
Keyword Search 1: [Core technical skills and tools explicitly named in the JD - AND the most critical, OR synonyms]
Keyword Search 2: [Domain knowledge, industry terms, methodologies from the JD]
Keyword Search 3: [Seniority signals, leadership indicators, cross-functional scope terms]

Return ONLY the 5 labeled lines above, nothing else. No explanation, no preamble, no blank lines between entries.`;
}

function buildStage3Prompt(jd, inputs) {
  return `You are a recruiter screening LinkedIn profiles against a job description.

Rating criteria:
- YES: Strong match, clearly meets essential requirements
- MAYBE: Default for ambiguity - unclear tenure, partial fit, one gap that might be acceptable. Use this whenever uncertain.
- NO: Clearly unsuitable, missing essential requirements

Job Description:
${jd}

LinkedIn profiles to screen:
${inputs.profiles}

For every candidate found in the text above, output exactly this format (one line per candidate, no blank lines between):
CANDIDATE: [Full Name or "Unknown"] | RATING: [YES/MAYBE/NO] | REASON: [1-2 specific sentences]

Output only these lines. No preamble, no summary, no extra text.`;
}

function buildStage4Prompt(jd) {
  return `Write a LinkedIn outreach message from a recruiter to a prospective candidate.

Job Description:
${jd}

STRICT RULES - follow every one without exception:
1. Write a punchy subject line referencing the role type, never the actual company name
2. Never name the hiring company anywhere in the message - use "a leading [industry] company" or similar
3. The message body opens with the placeholder [First Name] - no greeting word before it (no Hi, Hey, Dear, Hello)
4. Describe the role, its mandate, and what makes it compelling in 2-3 sentences
5. Include a bullet list (4-6 items) of the ideal candidate profile drawn from the JD
6. State compensation, location, and visa/sponsorship info from the JD; write "not specified" if absent
7. End with exactly this sentence: "If this is relevant, feel free to send over a resume and/or a good number to reach you. Best,"
8. Zero em dashes anywhere in the output - use a hyphen or restructure the sentence
9. Zero bold formatting - no ** or __ markdown

Output format:
Subject: [subject line]

[message body]`;
}

function buildStage5Prompt(jd, inputs) {
  return `You are a recruiter writing a short pre-call message to a MAYBE candidate before scheduling a call.

Job Description:
${jd}

Candidate profile/background:
${inputs.profile}

Write the message using this exact template structure - fill in the bracketed parts with specifics from the profile and JD:

Hi [first name from profile] - really appreciate you responding and I want to be respectful of your time before we jump on a call, especially since I came to you. The reason I reached out was [specific named reason from their profile - what actually caught your attention]. That said I want to be upfront. Looking more closely at your experience, [name the specific gap or mismatch directly and clearly - not hedged, not vague]. Before I put time on the calendar I just want to gut-check - [one direct question about the gap].

STRICT RULES:
- Under 200 words total
- No em dashes - use a regular hyphen like shown in the template
- No bold formatting
- Exactly one closing question, not a list
- Be specific - reference actual named details from their profile and the JD`;
}

function buildStage6Prompt(jd, inputs) {
  return `Write a candidate writeup for a recruiter's shortlist submission.

Job Description:
${jd}

Candidate details:
Name: ${inputs.name}
Current Title: ${inputs.title}
Current Company: ${inputs.company}
Citizenship Status: ${inputs.citizenship}
Compensation Expectation: ${inputs.comp}
Call Notes: ${inputs.notes}

Output in EXACTLY this format with no deviations:

${inputs.name}
${inputs.title} / ${inputs.company}
Citizenship: ${inputs.citizenship}
Compensation Expectation: ${inputs.comp}

- [bullet 1]
- [bullet 2]
- [bullet 3]
- [bullet 4]
- [bullet 5]
- [bullet 6]

STRICT RULES:
- Exactly 6 bullet points - no more, no less
- Each bullet maps a specific aspect of their background to a specific JD requirement
- Factual and grounded in the call notes - no overselling, no invented claims
- No em dashes
- No bold formatting`;
}

function buildStage7Prompt(jd, inputs) {
  const optionals = [
    inputs.hmPrefs ? `HM Preferences / Feedback from rejected candidates:\n${inputs.hmPrefs}` : '',
    inputs.priorRounds ? `Intel from prior interview rounds:\n${inputs.priorRounds}` : '',
    inputs.companyAbout ? `Company About page:\n${inputs.companyAbout}` : '',
  ].filter(Boolean).join('\n\n');

  return `Write a comprehensive interview preparation email from a recruiter to a candidate.

Job Description:
${jd}

Candidate Resume:
${inputs.resume}

Hiring Manager / Interviewer LinkedIn Profile:
${inputs.hmProfile}

Interview Format:
${inputs.format}

${optionals ? optionals + '\n\n' : ''}Candidate's Compensation Expectation: ${inputs.comp}
Logistics to reinforce: ${inputs.logistics}

Write a long thorough prep email with these 6 sections in this exact order:
1. About the company
2. About the interviewer
3. What to expect and likely questions
4. How to tie their experience into the role
5. Questions the candidate should ask
6. Core logistics (comp, on-site days, start date, visa, anything flagged)

STRICT RULES:
- Professional but warm tone - written as if by a recruiter who knows both sides well
- No em dashes anywhere - use hyphens or restructure sentences
- No bold formatting - no ** or __ markdown
- Long-form and thorough - this is a comprehensive prep document, not a summary
- Reference specific details from the resume, JD, and interviewer profile throughout
- Each section has a plain-text heading (e.g. "About the company")`;
}

function buildRefinementPrompt(stage, previousOutput, refinement, jd, inputs) {
  const names = { 1: 'Job Intake Confirmation Email', 2: 'LinkedIn Boolean Strings', 3: 'Candidate Screen Results', 4: 'Outreach Message', 5: 'Clarification Message', 6: 'Candidate Writeup', 7: 'Interview Prep Email' };
  return `You previously generated this ${names[stage] || 'output'}:

${previousOutput}

The recruiter wants you to refine it with this feedback:
${refinement}

Rewrite the entire output incorporating the feedback. Follow all the same formatting rules as before. Return only the rewritten output with no preamble or commentary.`;
}

function buildPrompt(stage, jd, inputs, previousOutput, refinement) {
  if (refinement && previousOutput) {
    return buildRefinementPrompt(stage, previousOutput, refinement, jd, inputs);
  }
  switch (stage) {
    case 1: return buildStage1Prompt(jd);
    case 2: return buildStage2Prompt(jd);
    case 3: return buildStage3Prompt(jd, inputs || {});
    case 4: return buildStage4Prompt(jd);
    case 5: return buildStage5Prompt(jd, inputs || {});
    case 6: return buildStage6Prompt(jd, inputs || {});
    case 7: return buildStage7Prompt(jd, inputs || {});
    default: throw new Error('Unknown stage: ' + stage);
  }
}

// ── Streaming generation ────────────────────────────────────────────────────
// ── Prompt-only endpoint (browser calls Anthropic directly) ────────────────
// This is the primary path for StackBlitz and any environment where the
// server cannot make outbound HTTPS requests to api.anthropic.com.
app.post('/api/prompt', (req, res) => {
  const { stage, jd, inputs, previousOutput, refinement } = req.body;
  if (!stage) return res.status(400).json({ error: 'Stage is required' });
  try {
    const prompt = buildPrompt(Number(stage), jd || '', inputs, previousOutput, refinement);
    res.json({ prompt });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ── Server-side streaming (local / non-WebContainer environments) ───────────
app.post('/api/generate', async (req, res) => {
  const apiKey = req.headers['x-api-key'] || process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return res.status(401).json({ error: 'No API key. Enter your Anthropic API key in the sidebar.' });

  const { stage, jd, inputs, previousOutput, refinement } = req.body;
  if (!stage) return res.status(400).json({ error: 'Stage is required' });

  let userMessage;
  try {
    userMessage = buildPrompt(Number(stage), jd || '', inputs, previousOutput, refinement);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  try {
    const anthropic = new Anthropic({ apiKey });
    const stream = anthropic.messages.stream({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 2000,
      system: 'You are an expert recruiting assistant. Follow all instructions precisely. Return only the requested output with no additional commentary or preamble.',
      messages: [{ role: 'user', content: userMessage }],
    });

    stream.on('text', (text) => {
      res.write(`data: ${JSON.stringify({ text })}\n\n`);
    });

    await stream.finalMessage();
    res.write('data: [DONE]\n\n');
    res.end();
  } catch (err) {
    console.error('Stream error:', err);
    if (!res.writableEnded) {
      res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
      res.end();
    }
  }
});

app.listen(PORT, () => console.log(`AutoRec running at http://localhost:${PORT}`));
