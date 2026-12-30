
import fs from "node:fs";
import path from "node:path";

const TOKEN = process.env.GITHUB_TOKEN;
const USERNAME = process.env.GITHUB_USERNAME || "Ahmad-Ali-AK";
const OUT_DIR = path.resolve("assets");

if (!TOKEN) {
  throw new Error("Missing GITHUB_TOKEN environment variable.");
}

const THEMES = {
  light: {
    title: "#0969da",
    text: "#1f2328",
    muted: "#59636e",
    accent: "#0969da",
    streak: "#e36209",
    track: "#eaeef2",
    divider: "#d1d9e0",
  },
  dark: {
    title: "#58a6ff",
    text: "#e6edf3",
    muted: "#8b949e",
    accent: "#58a6ff",
    streak: "#f78166",
    track: "#21262d",
    divider: "#30363d",
  },
};

const FONT =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif';

const escapeXml = (s) =>
  String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

const truncate = (s, max) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const fmtNum = (n) => n.toLocaleString("en-US");

const fmtDate = (iso, opts = { month: "short", day: "numeric", year: "numeric" }) => {
  if (!iso) return "—";
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", {
    ...opts,
    timeZone: "UTC",
  });
};

const fmtRange = (start, end) => {
  if (!start || !end) return "No activity yet";
  if (start === end) return fmtDate(start);
  const sYear = start.slice(0, 4);
  const eYear = end.slice(0, 4);
  if (sYear === eYear) {
    return `${fmtDate(start, { month: "short", day: "numeric" })} - ${fmtDate(end)}`;
  }
  return `${fmtDate(start, { month: "short", day: "numeric", year: "2-digit" })} - ${fmtDate(end, { month: "short", day: "numeric", year: "2-digit" })}`;
};

async function graphql(query, variables) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
      "User-Agent": "github-stats-generator",
    },
    body: JSON.stringify({ query, variables }),
  });

  const json = await res.json();
  if (!res.ok || json.errors?.length) {
    throw new Error(
      `GitHub GraphQL error (${res.status}): ${JSON.stringify(json.errors || json)}`
    );
  }
  return json.data;
}

async function fetchUserAndRepos(login) {
  let cursor = null;
  let meta = null;
  const repos = [];

  while (true) {
    const data = await graphql(
      `query ($login: String!, $cursor: String) {
        user(login: $login) {
          name
          login
          createdAt
          pullRequests { totalCount }
          issues { totalCount }
          repositoriesContributedTo(
            first: 1
            contributionTypes: [COMMIT, ISSUE, PULL_REQUEST, REPOSITORY]
          ) { totalCount }
          repositories(
            first: 100
            after: $cursor
            ownerAffiliations: OWNER
            isFork: false
            privacy: PUBLIC
          ) {
            pageInfo { hasNextPage endCursor }
            nodes {
              stargazerCount
              languages(first: 10, orderBy: { field: SIZE, direction: DESC }) {
                edges {
                  size
                  node { name color }
                }
              }
            }
          }
        }
      }`,
      { login, cursor }
    );

    if (!data?.user) {
      throw new Error(`GitHub user "${login}" not found.`);
    }

    if (!meta) {
      meta = {
        name: data.user.name || data.user.login,
        login: data.user.login,
        createdAt: data.user.createdAt,
        totalPRs: data.user.pullRequests.totalCount,
        totalIssues: data.user.issues.totalCount,
        contributedTo: data.user.repositoriesContributedTo.totalCount,
      };
    }

    repos.push(...data.user.repositories.nodes);
    if (!data.user.repositories.pageInfo.hasNextPage) break;
    cursor = data.user.repositories.pageInfo.endCursor;
  }

  return { meta, repos };
}

async function fetchAllContributions(login, createdAt) {
  const startYear = new Date(createdAt).getUTCFullYear();
  const now = new Date();
  const currentYear = now.getUTCFullYear();
  const dayMap = new Map();
  let totalCommits = 0;

  for (let year = startYear; year <= currentYear; year++) {
    const from = `${year}-01-01T00:00:00Z`;
    const to =
      year === currentYear ? now.toISOString() : `${year}-12-31T23:59:59Z`;

    const data = await graphql(
      `query ($login: String!, $from: DateTime!, $to: DateTime!) {
        user(login: $login) {
          contributionsCollection(from: $from, to: $to) {
            totalCommitContributions
            restrictedContributionsCount
            contributionCalendar {
              weeks {
                contributionDays {
                  date
                  contributionCount
                }
              }
            }
          }
        }
      }`,
      { login, from, to }
    );

    const col = data.user.contributionsCollection;
    totalCommits +=
      col.totalCommitContributions + col.restrictedContributionsCount;

    for (const week of col.contributionCalendar.weeks) {
      for (const day of week.contributionDays) {
        dayMap.set(day.date, day.contributionCount);
      }
    }
  }

  const days = [...dayMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, count]) => ({ date, count }));

  return { days, totalCommits };
}

