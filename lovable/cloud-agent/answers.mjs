// ============================================================================
// answers.mjs — writes the open-ended answers, so you never get asked.
//
// "Why do you want to work at Target?" and "Why are you a good fit for this
// specific role?" are the questions that stall an automated application.
// They cannot be answered from a profile field, and a canned paragraph reads
// like one.
//
// THE TRAP THIS FILE EXISTS TO AVOID:
//
// The obvious implementation caches every generated answer and reuses it on
// the next form with a similar question. That quietly puts the Target answer
// on a JPMorgan application — "I have long admired Target's commitment to..."
// submitted to a bank. One wrong paragraph like that is worse than a hundred
// blank fields, because it is visible to a human and unmistakable.
//
// So answers are classified before anything is stored: generic ones are
// cached and reused, employer-specific ones are generated fresh every time
// and never saved.
// ============================================================================

const MODEL = process.env.GEMINI_MODEL || "gemini-2.0-flash";

/**
 * Does this question's answer depend on WHICH company is asking?
 *
 * Erring toward "yes" only costs an extra model call. Erring toward "no"
 * sends the wrong company's name to an employer.
 */
export function isEmployerSpecific(question, company) {
  const q = (question || "").toLowerCase();

  if (company) {
    const words = company.toLowerCase()
      .replace(/\b(inc|llc|ltd|corp|corporation|company|co|group|holdings)\b/g, "")
      .split(/[^a-z0-9]+/).filter((w) => w.length > 2);
    if (words.some((w) => q.includes(w))) return true;
  }

  // Phrases that point at the employer asking, rather than at the candidate.
  // Matched as regex so an adjective can sit in the middle: "this role" has
  // to catch "this specific role" and "this particular position" too, which
  // plain substring matching misses.
  const pointsAtEmployer = [
    /\bthis\s+(?:\w+\s+){0,2}(role|position|job|team|company|opportunity|organi[sz]ation|firm)\b/,
    /\bour\s+(?:\w+\s+){0,2}(company|team|mission|values|culture|organi[sz]ation|firm)\b/,
    /\bwork(?:ing)?\s+(?:here|for us|with us)\b/,
    /\bjoin\s+(?:us|our)\b/,
    /\babout\s+us\b/,
    /\bwhy\s+us\b/,
    /\b(interested|drawn|attracted)\s+(?:in|to)\s+this\b/,
    /\bgood\s+fit\s+for\s+this\b/,
    /\bwhy\s+(?:do|are|would)\s+you\b.*\b(here|this|us|our)\b/,
  ];

  return pointsAtEmployer.some((re) => re.test(q));
}

async function gemini(prompt, apiKey, maxTokens = 600) {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${apiKey}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.6, maxOutputTokens: maxTokens },
      }),
    },
  );
  if (res.status === 429) throw new Error("RATE_LIMIT");
  if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) throw new Error("empty response");
  return text.trim();
}

const PROMPT = `You are answering one question on a job application, as the candidate.

RULES
- Write in first person, as the candidate. Never mention being an AI.
- Use ONLY facts present in the resume. Never invent an employer, a job title,
  a date, a degree, a certification, a metric or a skill.
- Be specific to THIS job: name something real from the posting and connect it
  to something real from the resume.
- Plain prose. No bullet points, no headings, no markdown, no placeholders
  like [Company] — write the actual name.
- No throat-clearing. Do not open with "I am excited" or "I am passionate".
  Start with substance.
- {LENGTH}

Return ONLY the answer text. Nothing before or after it.

COMPANY: {COMPANY}
ROLE: {TITLE}

JOB POSTING:
{POSTING}

CANDIDATE RESUME:
{RESUME}

QUESTION:
{QUESTION}`;

/** Rough length guidance from the form's own field limit. */
function lengthRule(maxLength) {
  if (maxLength && maxLength < 300) return "Two sentences at most. The field is short.";
  if (maxLength && maxLength < 800) return "Three or four sentences.";
  return "Four to six sentences. One tight paragraph.";
}

/**
 * Produce an answer for one open-ended question.
 *
 * Returns { answer, cacheable } or null if it could not be generated.
 * Caching is the caller's job, but `cacheable` tells it whether storing this
 * answer would be safe.
 */
export async function generateAnswer({
  question, job, resume, profile, apiKey, maxLength,
}) {
  if (!apiKey) return null;
  if (!question || question.length < 5) return null;

  const specific = isEmployerSpecific(question, job?.company);

  const prompt = PROMPT
    .replace("{LENGTH}", lengthRule(maxLength))
    .replace("{COMPANY}", job?.company || "the company")
    .replace("{TITLE}", job?.title || "this role")
    .replace("{POSTING}", (job?.description || "No posting text available.").slice(0, 3000))
    .replace("{RESUME}", (resume || "").slice(0, 4000))
    .replace("{QUESTION}", question);

  let text;
  try {
    text = await gemini(prompt, apiKey, maxLength && maxLength < 400 ? 300 : 700);
  } catch (e) {
    if (String(e.message) === "RATE_LIMIT") return null;
    return null;
  }

  // Strip anything that reads as a model preamble or markdown leaking through.
  let answer = text
    .replace(/^(here'?s?|here is|sure[,!]?|certainly[,!]?)[^\n]*\n+/i, "")
    .replace(/^["'`]+|["'`]+$/g, "")
    .replace(/\*\*/g, "")
    .replace(/^#+\s*/gm, "")
    .trim();

  if (maxLength && answer.length > maxLength) {
    // Cut at a sentence boundary rather than mid-word.
    const cut = answer.slice(0, maxLength);
    const lastStop = Math.max(cut.lastIndexOf("."), cut.lastIndexOf("!"), cut.lastIndexOf("?"));
    answer = lastStop > maxLength * 0.5 ? cut.slice(0, lastStop + 1) : cut.trim();
  }

  if (answer.length < 20) return null;

  // A fabrication guard that is cheap and catches the common case: if the
  // model named a company that is neither the employer nor in the resume,
  // something was invented.
  const named = answer.match(/\b[A-Z][a-zA-Z]{2,}(?:\s+[A-Z][a-zA-Z]{2,})?\b/g) || [];
  const resumeLower = (resume || "").toLowerCase();
  const companyLower = (job?.company || "").toLowerCase();
  const suspicious = named.filter((n) => {
    const l = n.toLowerCase();
    if (l.length < 4) return false;
    if (companyLower.includes(l) || l.includes(companyLower)) return false;
    if (resumeLower.includes(l)) return false;
    if ((job?.title || "").toLowerCase().includes(l)) return false;
    return /\b(Inc|LLC|Corp|Technologies|Solutions|Systems|Group)\b/.test(n);
  });
  if (suspicious.length) return null;   // let a human handle it rather than risk it

  return { answer, cacheable: !specific };
}
