import fs from "fs";
import fetch from "node-fetch";

const PSI_API_KEY = process.env.PSI_API_KEY;
const ASANA_ACCESS_TOKEN = process.env.ASANA_ACCESS_TOKEN;
const ASANA_PROJECT_GID = process.env.ASANA_PROJECT_GID;

if (!PSI_API_KEY) {
  throw new Error("Missing PSI_API_KEY secret.");
}

const urls = JSON.parse(fs.readFileSync("./config/urls.json", "utf8"));
const thresholds = JSON.parse(fs.readFileSync("./config/thresholds.json", "utf8"));

async function getPsi(url, strategy = "mobile") {
  const endpoint = new URL("https://www.googleapis.com/pagespeedonline/v5/runPagespeed");
  endpoint.searchParams.set("url", url);
  endpoint.searchParams.set("strategy", strategy);
  endpoint.searchParams.set("category", "performance");
  endpoint.searchParams.set("key", PSI_API_KEY);

  const res = await fetch(endpoint.toString());
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`PSI request failed for ${url} (${strategy}): ${res.status} ${body}`);
  }

  return res.json();
}

function parseMetrics(data) {
  const lighthouse = data?.lighthouseResult;
  const audits = lighthouse?.audits || {};

  return {
    performanceScore: Math.round(((lighthouse?.categories?.performance?.score ?? 0) * 100)),
    lcpMs: audits["largest-contentful-paint"]?.numericValue ?? 0,
    cls: audits["cumulative-layout-shift"]?.numericValue ?? 0,
    tbtMs: audits["total-blocking-time"]?.numericValue ?? 0,
    opportunities: extractTopOpportunities(audits)
  };
}

function extractTopOpportunities(audits) {
  const candidates = [
    "render-blocking-resources",
    "unused-javascript",
    "unused-css-rules",
    "offscreen-images",
    "unminified-css",
    "unminified-javascript",
    "server-response-time",
    "uses-optimized-images",
    "uses-webp-images",
    "uses-text-compression"
  ];

  return candidates
    .map((id) => {
      const audit = audits[id];
      if (!audit) return null;

      return {
        id,
        title: audit.title || id,
        score: audit.score,
        displayValue: audit.displayValue || ""
      };
    })
    .filter(Boolean)
    .filter((item) => item.score !== null && item.score < 0.9)
    .slice(0, 5);
}

function findIssues(metrics) {
  const issues = [];

  if (metrics.performanceScore < thresholds.performanceScore) {
    issues.push(`Performance score below threshold: ${metrics.performanceScore} < ${thresholds.performanceScore}`);
  }

  if (metrics.lcpMs > thresholds.lcpMs) {
    issues.push(`LCP above threshold: ${Math.round(metrics.lcpMs)}ms > ${thresholds.lcpMs}ms`);
  }

  if (metrics.cls > thresholds.cls) {
    issues.push(`CLS above threshold: ${metrics.cls} > ${thresholds.cls}`);
  }

  if (metrics.tbtMs > thresholds.tbtMs) {
    issues.push(`TBT above threshold: ${Math.round(metrics.tbtMs)}ms > ${thresholds.tbtMs}ms`);
  }

  return issues;
}

function formatAsanaNotes(url, strategy, metrics, issues) {
  const lines = [
    `URL: ${url}`,
    `Strategy: ${strategy}`,
    "",
    "Metrics:",
    `- Performance Score: ${metrics.performanceScore}`,
    `- LCP: ${Math.round(metrics.lcpMs)}ms`,
    `- CLS: ${metrics.cls}`,
    `- TBT: ${Math.round(metrics.tbtMs)}ms`,
    "",
    "Threshold breaches:",
    ...issues.map((issue) => `- ${issue}`),
    ""
  ];

  if (metrics.opportunities.length > 0) {
    lines.push("Top Lighthouse opportunities:");
    metrics.opportunities.forEach((opp) => {
      const tail = opp.displayValue ? ` (${opp.displayValue})` : "";
      lines.push(`- ${opp.title}${tail}`);
    });
    lines.push("");
  }

  lines.push("Source: Automated weekly PageSpeed Insights check via GitHub Actions.");

  return lines.join("\n");
}

async function createAsanaTask(url, strategy, metrics, issues) {
  if (!ASANA_ACCESS_TOKEN || !ASANA_PROJECT_GID) {
    console.log("Skipping Asana task creation because ASANA_ACCESS_TOKEN or ASANA_PROJECT_GID is missing.");
    return;
  }

  const body = {
    data: {
      name: `Website performance issue: ${url} (${strategy})`,
      notes: formatAsanaNotes(url, strategy, metrics, issues),
      projects: [ASANA_PROJECT_GID]
    }
  };

  const res = await fetch("https://app.asana.com/api/1.0/tasks", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ASANA_ACCESS_TOKEN}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Failed to create Asana task: ${res.status} ${text}`);
  }

  const json = await res.json();
  console.log(`Created Asana task for ${url} (${strategy}) with gid: ${json?.data?.gid}`);
}

async function run() {
  for (const url of urls) {
    for (const strategy of ["mobile", "desktop"]) {
      try {
        console.log(`Checking ${url} (${strategy})...`);

        const psiData = await getPsi(url, strategy);
        const metrics = parseMetrics(psiData);
        const issues = findIssues(metrics);

        console.log(JSON.stringify({ url, strategy, metrics }, null, 2));

        if (issues.length > 0) {
          await createAsanaTask(url, strategy, metrics, issues);
        } else {
          console.log(`No threshold breaches for ${url} (${strategy}).`);
        }
      } catch (error) {
        console.error(`Error checking ${url} (${strategy}): ${error.message}`);
      }
    }
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
