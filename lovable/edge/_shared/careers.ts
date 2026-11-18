// ============================================================================
// careers.ts — turn any employer careers URL into something we can pull from.
//
// The point of this file: you should be able to find a company you want to
// work for, copy the URL of its careers page, paste it in, and have the
// system start pulling its openings. No registry to maintain, no site ids to
// look up, no guessing.
//
// Large employers almost never build their own application system. They rent
// one and brand it. So "Target's careers portal" is a Workday tenant,
// "Stripe's" is a Greenhouse board, and so on. Detecting which one a URL
// belongs to is the whole job.
// ============================================================================

export type AtsTarget = {
  ats: "workday" | "greenhouse" | "lever" | "ashby" | "workable" | "smartrecruiters";
  token: string;          // board token, or workday tenant
  site?: string;          // workday site id
  pod?: string;           // workday pod, e.g. "wd5"
  name?: string;
};

/**
 * Detect the ATS behind a careers URL and extract what the API needs.
 * Returns null when the URL is not a recognized ATS — a company homepage,
 * a LinkedIn listing, or anything else we cannot pull from.
 */
export function parseCareersUrl(input: string, name?: string): AtsTarget | null {
  if (!input) return null;
  let raw = input.trim();
  if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;

  let u: URL;
  try { u = new URL(raw); } catch { return null; }

  const host = u.hostname.toLowerCase();
  const seg = u.pathname.split("/").filter(Boolean);
  const notLocale = (s: string) => !/^[a-z]{2}-[A-Z]{2}$/i.test(s);

  // --- Workday: {tenant}.wd{N}.myworkdayjobs.com/{locale}/{site} ---
  const wd = host.match(/^([a-z0-9-]+)\.(wd\d+)\.myworkdayjobs\.com$/);
  if (wd) {
    const site = seg.find(notLocale);
    if (!site) return null;
    return { ats: "workday", token: wd[1], pod: wd[2], site, name };
  }

  // --- Greenhouse: boards.greenhouse.io/{token} or job-boards.greenhouse.io/{token} ---
  if (host.endsWith("greenhouse.io")) {
    const token = seg.find(notLocale);
    if (!token || token === "embed") return null;
    return { ats: "greenhouse", token, name };
  }

  // --- Lever: jobs.lever.co/{token} ---
  if (host.endsWith("lever.co")) {
    const token = seg[0];
    if (!token) return null;
    return { ats: "lever", token, name };
  }

  // --- Ashby: jobs.ashbyhq.com/{token} ---
  if (host.endsWith("ashbyhq.com")) {
    const token = seg[0];
    if (!token) return null;
    return { ats: "ashby", token, name };
  }

  // --- Workable: apply.workable.com/{token} or {token}.workable.com ---
  if (host.endsWith("workable.com")) {
    const sub = host.replace(".workable.com", "");
    if (sub && sub !== "apply" && sub !== "www") {
      return { ats: "workable", token: sub, name };
    }
    const token = seg.find((s) => notLocale(s) && s !== "j");
    if (!token) return null;
    return { ats: "workable", token, name };
  }

  // --- SmartRecruiters: careers.smartrecruiters.com/{token} ---
  if (host.endsWith("smartrecruiters.com")) {
    const token = seg[0];
    if (!token) return null;
    return { ats: "smartrecruiters", token, name };
  }

  return null;
}

/**
 * What to tell someone whose URL we could not use.
 *
 * A company homepage is the common case, and "invalid URL" is useless advice
 * there — the fix is to click through to the actual job listings page, which
 * is where the ATS hostname appears.
 */
