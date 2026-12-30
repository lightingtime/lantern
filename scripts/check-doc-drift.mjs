#!/usr/bin/env node
/**
 * Code that a current doc explains does not change without the doc.
 *
 * `scripts/doc-drift.json` pairs code paths with the doc that explains them.
 * For the change under test (a pull request, a push to main, or your working
 * tree), any rule whose code changed while none of its docs did is reported —
 * unless the PR description or a commit message carries
 *
 *   Docs-Unchanged: <rule id> — <why the doc is still right>
 *
 * which is the way to say "I read the doc, it still holds". On main the line is
 * also read from the description of the pull request each pushed commit merged:
 * the squash commit does not carry the description, so a pull request that
 * passed would otherwise turn main red. The merge queue reads the descriptions
 * of the pull requests it is about to land the same way.
 *
 *   node scripts/check-doc-drift.mjs                    your branch vs origin/main, working tree included
 *   node scripts/check-doc-drift.mjs --event <file>     CI: a pull_request, merge_group or push event payload
 *   node scripts/check-doc-drift.mjs --files a b ...    just these paths (tests, dry runs)
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const git = (...args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
const tryGit = (...args) => {
  try {
    return git(...args);
  } catch {
    return null;
  }
};
const lines = (text) => (text ? text.split("\n").map((l) => l.trim()).filter(Boolean) : []);

/** `**` any depth, `*` one segment. */
export function globToRegExp(glob) {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      out += glob[i + 2] === "/" ? "(?:.*/)?" : ".*";
      i += glob[i + 2] === "/" ? 2 : 1;
    } else if (c === "*") out += "[^/]*";
    else out += c.replace(/[.+^${}()|[\]\\?]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

const matchesAny = (file, globs = []) => globs.some((g) => globToRegExp(g).test(file));

/** `Docs-Unchanged: id — reason` lines → id → reason. A bare id with no reason does not count. */
export function overrides(text) {
  const found = new Map();
  for (const m of (text ?? "").matchAll(/^\s*Docs-Unchanged\s*:\s*([\w-]+)\s*(?:[—–:-]+\s*)?(.*)$/gim)) {
    if (m[2].trim().length >= 8) found.set(m[1].toLowerCase(), m[2].trim());
  }
  return found;
}

/** Rules whose code changed and whose docs did not, minus the ones excused. */
export function drift(rules, changed, excused) {
  const out = [];
  for (const rule of rules) {
    const code = changed.filter((f) => matchesAny(f, rule.code) && !matchesAny(f, rule.except));
    if (!code.length) continue;
    if (changed.some((f) => rule.docs.includes(f))) continue;
    if (excused.has(rule.id.toLowerCase())) continue;
    out.push({ rule, code });
  }
  return out;
}

const DOC_REF = /docs\/[A-Za-z0-9_.\/-]+?\.(?:md|html)\b/g;

/**
 * Whether a diff does nothing but repoint `docs/…` paths (a doc moved into
 * `archive/` and `check-docs --fix` followed it). That is not a change to the
 * code, so it owes its paired doc nothing.
 */
export function refsOnly(diff) {
  const removed = [];
  const added = [];
  for (const line of (diff ?? "").split("\n")) {
    if (line.startsWith("---") || line.startsWith("+++")) continue;
    if (line.startsWith("-")) removed.push(line.slice(1));
    else if (line.startsWith("+")) added.push(line.slice(1));
  }
  if (!removed.length || removed.length !== added.length) return false;
  const norm = (l) => l.replace(DOC_REF, "docs/…").trim();
  const a = removed.map(norm).sort();
  const b = added.map(norm).sort();
  return a.every((l, i) => l === b[i]) && removed.some((l, i) => l !== added[i]);
}

/**
 * Descriptions of the pull requests that `shas` are the merge commits of.
 * `pullsFor(sha)` lists the pull requests GitHub ties to a commit; one that only
 * contains it (still open, or merged as another commit) has no say here. A
 * failed lookup adds nothing, so the check then stays red rather than passing.
 */
export async function mergedNotes(shas, pullsFor) {
  const notes = [];
  for (const sha of shas) {
    try {
      for (const pr of await pullsFor(sha)) {
        if (pr.merged_at && pr.merge_commit_sha === sha) notes.push(`${pr.title ?? ""}\n${pr.body ?? ""}`);
      }
    } catch (error) {
      console.error(`doc drift: could not read the pull request of ${sha.slice(0, 7)} (${error.message})`);
    }
  }
  return notes.join("\n");
}

/**
 * The pull requests a merge-queue group lands: the one its branch is named
 * after, and the `(#12)` that ends the title of each commit on it.
 */
export function queuedPulls(headRef, titles) {
  const numbers = [headRef?.match(/\/pr-(\d+)-[0-9a-f]+$/)?.[1], ...titles.map((title) => title.match(/\(#(\d+)\)$/)?.[1])];
  return [...new Set(numbers.filter(Boolean).map(Number))];
}

/** Their descriptions. As in `mergedNotes`, a failed lookup adds nothing. */
export async function queuedNotes(numbers, pull) {
  const notes = [];
  for (const number of numbers) {
    try {
      const pr = await pull(number);
      notes.push(`${pr.title ?? ""}\n${pr.body ?? ""}`);
    } catch (error) {
      console.error(`doc drift: could not read pull request #${number} (${error.message})`);
    }
  }
  return notes.join("\n");
}

const pullsFromGitHub = (sha) => fromGitHub(`commits/${sha}/pulls`);
const pullFromGitHub = (number) => fromGitHub(`pulls/${number}`);

async function fromGitHub(path) {
  const { GITHUB_API_URL = "https://api.github.com", GITHUB_REPOSITORY, GITHUB_TOKEN } = process.env;
  const response = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/${path}`, {
    headers: { accept: "application/vnd.github+json", ...(GITHUB_TOKEN ? { authorization: `Bearer ${GITHUB_TOKEN}` } : {}) },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function fromEvent(path) {
  const event = JSON.parse(readFileSync(path, "utf8"));
  if (event.pull_request) {
    // actions/checkout puts the PR's merge commit at HEAD; its first parent is the base.
    const base = tryGit("rev-parse", "HEAD^1") ?? (tryGit("fetch", "--no-tags", "--depth=1", "origin", event.pull_request.base.sha), event.pull_request.base.sha);
    return {
      label: `PR #${event.pull_request.number}`,
      changed: lines(git("diff", "--name-only", base, "HEAD")),
      range: [base, "HEAD"],
      notes: `${event.pull_request.title ?? ""}\n${event.pull_request.body ?? ""}`,
    };
  }
  if (event.merge_group) {
    const { base_sha: base, head_sha: head, head_ref: ref } = event.merge_group;
    const queued = queuedPulls(ref, lines(git("log", "--format=%s", `${base}..${head}`)));
    return {
      label: `merge queue, ${queued.map((n) => `PR #${n}`).join(", ")}`,
      changed: lines(git("diff", "--name-only", base, head)),
      range: [base, head],
      notes: git("log", "--format=%B", `${base}..${head}`),
      queued,
    };
  }
  const before = event.before;
  if (!before || /^0+$/.test(before)) return { label: "push", changed: [], notes: "" };
  if (!tryGit("cat-file", "-e", `${before}^{commit}`)) tryGit("fetch", "--no-tags", "--depth=1", "origin", before);
  return {
    label: `push ${before.slice(0, 7)}..${(event.after ?? "HEAD").slice(0, 7)}`,
    changed: lines(git("diff", "--name-only", before, event.after ?? "HEAD")),
    range: [before, event.after ?? "HEAD"],
    notes: (event.commits ?? []).map((c) => c.message).join("\n"),
    merged: (event.commits ?? []).map((c) => c.id),
  };
}

function fromWorkingTree() {
  const upstream = tryGit("rev-parse", "--verify", "--quiet", "origin/main") ? "origin/main" : "HEAD~1";
  const base = tryGit("merge-base", "HEAD", upstream) ?? upstream;
  return {
    label: `working tree vs ${upstream}`,
    changed: [...new Set([
      ...lines(tryGit("diff", "--name-only", base)),
      ...lines(tryGit("ls-files", "--others", "--exclude-standard")),
    ])],
    notes: tryGit("log", `${base}..HEAD`, "--format=%B") ?? "",
    range: [base],
  };
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const args = process.argv.slice(2);
  const eventAt = args.indexOf("--event");
  const filesAt = args.indexOf("--files");
  const change = eventAt >= 0
    ? fromEvent(args[eventAt + 1])
    : filesAt >= 0
      ? { label: "given files", changed: args.slice(filesAt + 1), notes: "" }
      : fromWorkingTree();
  const { rules } = JSON.parse(readFileSync(join(ROOT, "scripts/doc-drift.json"), "utf8"));
  // Paired code whose only change is a repointed doc path has not changed.
  const paired = (file) => rules.some((r) => matchesAny(file, r.code) && !matchesAny(file, r.except));
  const changed = change.range
    ? change.changed.filter((file) => !(paired(file) && refsOnly(tryGit("diff", "-U0", ...change.range, "--", file))))
    : change.changed;
  let found = drift(rules, changed, overrides(change.notes));
  if (found.length && change.merged?.length) {
    found = drift(rules, changed, overrides(`${change.notes}\n${await mergedNotes(change.merged, pullsFromGitHub)}`));
  }
  if (found.length && change.queued?.length) {
    found = drift(rules, changed, overrides(`${change.notes}\n${await queuedNotes(change.queued, pullFromGitHub)}`));
  }
  if (!found.length) {
    console.log(`doc drift: ${change.label} — ${change.changed.length} file(s) changed, every paired doc moved with its code.`);
  } else {
    console.error(`doc drift: ${change.label} changes code that a current doc explains, without the doc.\n`);
    for (const { rule, code } of found) {
      console.error(`[${rule.id}] ${rule.why}`);
      for (const file of code.slice(0, 6)) console.error(`  changed: ${file}`);
      if (code.length > 6) console.error(`  … and ${code.length - 6} more`);
      console.error(`  doc:     ${rule.docs.join(" or ")}`);
      console.error(`  → Update the doc in this change so it still says what the code does.`);
      console.error(`    If it already does, add this line to the PR description (or the commit message):`);
      console.error(`      Docs-Unchanged: ${rule.id} — <why the doc is still right>\n`);
    }
    console.error("Rules: scripts/doc-drift.json. Why this exists: docs/README.md.");
    process.exitCode = 1;
  }
}
