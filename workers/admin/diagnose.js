// Plain-language checks of everything uploads depend on, so a failure names its cause and its fix.
// Never returns or logs a secret's value: only whether it is set, its shape, and what the remote
// service answered.
import { AwsClient } from "aws4fetch";

const GH = "https://api.github.com";
const ghHeaders = (token) => ({
  authorization: `Bearer ${token}`, accept: "application/vnd.github+json",
  "x-github-api-version": "2022-11-28", "user-agent": "portfolio-admin",
});

// Problems pasting a secret: surrounding spaces/newlines or quotes.
function pasteProblem(v) {
  if (v !== v.trim()) return "has spaces or a line break around it";
  if (/^["'].*["']$/.test(v)) return "is wrapped in quotes";
  return null;
}

async function ghMessage(res) {
  try { return (await res.json()).message || ""; } catch { return ""; }
}

// Why GitHub refused to start processing, in words Jonathan's developer can act on.
export function dispatchReason(status, message, repo) {
  if (status === 401) return `GitHub rejected the token (401 "${message}"): GitHub doesn't know this token. It expired, was deleted or regenerated, or GitHub revoked it automatically after seeing it somewhere public. Make a new token and set GITHUB_TOKEN again.`;
  if (status === 404) return `GitHub can't see the repository "${repo}" with this token (404). Either GITHUB_REPO is misspelled, or the token wasn't given access to this repository.`;
  if (status === 403) return `The token can see the repository but isn't allowed to start processing (403 "${message}"). Give the token the permission "Contents: Read and write".`;
  return `GitHub answered ${status}${message ? ` "${message}"` : ""}.`;
}

async function checkGitHub(env) {
  const out = [];
  const add = (name, ok, detail) => out.push({ area: "Processing (GitHub)", name, ok, detail });
  const repo = env.GITHUB_REPO, token = env.GITHUB_TOKEN;

  if (!repo) add("GITHUB_REPO", false, "Not set on the admin. Set it to owner/repository, e.g. yardenEshel/jonathan-cohen-portfolio.");
  else if (pasteProblem(repo)) return add("GITHUB_REPO", false, `The value ${pasteProblem(repo)}. Set it again, exactly owner/repository.`), out;
  else if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) add("GITHUB_REPO", false, `"${repo}" isn't in the form owner/repository (no https://, no .git).`);
  else add("GITHUB_REPO", true, `"${repo}"`);

  if (!token) { add("GITHUB_TOKEN", false, "Not set on the admin."); return out; }
  if (pasteProblem(token)) { add("GITHUB_TOKEN", false, `The value ${pasteProblem(token)}. Set it again without them.`); return out; }
  const kind = token.startsWith("github_pat_") ? "fine-grained token" : token.startsWith("ghp_") ? "classic token" : null;
  if (!kind) { add("GITHUB_TOKEN", false, "Doesn't look like a GitHub token (they start with github_pat_ or ghp_). Something else may have been pasted."); return out; }
  // Full lengths: github_pat_ + 82 characters = 93; ghp_ + 36 = 40. Shorter = cut off when copying.
  const fullLength = kind === "fine-grained token" ? 93 : 40;
  if (token.length !== fullLength) {
    add("GITHUB_TOKEN", false, `The ${kind} is ${token.length} characters, but a complete one is ${fullLength}: part of it was lost when copying. Copy it with GitHub's copy button and set it again.`);
    return out;
  }
  add("GITHUB_TOKEN", true, `Set (${kind}, complete length).`);
  if (out.some((c) => !c.ok)) return out;

  // 1. Can the token see the repository?
  let res;
  try {
    res = await fetch(`${GH}/repos/${repo}`, { headers: ghHeaders(token) });
  } catch (e) {
    add("Reach GitHub", false, `Couldn't reach GitHub: ${String(e)}`);
    return out;
  }
  const expires = res.headers.get("github-authentication-token-expiration");
  if (!res.ok) { add("Token can see the repository", false, dispatchReason(res.status, await ghMessage(res), repo)); return out; }
  await res.body?.cancel();
  add("Token can see the repository", true, expires ? `Yes. The token expires ${expires}.` : "Yes.");
  if (expires && Date.parse(expires) - Date.now() < 14 * 864e5) add("Token expiry", false, `The token expires soon (${expires}). Make a new one before then.`);

  // 2. Can it start processing? A dispatch with an event type no workflow listens to: proves the
  //    permission without starting a run.
  res = await fetch(`${GH}/repos/${repo}/dispatches`, {
    method: "POST", headers: { ...ghHeaders(token), "content-type": "application/json" },
    body: JSON.stringify({ event_type: "setup-check" }),
  });
  if (!res.ok) {
    const needs = res.headers.get("x-accepted-github-permissions");
    add("Token can start processing", false, dispatchReason(res.status, await ghMessage(res), repo) + (needs ? ` (GitHub says it needs: ${needs}.)` : ""));
    return out;
  }
  add("Token can start processing", true, "Yes.");

  // 3. Is the processing workflow on the default branch?
  res = await fetch(`${GH}/repos/${repo}/contents/.github/workflows/encode.yml`, { headers: ghHeaders(token) });
  await res.body?.cancel();
  add("Processing workflow exists", res.ok, res.ok ? ".github/workflows/encode.yml is on the default branch." : `Not found (${res.status}). Push .github/workflows/encode.yml to the default branch.`);
  return out;
}

async function checkStorage(env) {
  const out = [];
  const add = (name, ok, detail) => out.push({ area: "Uploads (R2 storage)", name, ok, detail });
  const shapes = { R2_ACCOUNT_ID: /^[0-9a-f]{32}$/, R2_ACCESS_KEY_ID: /^[0-9a-f]{32}$/, R2_SECRET_ACCESS_KEY: /^[0-9a-f]{64}$/ };
  let bad = false;
  for (const [name, shape] of Object.entries(shapes)) {
    const v = env[name];
    if (!v) { add(name, false, "Not set on the admin."); bad = true; continue; }
    if (pasteProblem(v)) { add(name, false, `The value ${pasteProblem(v)}. Set it again without them.`); bad = true; continue; }
    if (!shape.test(v)) {
      add(name, false, `Doesn't have the expected shape (${shape === shapes.R2_SECRET_ACCESS_KEY ? "64" : "32"} lowercase hex characters, it has ${v.length}). It may be a different value, e.g. the token instead of the key.`);
      bad = true; continue;
    }
    add(name, true, "Set, expected shape.");
  }
  if (bad) return out;
  // A signed request against the bucket, as the browser's upload will be.
  const client = new AwsClient({ accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY, service: "s3", region: "auto" });
  const key = `raw/setup-check-${Date.now()}.txt`;
  const url = `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/portfolio-media/${key}`;
  try {
    const res = await client.fetch(url, { method: "PUT", body: "ok", headers: { "content-type": "text/plain" } });
    const text = res.ok ? "" : await res.text();
    if (res.ok) {
      add("Keys can write to the bucket", true, "Yes (wrote and removed a tiny test file).");
      await env.MEDIA.delete(key);
    } else {
      const code = text.match(/<Code>([^<]+)<\/Code>/)?.[1] || String(res.status);
      const why = {
        InvalidAccessKeyId: "R2_ACCESS_KEY_ID isn't a valid key on this account.",
        SignatureDoesNotMatch: "R2_SECRET_ACCESS_KEY doesn't belong to R2_ACCESS_KEY_ID.",
        AccessDenied: "The key isn't allowed to write to the portfolio-media bucket (give it Object Read & Write on that bucket).",
        NoSuchBucket: "The bucket portfolio-media wasn't found on this account: R2_ACCOUNT_ID may be another account.",
      }[code] || "";
      add("Keys can write to the bucket", false, `R2 refused (${code}). ${why}`);
    }
  } catch (e) {
    add("Keys can write to the bucket", false, `Couldn't reach R2: ${String(e)}. R2_ACCOUNT_ID may be wrong.`);
  }
  return out;
}

export async function checkSetup(env) {
  const checks = [...(await checkStorage(env)), ...(await checkGitHub(env))];
  return { ok: checks.every((c) => c.ok), checks };
}