export function explainUnrecognized(input: string): string {
  const lower = (input || "").toLowerCase();
  if (lower.includes("linkedin.com")) {
    return "That is a LinkedIn listing. Open the company's own careers page " +
           "instead — the apply button on LinkedIn usually leads there.";
  }
  if (lower.includes("indeed.com") || lower.includes("ziprecruiter")) {
    return "That is a job board listing, not the employer's own portal. " +
           "Follow it through to the company's careers site and use that URL.";
  }
  if (/^https?:\/\/(www\.)?[a-z0-9-]+\.(com|org|net)\/?$/i.test(input.trim())) {
    return "That is the company homepage. Click through to its jobs or " +
           "careers page, then copy the URL once you can see job listings.";
  }
  return "Not a recognized careers portal. Supported: Workday, Greenhouse, " +
         "Lever, Ashby, Workable and SmartRecruiters — which covers most " +
         "large employers. Open the company's job listings page and copy " +
         "that URL; the portal name appears in the address.";
}

// ---------------------------------------------------------------------------
// Distance
// ---------------------------------------------------------------------------

/** Great-circle distance in miles. */
export function milesBetween(
  lat1: number, lon1: number, lat2: number, lon2: number,
): number {
  const R = 3958.8;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

/**
 * Geocode a place name, caching every result forever.
 *
 * Uses OpenStreetMap's Nominatim, which is free but asks for at most one
 * request per second and a real contact header. Job locations repeat heavily
 * — thousands of postings resolve to a few hundred towns — so the cache turns
 * this from a bottleneck into a handful of lookups per run.
 */
export async function geocode(
  supabase: any, place: string,
): Promise<{ lat: number; lon: number } | null> {
  const key = place.trim().toLowerCase().replace(/\s+/g, " ");
  if (!key) return null;

  const { data: hit } = await supabase
    .from("geo_cache").select("lat,lon,found").eq("place", key).maybeSingle();
  if (hit) return hit.found ? { lat: hit.lat, lon: hit.lon } : null;

  let result: { lat: number; lon: number } | null = null;
  try {
    const url = new URL("https://nominatim.openstreetmap.org/search");
    url.searchParams.set("q", place);
    url.searchParams.set("format", "json");
    url.searchParams.set("limit", "1");

    const res = await fetch(url.toString(), {
      headers: {
        "User-Agent": "ApplyPilot/1.0 (personal job search tool)",
        Accept: "application/json",
      },
    });
    if (res.ok) {
      const arr = await res.json();
      if (Array.isArray(arr) && arr[0]?.lat && arr[0]?.lon) {
        result = { lat: parseFloat(arr[0].lat), lon: parseFloat(arr[0].lon) };
      }
    }
  } catch { /* cache the miss below so we do not retry it every run */ }

  // Cache misses too — an unparseable location string stays unparseable, and
  // re-querying it every run would waste the rate limit on nothing.
  await supabase.from("geo_cache").upsert({
    place: key,
    lat: result?.lat ?? null,
    lon: result?.lon ?? null,
    found: !!result,
  }, { onConflict: "place" });

  await new Promise((r) => setTimeout(r, 1100));   // Nominatim: 1 req/sec
  return result;
}

/**
 * Pull a geocodable place out of a messy job location string.
 *
 * ATS location fields look like "Freehold, NJ, United States",
 * "US-NJ-Freehold", "Multiple Locations", "Remote - US". Feeding the raw
 * string to a geocoder mostly fails; this keeps the part that resolves.
 */
export function cleanLocation(raw?: string | null): string | null {
  if (!raw) return null;
  let s = raw.trim();
  if (!s || /^(remote|anywhere|multiple locations|various)/i.test(s)) return null;

  s = s.replace(/\s*\(.*?\)\s*/g, " ")            // drop parentheticals
       .replace(/\b(remote|hybrid|on-?site|flexible)\b/gi, " ")
       .replace(/\s*[-–—]\s*/g, ", ")
       .replace(/\s{2,}/g, " ")
       .trim()
       .replace(/^,|,$/g, "")
       .trim();

  // "US, NJ, Freehold" -> "Freehold, NJ" reads better to a geocoder
  const parts = s.split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length >= 2 && /^(us|usa|united states)$/i.test(parts[0])) {
    parts.shift();
    if (parts.length >= 2) return `${parts[parts.length - 1]}, ${parts[0]}`;
  }
  return parts.join(", ") || null;
}