function aggregateLanguages(repos, limit = 6) {
  const map = new Map();
  for (const repo of repos) {
    for (const edge of repo.languages?.edges || []) {
      const name = edge.node.name;
      const entry = map.get(name) || {
        name,
        size: 0,
        color: edge.node.color || "#8b949e",
      };
      entry.size += edge.size;
      map.set(name, entry);
    }
  }

  const top = [...map.values()].sort((a, b) => b.size - a.size).slice(0, limit);
  const totalSize = top.reduce((sum, l) => sum + l.size, 0) || 1;
  return top.map((l) => ({ ...l, pct: (l.size / totalSize) * 100 }));
}

function computeStreaks(days) {
  let total = 0;
  let longest = 0;
  let longestStart = null;
  let longestEnd = null;
  let run = 0;
  let runStart = null;

  for (const { date, count } of days) {
    total += count;
    if (count > 0) {
      if (run === 0) runStart = date;
      run++;
      if (run > longest) {
        longest = run;
        longestStart = runStart;
        longestEnd = date;
      }
    } else {
      run = 0;
      runStart = null;
    }
  }

  let current = 0;
  let currentStart = null;
  let currentEnd = null;
  let i = days.length - 1;
  if (i >= 0 && days[i].count === 0) i--;
  if (i >= 0 && days[i].count > 0) {
    currentEnd = days[i].date;
    while (i >= 0 && days[i].count > 0) {
      currentStart = days[i].date;
      current++;
      i--;
    }
  }

  return {
    total,
    firstDate: days.find((d) => d.count > 0)?.date || days[0]?.date || null,
    current,
    currentStart,
    currentEnd,
    longest,
    longestStart,
    longestEnd,
  };
}

function renderStats(stats, t) {
  const rows = [
    ["Total Stars Earned", fmtNum(stats.totalStars)],
    ["Total Commits", fmtNum(stats.totalCommits)],
    ["Total PRs", fmtNum(stats.totalPRs)],
    ["Total Issues", fmtNum(stats.totalIssues)],
    ["Contributed To", fmtNum(stats.contributedTo)],
  ];

  const rowsSvg = rows
    .map(([label, value], idx) => {
      const y = 62 + idx * 22;
      return `
  <text x="20" y="${y}" font-size="13" font-weight="500" fill="${t.muted}">${escapeXml(label)}</text>
  <text x="400" y="${y}" font-size="13" font-weight="700" fill="${t.text}" text-anchor="end">${escapeXml(value)}</text>`;
    })
    .join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="420" height="175" viewBox="0 0 420 175" role="img" aria-label="${escapeXml(stats.login)} GitHub stats">
  <style>text { font-family: ${FONT}; }</style>
  <text x="20" y="32" font-size="16" font-weight="700" fill="${t.title}">${escapeXml(truncate(stats.name, 24))}&apos;s GitHub Stats</text>${rowsSvg}
</svg>
`;
}

function renderTopLangs(langs, t) {
  const barWidth = 300;
  let offset = 0;

  const segments = langs
    .map((lang, idx) => {
      const w =
        idx === langs.length - 1
          ? Math.max(0, barWidth - offset)
          : Math.round((lang.pct / 100) * barWidth * 100) / 100;
      const seg = `<rect x="${20 + offset}" y="48" width="${w}" height="10" fill="${escapeXml(lang.color)}" />`;
      offset += w;
      return seg;
    })
    .join("\n    ");

  const legend = langs
    .map((lang, idx) => {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      const x = 20 + col * 155;
      const y = 84 + row * 28;
      const label = `${truncate(lang.name, 13)} ${lang.pct.toFixed(1)}%`;
      return `
  <circle cx="${x + 5}" cy="${y - 4}" r="4.5" fill="${escapeXml(lang.color)}" />
  <text x="${x + 16}" y="${y}" font-size="12" font-weight="500" fill="${t.text}">${escapeXml(label)}</text>`;
    })
    .join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="340" height="175" viewBox="0 0 340 175" role="img" aria-label="Most used languages">
  <style>text { font-family: ${FONT}; }</style>
  <defs>
    <clipPath id="lang-bar-clip">
      <rect x="20" y="48" width="${barWidth}" height="10" rx="5" />
    </clipPath>
  </defs>
  <text x="20" y="32" font-size="16" font-weight="700" fill="${t.title}">Most Used Languages</text>
  <rect x="20" y="48" width="${barWidth}" height="10" rx="5" fill="${t.track}" />
  <g clip-path="url(#lang-bar-clip)">
    ${segments}
  </g>${legend || `\n  <text x="20" y="92" font-size="12" fill="${t.muted}">No language data yet</text>`}
</svg>
`;
}

