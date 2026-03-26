require('dotenv').config();
const express = require('express');
const OpenAI = require('openai');
const multer = require('multer');
const pdfParse = require('pdf-parse');
const path = require('path');

const app = express();
app.use(express.json());

const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
if (!OPENAI_API_KEY) {
  console.error('ERROR: OPENAI_API_KEY is required in .env');
  process.exit(1);
}

const openai = new OpenAI({ apiKey: OPENAI_API_KEY });
const upload = multer({ storage: multer.memoryStorage() });

const memory = {}; // session-level memory / context

function getMissingFields(resume) {
  const missing = [];
  if (!resume.name) missing.push('name');
  if (!Array.isArray(resume.skills) || resume.skills.length === 0) missing.push('skills');
  if (!Array.isArray(resume.experience) || resume.experience.length === 0) missing.push('experience');
  if (!Array.isArray(resume.education) || resume.education.length === 0) missing.push('education');
  return missing;
}

function parseTextResume(rawText) {
  const contactLineRegex = /\b(email|phone|mobile|linkedin|github|website|www\.|skype|twitter|contact)\b|(\+?\d[\d\s-]{8,})/i;

  const normalize = (s) => String(s || '')
    .replace(/\r/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const isHeading = (line, re) => re.test(String(line || '').trim());

  const lines = normalize(rawText).split('\n').map((l) => l.trim()).filter(Boolean);

  // Better "name" heuristic: first non-contact-ish line.
  let name = '';
  for (const l of lines) {
    if (!l) continue;
    if (contactLineRegex.test(l)) continue;
    if (/\b(resume|curriculum vitae|cv)\b/i.test(l)) continue;
    name = l;
    break;
  }

  // Locate section blocks by common headings.
  const sectionDefs = [
    { key: 'skills', re: /(skills?|technical skills|tools|tooling|competencies|skills\/tools|stack)/i },
    { key: 'experience', re: /(experience|work experience|professional experience|employment)/i },
    { key: 'education', re: /(education|academics|academic background)/i }
  ];

  const sectionStarts = sectionDefs
    .map((def) => {
      const idx = lines.findIndex((l) => isHeading(l, def.re));
      return idx >= 0 ? { key: def.key, idx } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.idx - b.idx);

  const getSectionText = (key) => {
    const start = sectionStarts.find((s) => s.key === key);
    if (!start) return '';
    const ordered = sectionStarts.map((s) => s);
    const i = ordered.findIndex((s) => s.key === key);
    const end = i >= 0 && i < ordered.length - 1 ? ordered[i + 1].idx : lines.length;

    // Include the heading line itself; parsing functions will drop heading tokens.
    return lines.slice(start.idx, end).join('\n');
  };

  const sectionSkills = getSectionText('skills');
  const sectionExperience = getSectionText('experience');
  const sectionEducation = getSectionText('education');

  const parseSkills = (text) => {
    const cleaned = normalize(text)
      .replace(/[•·▪●]/g, ',')
      .replace(/\t/g, ' ');
    if (!cleaned) return [];

    const rawTokens = cleaned
      .replace(/^(skills?|technical skills|tools|tooling|competencies|stack)\s*[:\-]?\s*/i, '')
      .split(/[,;|\n]+/g)
      .map((t) => t.trim())
      .filter(Boolean);

    const skills = [];
    const seen = new Set();
    for (const t of rawTokens) {
      // Avoid swallowing long sentences.
      if (t.length > 45) continue;
      if (!/[a-z0-9]/i.test(t)) continue;
      const cleanedToken = t.replace(/\s+/g, ' ');
      const key = cleanedToken.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      skills.push(cleanedToken);
    }
    return skills.slice(0, 40);
  };

  const parseExperience = (text) => {
    if (!text) return [];
    const expLines = normalize(text).split('\n').map((l) => l.trim()).filter(Boolean);
    if (!expLines.length) return [];

    const dateLineRegex = /(\b(19|20)\d{2}\b\s*[-–to]\s*\b(19|20)\d{2}\b)|((jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{4}\b)|(present|current)\b/i;

    // Split into candidate entries by date-like lines.
    const boundaryIdx = [];
    for (let i = 0; i < expLines.length; i++) {
      const l = expLines[i];
      if (!dateLineRegex.test(l)) continue;
      // Heuristic: boundary lines often have at least 4 chars of letters/digits.
      if (l.replace(/\W/g, '').length < 4) continue;
      boundaryIdx.push(i);
    }

    const chunks = [];
    if (!boundaryIdx.length) {
      // Fallback: treat each non-empty bullet as an entry.
      const bullets = expLines.filter((l) => /^[\-\u2022\u25aa\u2013\u2014*]/.test(l));
      const base = bullets.length ? bullets : expLines;
      return base.slice(0, 5).map((line) => ({ role: '', company: '', duration: '', description: line }));
    }

    for (let bi = 0; bi < boundaryIdx.length; bi++) {
      const start = boundaryIdx[bi];
      const end = bi < boundaryIdx.length - 1 ? boundaryIdx[bi + 1] : expLines.length;

      // Pull in one line above as "headline" when it looks informational.
      const headlineStart = (
        start > 0
        && !dateLineRegex.test(expLines[start - 1])
        && !/^[\-\u2022\u25aa\u2013\u2014*]/.test(expLines[start - 1])
      ) ? start - 1 : start;
      const chunkLines = expLines.slice(headlineStart, end);
      if (chunkLines.length < 2) continue;
      chunks.push(chunkLines);
    }

    const entries = [];
    for (const chunkLines of chunks) {
      // Duration: first date-ish line.
      const durationLine = chunkLines.find((l) => dateLineRegex.test(l)) || '';

      const headingLike = /^(skills?|experience|education|work experience|professional experience|employment)\b/i;
      const dateExtractRegex = /(\b(19|20)\d{2}\b\s*[-–to]\s*\b(19|20)\d{2}\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{4}\b.*?(?:present|current)\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{4}\b|\b(present|current)\b)/i;

      // Headline: first meaningful line that's not just bullets (it may include the date too).
      const headlineCandidate =
        chunkLines.find((l) => l && !headingLike.test(l) && !/^[\-\u2022\u25aa\u2013\u2014*]/.test(l)) || '';

      const splitHeadline = (line) => {
        // Try common separators: "Role at Company", "Role - Company", "Role | Company", "Role — Company"
        const at = line.match(/^(.+?)\s+at\s+(.+?)$/i);
        const dash = line.match(/^(.+?)\s*(?:-|–|—|\|)\s*(.+?)$/);

        const role = at ? at[1].trim() : (dash ? dash[1].trim() : line.trim());
        let company = at ? at[2].trim() : (dash ? dash[2].trim() : '');

        // Remove trailing date info from the company part.
        if (company) {
          company = company
            .replace(/\s*[-–—|]\s*(present|current)\b.*$/i, '')
            .replace(/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{4}\b.*$/i, '')
            .replace(/\b(19|20)\d{2}\b.*$/i, '')
            .replace(/[-–—|]\s*$/,'')
            .trim();
        }

        return { role, company };
      };

      const { role, company } = headlineCandidate ? splitHeadline(headlineCandidate) : { role: '', company: '' };

      const descriptionLines = chunkLines.filter((l) => {
        if (!l) return false;
        if (l === headlineCandidate) return false;
        if (l === durationLine) return false;
        if (/^(skills?|experience|education|work experience|professional experience|employment)\b/i.test(l)) return false;
        return true;
      }).slice(0, 14);

      // Prefer bullet/verb-y lines, but keep some non-bullet context.
      const description = descriptionLines
        .map((l) => l.replace(/^[\-\u2022\u25aa\u2013\u2014*]\s*/, ''))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();

      entries.push({
        role,
        company,
        duration: durationLine
          ? ((durationLine.match(dateExtractRegex) || [])[0] || durationLine.trim())
          : '',
        description: description ? description.slice(0, 400) : ''
      });
    }

    // Keep entries with at least some signal.
    const cleaned = entries.filter((e) => e.role || e.company || e.description).slice(0, 6);
    return cleaned;
  };

  const parseEducation = (text) => {
    if (!text) return [];
    const eduLines = normalize(text).split('\n').map((l) => l.trim()).filter(Boolean);
    if (!eduLines.length) return [];

    const yearRegex = /\b(19|20)\d{2}\b/;

    // Split by lines containing a year.
    const boundaryIdx = [];
    for (let i = 0; i < eduLines.length; i++) {
      if (yearRegex.test(eduLines[i])) boundaryIdx.push(i);
    }

    if (!boundaryIdx.length) {
      // Fallback: look for degree keywords.
      const degreeLines = eduLines.filter((l) => /(bsc|bs|ba|b\.?a\.?|msc|ms|ma|m\.?s\.?|mba|phd|doctor|bachelor|master|associate)/i.test(l));
      return degreeLines.slice(0, 3).map((line) => ({
        degree: line,
        institution: line,
        year: ''
      }));
    }

    // Degree keywords (handles common dotted formats like "B.Sc." / "M.S.")
    const degreeRe = /(\bb\.?\s*sc\b|\bbsc\b|\bbs\b|\bba\b|\bb\.?\s*a\b|\bbtech\b|\bm\.?\s*sc\b|\bmsc\b|\bms\b|\bma\b|\bm\.?\s*s\b|\bmba\b|\bphd\b|\bdoctor\b|\bbachelor\b|\bmaster\b|\bassociate\b|\bm\.?\s*tech\b|\bmaster of\b|\bph\.?\s*d\b)/i;
    const instRe = /(university|college|institute|school)\b/i;

    const entries = [];
    for (let bi = 0; bi < boundaryIdx.length; bi++) {
      const start = boundaryIdx[bi] > 0 ? boundaryIdx[bi] - 1 : boundaryIdx[bi];
      const end = bi < boundaryIdx.length - 1 ? boundaryIdx[bi + 1] : eduLines.length;
      const chunkLines = eduLines.slice(start, end);
      if (!chunkLines.length) continue;

      // Prefer the year from the boundary line itself (avoids mixing years in the same chunk).
      const year = (eduLines[boundaryIdx[bi]].match(yearRegex) || [])[0] || '';

      const boundaryLine = eduLines[boundaryIdx[bi]] || '';

      // Prefer degree/institution lines that contain the boundary year.
      let degreeLine = '';
      let institutionLine = '';
      if (boundaryLine && degreeRe.test(boundaryLine)) {
        degreeLine = boundaryLine;
      } else {
        degreeLine = chunkLines.find((l) => degreeRe.test(l) && yearRegex.test(l)) || chunkLines.find((l) => degreeRe.test(l)) || '';
      }

      if (boundaryLine && instRe.test(boundaryLine)) {
        institutionLine = boundaryLine;
      } else {
        institutionLine = chunkLines.find((l) => instRe.test(l) && yearRegex.test(l)) || chunkLines.find((l) => instRe.test(l)) || '';
      }

      let degree = degreeLine;
      let institution = institutionLine;

      // If we only have one line and it contains both degree + institution, split by commas.
      if (!institution && degreeLine && instRe.test(degreeLine) && degreeLine.includes(',')) {
        const withoutYear = degreeLine.replace(yearRegex, '').replace(/\s+/g, ' ').trim();
        const commaParts = withoutYear.split(',').map((p) => p.trim()).filter(Boolean);
        if (commaParts.length >= 2) {
          degree = commaParts[0];
          institution = commaParts[1];
        }
      }

      // If degree and institution are present but degreeLine==institutionLine, still try splitting.
      if (institution && degreeLine && degreeLine === institutionLine && degreeLine.includes(',')) {
        const withoutYear = degreeLine.replace(yearRegex, '').replace(/\s+/g, ' ').trim();
        const commaParts = withoutYear.split(',').map((p) => p.trim()).filter(Boolean);
        if (commaParts.length >= 2) {
          degree = commaParts[0];
          institution = commaParts[1];
        }
      }

      // Minimal fallback.
      if (!degree) degree = chunkLines[0] || '';
      if (!institution) institution = chunkLines.find((l) => instRe.test(l)) || '';

      entries.push({
        degree: (degree || '').slice(0, 140),
        institution: (institution || '').slice(0, 140),
        year: year || ''
      });
    }

    // Deduplicate by year+degree.
    const seen = new Set();
    const unique = [];
    for (const e of entries) {
      const k = `${e.year}::${e.degree}::${e.institution}`.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      if (e.degree || e.institution) unique.push(e);
    }
    return unique.slice(0, 4);
  };

  const skills = parseSkills(sectionSkills);
  const experience = parseExperience(sectionExperience);
  const education = parseEducation(sectionEducation);

  // Final fallback when headings are missing: use the original coarse approach.
  const fallbackSkills = (() => {
    const skillsLine = lines.find((l) => /skills?:/i.test(l));
    return skillsLine ? skillsLine.split(/skills?:/i)[1].split(/[,;]+/).map((s) => s.trim()).filter(Boolean) : [];
  })();

  const fallbackExperience = (() => {
    const experienceLines = lines.filter((l) => /\b(19|20)\d{2}\b|company|role|responsibilities|projects/i.test(l));
    return experienceLines.slice(0, 5).map((line) => ({ role: '', company: '', duration: '', description: line }));
  })();

  const fallbackEducation = (() => {
    const educationLines = lines.filter((l) => /bsc|bs|ba|m[as]|phd|degree|university|college/i.test(l));
    return educationLines.slice(0, 3).map((line) => ({ degree: '', institution: line, year: '' }));
  })();

  return {
    name: name || '',
    skills: skills.length ? skills : fallbackSkills,
    experience: experience.length ? experience : fallbackExperience,
    education: education.length ? education : fallbackEducation
  };
}

function getFallbackAnswer(resume, query, missingData) {
  const q = String(query || '').toLowerCase();
  const name = resume?.name ? String(resume.name) : '';

  const skills = Array.isArray(resume?.skills) ? resume.skills.filter(Boolean) : [];
  const experience = Array.isArray(resume?.experience) ? resume.experience : [];
  const education = Array.isArray(resume?.education) ? resume.education : [];

  // Define common skills for roles
  const roleSkills = {
    'software engineer': ['javascript', 'python', 'java', 'c++', 'c#', 'html', 'css', 'react', 'angular', 'vue', 'node.js', 'express', 'django', 'flask', 'sql', 'mysql', 'postgresql', 'mongodb', 'git', 'github', 'agile', 'scrum', 'docker', 'kubernetes', 'aws', 'azure'],
    'data scientist': ['python', 'r', 'sql', 'machine learning', 'pandas', 'numpy', 'scikit-learn', 'tensorflow', 'pytorch', 'jupyter', 'tableau', 'power bi', 'statistics', 'data analysis'],
    'web developer': ['html', 'css', 'javascript', 'react', 'angular', 'vue', 'node.js', 'php', 'mysql', 'mongodb', 'bootstrap', 'sass', 'webpack'],
    'devops engineer': ['docker', 'kubernetes', 'aws', 'azure', 'jenkins', 'ci/cd', 'linux', 'bash', 'terraform', 'ansible', 'git', 'monitoring'],
    'product manager': ['agile', 'scrum', 'kanban', 'jira', 'roadmapping', 'stakeholder management', 'analytics', 'user research', 'prototyping']
  };

  // Check for role assessment queries
  for (const [role, reqSkills] of Object.entries(roleSkills)) {
    if (q.includes(role) || q.includes(role.replace(' ', ''))) {
      if (q.includes('skills') || q.includes('qualified') || q.includes('suitable') || q.includes('fit') || q.includes('does') || q.includes('has')) {
        const candidateSkillsLower = skills.map(s => s.toLowerCase());
        const matched = reqSkills.filter(skill => candidateSkillsLower.some(cs => cs.includes(skill) || skill.includes(cs)));
        const hasSkills = matched.length > 0;
        const justification = hasSkills 
          ? `The candidate has relevant skills such as: ${matched.slice(0, 5).join(', ')}.`
          : `The candidate's listed skills do not strongly match typical ${role} requirements.`;
        return `Based on the resume, ${hasSkills ? 'yes' : 'no'}, the candidate appears to have skills relevant to a ${role} role. ${justification}`;
      }
    }
  }

  if (q.includes('missing') || q.includes('not mentioned') || q.includes('missing data')) {
    return missingData.length ? `Missing fields in the resume: ${missingData.join(', ')}` : 'No missing fields detected in the resume.';
  }

  if (q.includes('name')) {
    return name ? `The candidate's name is ${name}.` : 'Not mentioned in resume.';
  }

  if (q.includes('skills')) {
    if (!skills.length) return 'No skills mentioned in the resume.';
    return `The candidate's skills include: ${skills.join(', ')}.`;
  }

  if (q.includes('experience') || q.includes('work history') || q.includes('roles')) {
    if (!experience.length) return 'No work experience mentioned in the resume.';
    const top = experience.slice(0, 3).map(e => {
      const role = e?.role ? String(e.role) : 'Role';
      const company = e?.company ? String(e.company) : 'Company';
      return `${role} at ${company}`;
    });
    return `Relevant experience: ${top.join('; ')}.`;
  }

  if (q.includes('education') || q.includes('degree') || q.includes('university')) {
    if (!education.length) return 'No education mentioned in the resume.';
    const top = education.slice(0, 3).map(e => {
      const degree = e?.degree ? String(e.degree) : 'Degree';
      const inst = e?.institution ? String(e.institution) : 'Institution';
      const year = e?.year ? String(e.year) : '';
      return year ? `${degree} (${inst}, ${year})` : `${degree} (${inst})`;
    });
    return `Education highlights: ${top.join('; ')}.`;
  }

  // Generic fallback
  return 'I can help with questions about the candidate\'s skills, experience, education, or missing resume fields. Try asking something specific like "What skills does the candidate have?" or "Does the candidate have experience in software engineering?"';
}

app.post('/api/upload-resume', upload.single('resumeFile'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded' });
  }

  let text;
  const ext = path.extname(req.file.originalname || '').toLowerCase();

  try {
    if (ext === '.pdf') {
      const parsed = await pdfParse(req.file.buffer);
      text = parsed.text || '';
    } else {
      text = req.file.buffer.toString('utf8');
    }

    const parsedResume = parseTextResume(text);
    return res.json(parsedResume);
  } catch (err) {
    return res.status(500).json({ error: 'Failed to parse resume', details: err.message });
  }
});

app.post('/api/skill-match', (req, res) => {
  const { candidateSkills, requiredSkills } = req.body;
  if (!Array.isArray(candidateSkills) || !Array.isArray(requiredSkills)) {
    return res.status(400).json({ error: 'candidateSkills and requiredSkills must be arrays' });
  }

  const matched = requiredSkills.filter(skill => candidateSkills.map(s => s.toLowerCase()).includes(skill.toLowerCase()));
  const missing = requiredSkills.filter(skill => !matched.includes(skill));

  return res.json({
    score: requiredSkills.length ? matched.length / requiredSkills.length : 0,
    matched,
    missing
  });
});

// app.post('/api/query', async (req, res) => {
//   const { resume, query, sessionId } = req.body;
//   if (!resume || !query) {
//     return res.status(400).json({ error: 'Invalid request. Provide resume object and query string.' });
//   }

//   const missingData = getMissingFields(resume);

//   if (sessionId) {
//     if (!memory[sessionId]) {
//       memory[sessionId] = { resume, history: [] };
//     } else {
//       memory[sessionId].resume = resume;
//     }
//     memory[sessionId].history.push({ query, timestamp: new Date().toISOString() });
//   }

//   const systemPrompt = `You are an Intelligent Resume Assistant (Agentic AI System) strictly aligned to hiring domain.\n- Always answer based on provided resume data only.\n- Do NOT hallucinate.\n- If requested data is missing, respond with \"Not mentioned in resume\".\n- Output valid JSON with keys: answer, confidence, source, missing_data.\n- Use concise, professional recruiter tone.`;

//   let memoryText = '';
//   if (sessionId && memory[sessionId] && memory[sessionId].history.length > 1) {
//     memoryText = '\nPrevious queries:\n' + memory[sessionId].history.map((entry, idx) => `${idx + 1}. ${entry.query}`).join('\n');
//   }

//   const userPrompt = `Resume data: ${JSON.stringify(resume)}\nQuery: ${query}${memoryText}`;

//   try {
//     const completion = await openai.chat.completions.create({
//       model: 'gpt-4o-mini',
//       messages: [
//         { role: 'system', content: systemPrompt },
//         { role: 'user', content: userPrompt }
//       ],
//       max_tokens: 500,
//       temperature: 0
//     });

//     const rawText = completion.choices?.[0]?.message?.content || '';

//     try {
//       const parsed = JSON.parse(rawText);
//       if (typeof parsed.answer !== 'string' || typeof parsed.confidence !== 'number' || typeof parsed.source !== 'string' || !Array.isArray(parsed.missing_data)) {
//         throw new Error('Incomplete structured output');
//       }
//       return res.json(parsed);
//     } catch {
//       return res.json({
//         answer: rawText.trim(),
//         confidence: missingData.length ? 0.7 : 0.8,
//         source: missingData.length ? 'resume' : 'inference',
//         missing_data: missingData
//       });
//     }
//   } catch (error) {
//     console.error('OpenAI error', error?.response?.data || error?.message);
//     return res.status(500).json({ error: 'OpenAI request failed', details: error?.message });
//   }
// });

app.post('/api/query', async (req, res) => {
  const { resume, query, sessionId } = req.body;
  if (!resume || !query) return res.status(400).json({ error: 'Invalid request.' });

  const missingData = getMissingFields(resume);

  // Initialize per-session memory (resume snapshot + previous queries).
  if (sessionId) {
    if (!memory[sessionId]) {
      memory[sessionId] = { resume, history: [] };
    } else {
      memory[sessionId].resume = resume;
    }
  }

  const systemPrompt = `You are an Intelligent Resume Assistant (Agentic AI System) strictly aligned to hiring domain.
- Always answer based on provided resume data only.
- Do NOT hallucinate.
- If requested data is missing, respond with "Not mentioned in resume".
- Output valid JSON with keys: answer, confidence, source, missing_data.
- Use concise, professional recruiter tone.`;
  let memoryText = '';
  if (sessionId && memory[sessionId]?.history.length > 1) {
    memoryText = '\nPrevious queries:\n' + memory[sessionId].history.map((e,i)=>`${i+1}. ${e.query}`).join('\n');
  }

  const userPrompt = `Resume data: ${JSON.stringify(resume)}\nQuery: ${query}${memoryText}`;

  try {
    const completion = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ],
      max_tokens: 500,
      temperature: 0
    });

    const rawText = completion.choices?.[0]?.message?.content || '';

    try {
      const parsed = JSON.parse(rawText);
      if (typeof parsed.answer !== 'string'
          || typeof parsed.confidence !== 'number'
          || typeof parsed.source !== 'string'
          || !Array.isArray(parsed.missing_data)) {
        throw new Error('Incomplete structured output');
      }

      if (sessionId && memory[sessionId]) {
        memory[sessionId].history.push({ query, timestamp: new Date().toISOString() });
      }
      return res.json(parsed);
    } catch {

      if (sessionId && memory[sessionId]) {
        memory[sessionId].history.push({ query, timestamp: new Date().toISOString() });
      }
      return res.json({
        answer: rawText.trim(),
        confidence: missingData.length ? 0.7 : 0.8,
        source: missingData.length ? 'resume' : 'inference',
        missing_data: missingData
      });
    }
  } catch (error) {
    console.error('OpenAI error', error?.response?.data || error?.message);
    if (sessionId && memory[sessionId]) {
      memory[sessionId].history.push({ query, timestamp: new Date().toISOString() });
    }

    // If OpenAI is rate-limited/quota-limited/unavailable, return a safe deterministic answer.
    const answer = getFallbackAnswer({ ...resume }, query, missingData);
    return res.json({
      answer,
      confidence: 0.25,
      source: 'inference',
      missing_data: missingData
    });
  }
});

app.use(express.static('public'));

app.get('/', (req, res) => {
  res.sendFile(path.resolve(__dirname, 'public', 'index.html'));
});

const port = process.env.PORT || 5000;
app.listen(port, () => {
  console.log(`Server listening on http://localhost:${port}`);
});