// ============================================================================
// workday.ts — reaches the careers portals of most large employers.
//
// Target, BlackRock, Salesforce, Nvidia, Walmart, Dell and several thousand
// other large companies do not have bespoke careers sites: they run Workday
// under their own branding. Workday exposes the same JSON search API on every
// tenant, so one fetcher reaches all of them.
//
//   POST https://{tenant}.wd{N}.myworkdayjobs.com/wday/cxs/{tenant}/{site}/jobs
//   body { appliedFacets: {}, limit, offset, searchText }
//
// The hard part is not the API, it is knowing each employer's tenant and site
// id. Those are both in the URL of the company's careers page, so rather than
// maintaining a hand-written registry that silently rots when a company
// changes its site id, the user pastes the careers URL and parseWorkdayUrl
// extracts them.
// ============================================================================

export type WorkdayTarget = {
  tenant: string;   // e.g. "target"
  pod: string;      // e.g. "wd5"
  site: string;     // e.g. "targetcareers"
  name?: string;
};

/**
 * Turn any Workday careers URL into the three values the API needs.
 *
 * Accepts the shapes a person actually copies out of the address bar:
 *   https://target.wd5.myworkdayjobs.com/en-US/targetcareers
 *   https://target.wd5.myworkdayjobs.com/targetcareers/job/Minneapolis/...
 *   target.wd5.myworkdayjobs.com/en-US/targetcareers/
 */
export function parseWorkdayUrl(input: string): WorkdayTarget | null {
  if (!input) return null;
  let url = input.trim();
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  // {tenant}.wd{N}.myworkdayjobs.com — some tenants add a region prefix
  const host = parsed.hostname.toLowerCase();
  const hostMatch = host.match(/^([a-z0-9-]+)\.(wd\d+)\.myworkdayjobs\.com$/);
  if (!hostMatch) return null;
  const [, tenant, pod] = hostMatch;

  // The site id is the first path segment that is not a locale.
  const segments = parsed.pathname.split("/").filter(Boolean);
  const site = segments.find((s) => !/^[a-z]{2}-[A-Z]{2}$/i.test(s));
  if (!site) return null;

  return { tenant, pod, site };
}

/** Build the public URL a human (and the applier) opens for one posting. */
function jobUrl(t: WorkdayTarget, externalPath: string): string {
  const path = externalPath.startsWith("/") ? externalPath : `/${externalPath}`;
  return `https://${t.tenant}.${t.pod}.myworkdayjobs.com/en-US/${t.site}${path}`;
}

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
           "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

async function searchPage(
  t: WorkdayTarget, searchText: string, offset: number, limit: number,
): Promise<{ total: number; postings: any[] }> {
  const endpoint =
    `https://${t.tenant}.${t.pod}.myworkdayjobs.com/wday/cxs/${t.tenant}/${t.site}/jobs`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20_000);
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": UA,
        Origin: `https://${t.tenant}.${t.pod}.myworkdayjobs.com`,
        Referer: `https://${t.tenant}.${t.pod}.myworkdayjobs.com/en-US/${t.site}`,
      },
      body: JSON.stringify({ appliedFacets: {}, limit, offset, searchText }),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    return { total: data.total ?? 0, postings: data.jobPostings ?? [] };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch postings for one employer, for each search term.
 *
 * Workday paginates 20 at a time and large employers have thousands of
 * openings, so this caps pages per term. Searching by term rather than
 * pulling everything keeps the result relevant and the run short.
 */
export async function fetchWorkday(
  t: WorkdayTarget,
  searchTerms: string[],
  opts: { maxPagesPerTerm?: number; pageSize?: number } = {},
): Promise<any[]> {
  const pageSize = opts.pageSize ?? 20;
  const maxPages = opts.maxPagesPerTerm ?? 3;     // 60 postings per term
  const seen = new Set<string>();
  const out: any[] = [];

  for (const term of (searchTerms.length ? searchTerms : [""])) {
    for (let page = 0; page < maxPages; page++) {
      let result;
      try {
        result = await searchPage(t, term, page * pageSize, pageSize);
      } catch {
        break;    // this term failed; try the next rather than aborting the employer
      }

      for (const p of result.postings) {
        const path = p.externalPath ?? "";
        if (!path || seen.has(path)) continue;
        seen.add(path);

        // bulletFields usually carries the requisition id; locationsText is
        // the human-readable location string shown on the card.
        out.push({
          url: jobUrl(t, path),
          apply_url: jobUrl(t, path),
          title: p.title,
          company: t.name ?? t.tenant,
          location: p.locationsText ?? null,
          remote: /remote|work from home|virtual/i.test(p.locationsText ?? ""),
          // Workday's search response has no description; the applier reads
          // the posting page itself, and the scorer works from the title and
          // location until then.
          description: null,
          source: "workday",
          ats: "workday",
          posted_at: null,
        });
      }

      if ((page + 1) * pageSize >= result.total) break;
      await new Promise((r) => setTimeout(r, 400));   // be polite
    }
  }

  return out;
}