function renderStreak(streak, t) {
  const totalRange = streak.firstDate
    ? `${fmtDate(streak.firstDate)} - Present`
    : "No activity yet";
  const currentRange = fmtRange(streak.currentStart, streak.currentEnd);
  const longestRange = fmtRange(streak.longestStart, streak.longestEnd);

  return `<svg xmlns="http://www.w3.org/2000/svg" width="495" height="175" viewBox="0 0 495 175" role="img" aria-label="GitHub contribution streak">
  <style>text { font-family: ${FONT}; }</style>
  <line x1="165" y1="26" x2="165" y2="149" stroke="${t.divider}" stroke-width="1" />
  <line x1="330" y1="26" x2="330" y2="149" stroke="${t.divider}" stroke-width="1" />

  <text x="82.5" y="71" font-size="24" font-weight="700" fill="${t.text}" text-anchor="middle">${escapeXml(fmtNum(streak.total))}</text>
  <text x="82.5" y="116" font-size="12" font-weight="600" fill="${t.muted}" text-anchor="middle">Total Contributions</text>
  <text x="82.5" y="136" font-size="10" fill="${t.muted}" text-anchor="middle">${escapeXml(totalRange)}</text>

  <circle cx="247.5" cy="62" r="32" fill="none" stroke="${t.streak}" stroke-width="3.5" />
  <text x="247.5" y="70" font-size="24" font-weight="700" fill="${t.text}" text-anchor="middle">${escapeXml(fmtNum(streak.current))}</text>
  <text x="247.5" y="116" font-size="12" font-weight="700" fill="${t.streak}" text-anchor="middle">Current Streak</text>
  <text x="247.5" y="136" font-size="10" fill="${t.muted}" text-anchor="middle">${escapeXml(currentRange)}</text>

  <text x="412.5" y="71" font-size="24" font-weight="700" fill="${t.text}" text-anchor="middle">${escapeXml(fmtNum(streak.longest))}</text>
  <text x="412.5" y="116" font-size="12" font-weight="600" fill="${t.muted}" text-anchor="middle">Longest Streak</text>
  <text x="412.5" y="136" font-size="10" fill="${t.muted}" text-anchor="middle">${escapeXml(longestRange)}</text>
</svg>
`;
}

async function main() {
  const { meta, repos } = await fetchUserAndRepos(USERNAME);
  const { days, totalCommits } = await fetchAllContributions(
    USERNAME,
    meta.createdAt
  );

  const stats = {
    name: meta.name,
    login: meta.login,
    totalStars: repos.reduce((sum, r) => sum + (r.stargazerCount || 0), 0),
    totalCommits,
    totalPRs: meta.totalPRs,
    totalIssues: meta.totalIssues,
    contributedTo: meta.contributedTo,
  };
  const langs = aggregateLanguages(repos, 6);
  const streak = computeStreaks(days);

  fs.mkdirSync(OUT_DIR, { recursive: true });
  for (const [mode, palette] of Object.entries(THEMES)) {
    fs.writeFileSync(
      path.join(OUT_DIR, `stats-${mode}.svg`),
      renderStats(stats, palette)
    );
    fs.writeFileSync(
      path.join(OUT_DIR, `top-langs-${mode}.svg`),
      renderTopLangs(langs, palette)
    );
    fs.writeFileSync(
      path.join(OUT_DIR, `streak-${mode}.svg`),
      renderStreak(streak, palette)
    );
  }

  console.log(`Generated 6 SVG cards for ${USERNAME} in ${OUT_DIR}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
