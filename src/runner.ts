import { execSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ArmResult, ComparisonResult, Condition, Config, DiffStats, ReviewPass, ReviewRound, ReviewSpec, RunResult, TokenUsage, UnblockedCall } from "./types.ts";
import { createWorktree, noPushEnv, removeWorktree } from "./worktree.ts";
import { AGENTS } from "./agents/index.ts";
import { engineEnv, readEngineCalls } from "./engine/shim.ts";
import { discountEngineTime, ENGINE_CALL_CAP_MS } from "./engine/discount.ts";
import { parseStreamJson } from "./transcript.ts";
import { printReport, writeJsonResult, writeHtmlReport, writeBatchSummary } from "./report.ts";
import { estimateCost, formatCost, formatDiffSummary, formatDuration, log, type CacheWriteTier } from "./util.ts";
import { git, isAncestor, snapshotRefs, tryGit } from "./git.ts";
import { attribute } from "./attribution.ts";
import { applyTieBreaker, assessQuality } from "./quality.ts";
import { reviseRequirements } from "./revision.ts";
import { computeContextEffect, writeTldr } from "./context-effect.ts";
import { assessImpact } from "./impact.ts";
import { economics } from "./economics.ts";
import { adjudicateDisputes, applyWaivers, disputedSection, extractRequirements, fixPrompt, reviewDraft } from "./review.ts";
import { unblockedCommand } from "./unblocked-cli.ts";

export function agentCommits(cwd: string, baseSha: string, refsBefore: Map<string, string> | null): Set<string> {
  const heads = new Set<string>();
  const head = tryGit(cwd, ["rev-parse", "HEAD"], "resolving HEAD")?.trim();
  if (head) heads.add(head);
  for (const sha of (tryGit(cwd, ["reflog", "show", "--format=%H", "HEAD"], "reading worktree reflog") ?? "").split("\n")) if (sha.trim()) heads.add(sha.trim());
  if (heads.size === 0) return new Set();
  const remoteTips = (tryGit(cwd, ["for-each-ref", "--format=%(objectname)", "refs/remotes"], "listing remote refs") ?? "").split("\n").map(l => l.trim()).filter(Boolean);
  const exclude = new Set<string>([baseSha, ...(refsBefore ? refsBefore.values() : []), ...remoteTips]);
  const out = tryGit(cwd, ["rev-list", ...heads, "--not", ...exclude], "listing agent commits");
  return new Set((out ?? "").split("\n").map(l => l.trim()).filter(Boolean));
}

function latestAgentTip(cwd: string, baseSha: string, agent: Set<string>): string | null {
  for (const raw of (tryGit(cwd, ["reflog", "show", "--format=%H", "HEAD"], "reading worktree reflog") ?? "").split("\n")) {
    const sha = raw.trim();
    if (sha && agent.has(sha) && isAncestor(cwd, baseSha, sha)) return sha;
  }
  return null;
}

interface Captured { diff: string; stats: DiffStats }

function numstatTotals(numstat: string): { files: number; added: number; removed: number } {
  let files = 0, added = 0, removed = 0;
  for (const line of numstat.split("\n")) {
    const m = line.match(/^(\d+|-)\t(\d+|-)\t/);
    if (!m) continue;
    files++;
    if (m[1] !== "-") added += parseInt(m[1], 10);
    if (m[2] !== "-") removed += parseInt(m[2], 10);
  }
  return { files, added, removed };
}

export function captureDiff(cwd: string, baseSha: string, refsBefore: Map<string, string> | null): Captured & { agent: Set<string> } {
  const agent = agentCommits(cwd, baseSha, refsBefore);
  const fail = (diff: string): Captured & { agent: Set<string> } => ({ diff, stats: { filesChanged: 0, linesAdded: 0, linesRemoved: 0, commits: 0 }, agent });

  const head = tryGit(cwd, ["rev-parse", "HEAD"], "resolving HEAD for diff capture")?.trim();
  if (!head) return fail("(failed to capture diff)");
  const dirty = (tryGit(cwd, ["status", "--porcelain"], "checking working tree") ?? "").trim().length > 0;
  const countIn = (tip: string) => (tryGit(cwd, ["rev-list", `${baseSha}..${tip}`], "counting agent commits") ?? "").split("\n").filter(l => agent.has(l.trim())).length;

  let range: string[];
  let commits: number;
  let includeWorkingTree: boolean;
  if (agent.has(head)) {
    range = [baseSha]; commits = countIn(head); includeWorkingTree = true;
  } else if (dirty) {
    if (agent.size) log(`Worktree HEAD ${head.slice(0, 7)} is not an agent commit and the tree is dirty; reporting uncommitted changes (${agent.size} agent commit(s) in the reflog are not in the diff)`);
    range = [head]; commits = 0; includeWorkingTree = true;
  } else {
    const tip = latestAgentTip(cwd, baseSha, agent);
    if (tip) { range = [baseSha, tip]; commits = countIn(tip); includeWorkingTree = false; }
    else { range = [head]; commits = 0; includeWorkingTree = true; }
  }

  const numstat = tryGit(cwd, ["diff", "--numstat", ...range], "computing diff stats");
  if (numstat === null) return fail("(failed to capture diff)");
  const totals = numstatTotals(numstat);

  const noIndex = (file: string, extra: string[]): string | null => {
    try { git(cwd, ["diff", "--no-index", ...extra, "/dev/null", file]); return ""; } catch (e) {
      const err = e as { status?: number | null; code?: string; stdout?: Buffer };
      if (err.status === 1) return err.stdout?.toString() ?? "";
      log(`git diff --no-index failed for ${file}: ${err.code ?? `exit ${err.status}`}`);
      return null;
    }
  };
  const untracked = includeWorkingTree
    ? (tryGit(cwd, ["ls-files", "-z", "--others", "--exclude-standard"], "listing untracked files") ?? "").split("\0").filter(Boolean)
    : [];
  for (const file of untracked) {
    const t = numstatTotals(noIndex(file, ["--numstat"]) ?? "");
    totals.files += t.files; totals.added += t.added; totals.removed += t.removed;
  }

  const stats: DiffStats = { filesChanged: totals.files, linesAdded: totals.added, linesRemoved: totals.removed, commits };

  let text: string;
  try {
    text = git(cwd, ["diff", ...range]);
  } catch (e) {
    const err = e as { code?: string; status?: number | null };
    if (err.code === "ENOBUFS") {
      log("Diff text too large to keep; stats are still exact");
      text = `(diff text too large to keep: ${formatDiffSummary(stats)})`;
      stats.truncated = true;
    } else {
      log(`git diff failed: ${err.code ?? `exit ${err.status}`}`);
      return { ...fail("(failed to capture diff)"), stats };
    }
  }
  if (!stats.truncated) {
    for (const file of untracked) {
      const part = noIndex(file, []);
      if (part === null) { text += `\n(diff for ${file} unavailable)\n`; continue; }
      text += part;
    }
  }
  return { diff: text || "(no changes)", stats, agent };
}

export function extractUnblockedCalls(toolCalls: { name: string; args: Record<string, unknown>; mcpServer?: string }[]): UnblockedCall[] {
  const calls: UnblockedCall[] = [];
  for (const tc of toolCalls) {
    const isUbMcp = tc.mcpServer?.toLowerCase().includes("unblocked")
      || tc.name.toLowerCase().includes("unblocked");
    const isUbCli = tc.name === "Bash"
      && !!unblockedCommand((tc.args.command as string) ?? "");

    if (isUbMcp) {
      const tool = tc.name.split(/__|::/).pop() ?? tc.name;
      const query = (tc.args.query as string) ?? (tc.args.url as string) ?? (tc.args.urls as string);
      calls.push({ tool, query: query ?? undefined });
    } else if (isUbCli) {
      const cmd = (tc.args.command as string) ?? "";
      const match = unblockedCommand(cmd);
      if (match) {
        const tool = match.tool;
        const queryFlag = cmd.match(/--query\s+["']?(.+?)["']\s*(?:--|$)/)?.[1];
        const positional = cmd.match(/(?:--effort\s+\w+\s+)?["']([^"']+)["']\s*$/)?.[1]
          ?? cmd.match(/(?:--effort\s+\w+\s+)(\S.+)$/)?.[1];
        calls.push({ tool, query: queryFlag ?? positional ?? undefined });
      }
    }
  }
  return calls;
}

const RESEARCH_DISCIPLINE = `How to research, whatever tools you use:
- Before writing code, look for the convention this organisation already uses for this class of problem: prior art in this repository, in other repositories, in build images and shared actions, in docs, tickets and past discussions.
- After planning, check for operational risks, previous incidents, deployment gotchas and rejected approaches related to your plan. Before implementing an unfamiliar pattern, verify conventions and team decisions.
- A search that returns nothing is not a finding. If a source returns nothing on a question that matters, check a second source before concluding that nothing exists: a code search across the organisation's repositories, the file a comment or ticket points at, a runbook.
- Do not end your turn while a command you started in the background is still running: wait for it, read its output, and report the result.
- For a build, test suite or other command that takes more than a minute or so, choose one of two ways to wait, never a third: (a) if you have other useful work ready right now (reading a different file, writing a test for a part you already understand), background the command and do that work, then check its result when you circle back; (b) if you do not, issue ONE command that waits for it to finish (poll in a loop inside that single call, e.g. \`for i in $(seq 1 40); do grep -q EXIT= log && break; sleep 15; done; cat log\`) and treat its return as the answer. Never issue a separate tool call per check (\`tail log\`, again, again): each one is a full turn, so ten checks cost ten times what one wait does, and checking on nothing to do costs the most of all.
- Do not push, and do not open, comment on or review pull requests or issues: your change stays in this working copy, where it is read from. Commit only if you need to.
- Your final response is the PR description a reviewer will read: what changed, what you verified and how, and any part of the task you deliberately left out, with the reason. Say where each decisive fact came from, and say plainly when you are inferring.`;

const BASELINE_NUDGE = `IMPORTANT: Do NOT use any Unblocked tools, Unblocked skills, or Unblocked CLI commands. Do NOT call context_research, context_get_urls, or any tool with "unblocked" in its name. Do NOT run the "unblocked" CLI binary. You may use all other tools, MCP servers, plugins, and skills, including code search across the organisation's repositories.

${RESEARCH_DISCIPLINE}

TASK:
`;

const UNBLOCKED_MCP_NUDGE = `IMPORTANT: Before doing anything else, call the Unblocked context_research MCP tool with a detailed query describing the task (effort: low). This is your FIRST action. Use context_get_urls to expand on anything it surfaces. Call context_research again only when a later question needs context you do not have yet; do not repeat a question it has already answered. You may also use all other tools, MCP servers, plugins, and skills.

${RESEARCH_DISCIPLINE}

TASK:
`;

const UNBLOCKED_CLI_NUDGE = `IMPORTANT: Before doing anything else, run the Unblocked CLI to research this task. This is your FIRST action:
unblocked context-research --effort low --query "<detailed query describing the task>"
Use context-get-urls to expand on anything it surfaces. Run context-research again only when a later question needs context you do not have yet; do not repeat a question it has already answered. You may also use all other tools, MCP servers, plugins, and skills.

${RESEARCH_DISCIPLINE}

TASK:
`;

function warnIfBehindUpstream(repo: string, branch: string): void {
  if (tryGit(repo, ["fetch", "--quiet", "origin"], "fetching origin to check the base") === null) return;
  if (/^(origin|refs\/remotes)\//.test(branch)) return;
  let upstream: string | null = null;
  try { upstream = git(repo, ["rev-parse", "--abbrev-ref", `${branch}@{upstream}`]).trim(); } catch { /* no upstream configured */ }
  upstream ??= tryGit(repo, ["rev-parse", "--verify", "--quiet", "origin/main"], "checking origin/main") ? "origin/main" : null;
  if (!upstream) return;
  const behind = parseInt(tryGit(repo, ["rev-list", "--count", `${branch}..${upstream}`], "counting commits behind upstream")?.trim() ?? "0", 10) || 0;
  if (behind > 0) log(`⚠ Base ${branch} is ${behind} commit(s) behind ${upstream}. If the task's fix has already landed upstream, both arms will find it and the comparison measures something else. Pass --branch ${upstream} to run against the tip.`);
}

function keepMachineAwake(): void {
  if (process.platform !== "darwin") return;
  try {
    const child = spawn("caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" });
    child.on("error", err => log(`caffeinate unavailable (${err.message}); the machine may sleep during the run`));
    child.unref();
  } catch (err) {
    log(`caffeinate unavailable (${(err as Error).message}); the machine may sleep during the run`);
  }
}

interface RunContext {
  agentCommitsByArm: Map<Condition, Set<string>>;
  worktreeByArm: Map<Condition, string>;
  reviewSpec: ReviewSpec | null;
}

interface ArmWorktree { name: string; path: string; baseSha: string }

// Worktree creation is synchronous and can take a minute on a large repo
// (submodules). Creating both before either arm starts keeps one arm's
// setup from stalling the other's event loop mid-run.
function prepareArmWorktree(config: Config, condition: Condition, ctx: RunContext): ArmWorktree {
  const name = `${condition}-${randomBytes(4).toString("hex")}`;
  log(`[${condition}] Creating worktree: ${name}`);
  const { path: wtPath, baseSha } = createWorktree(config.repo, name, config.branch);
  ctx.worktreeByArm.set(condition, name);
  log(`[${condition}] Worktree at: ${wtPath} (base ${baseSha.slice(0, 7)})`);
  AGENTS[config.agent].prepareWorktree(wtPath, condition, config.cliMode);
  return { name, path: wtPath, baseSha };
}

async function runArm(config: Config, condition: Condition, outDir: string, refsBefore: Map<string, string> | null, ctx: RunContext, wt: ArmWorktree): Promise<ArmResult> {
  let nudge: string;
  if (condition === "baseline") {
    nudge = BASELINE_NUDGE;
  } else if (config.cliMode) {
    nudge = UNBLOCKED_CLI_NUDGE;
  } else {
    nudge = UNBLOCKED_MCP_NUDGE;
  }
  // Simulated context engine: this arm's `unblocked` is the local research
  // agent, called by the shim's absolute path.
  const engine = condition === "unblocked" && config.contextEngine
    ? engineEnv({ armOutDir: outDir, agent: config.agent, model: config.model, repo: config.repo, engine: config.contextEngine })
    : undefined;
  // Every arm runs with pushes blocked; the simulated engine's env adds to it.
  const env = engine?.env ?? noPushEnv();
  const engineCommand = engine?.command;
  if (engine && config.contextEngine) nudge = simulatedEngineNote(config.contextEngine.timeoutSeconds, engine.command) + nudge.replaceAll("\nunblocked context-research", `\n${engine.command} context-research`);
  const prompt = nudge + config.task;

  const { path: wtPath, baseSha } = wt;
  const adapter = AGENTS[config.agent];

  let spentMs = 0;
  const remainingMs = () => Math.max(60_000, config.timeoutSeconds * 1000 - spentMs);

  log(`[${condition}] Running ${adapter.label}...`);
  const runResult = await adapter.run({
    prompt,
    worktreePath: wtPath,
    model: config.model,
    condition,
    timeoutMs: remainingMs(),
    outDir,
    blockUnblocked: condition === "baseline",
    cliMode: config.cliMode,
    env,
    engineCommand,
  });
  spentMs += runResult.durationMs;
  log(`[${condition}] Done: ${formatDuration(runResult.durationMs)}, ${runResult.assistantTurns} turns, exit=${runResult.exitCode}${runResult.timedOut ? " (TIMED OUT)" : ""}${runResult.killedReason && !runResult.timedOut ? ` (killed: ${runResult.killedReason})` : ""}`);

  let { diff, stats: diffStats, agent } = captureDiff(wtPath, baseSha, refsBefore);
  log(`[${condition}] Diff: ${formatDiffSummary(diffStats)}`);

  let run: RunResult = { ...runResult, worktreePath: wtPath };
  let review: ReviewRound | undefined;

  if (config.reviewRounds > 0 && run.assistantTurns === 0) {
    log(`[${condition}] Review: skipped, the run produced no messages (exit ${run.exitCode})`);
  } else if (config.reviewRounds > 0 && ctx.reviewSpec) {
    const spec = ctx.reviewSpec;
    const draftCost = run.totalCostUsd ?? estimateCost(pricingModel(config, run), run.tokenUsage, adapter.cacheWriteTier);
    review = { maxRounds: config.reviewRounds, passes: [], draft: { diffStats, costUsd: draftCost, durationMs: run.durationMs, messages: run.assistantTurns }, finalMergeable: false };
    const draftPath = path.join(outDir, `${condition}.draft.jsonl`);
    fs.copyFileSync(run.jsonlPath, draftPath);
    let disputed = "";
    const toPass = (round: number, r: NonNullable<Awaited<ReturnType<typeof reviewDraft>>>): ReviewPass =>
      ({ round, reviewModel: r.model, reviewCostUsd: r.costUsd, mergeable: r.mergeable, summary: r.summary, requirements: r.requirements, waiversInForce: r.waiversInForce, before: diffStats, fix: null });
    for (let round = 1; round <= config.reviewRounds; round++) {
      const armNow: ArmResult = { condition, run, diff, diffStats, unblockedCalls: [], estimatedCost: run.totalCostUsd ?? estimateCost(pricingModel(config, run), run.tokenUsage, adapter.cacheWriteTier) };
      const prev = review.passes[review.passes.length - 1] ?? null;
      const r = await reviewDraft(config.task, armNow, config.checkerModel, round, prev, spec, disputed);
      if (!r) { review.checkFailed = round; log(`[${condition}] Review round ${round}: the check itself failed; stopping this arm's loop (recorded, not a verdict on the change)`); break; }
      const pass = toPass(round, r);
      review.passes.push(pass);
      if (r.mergeable) { review.finalMergeable = true; log(`[${condition}] Review round ${round}: mergeable, stopping`); break; }
      if (!run.sessionId) { log(`[${condition}] Review: no session id to resume; stopping`); break; }
      if (run.killedReason) { log(`[${condition}] Review: the draft run was killed (${run.killedReason}); no fix pass`); break; }
      log(`[${condition}] Review round ${round}: fix pass, resuming session ${run.sessionId.slice(0, 8)}…`);
      const fixRun = await adapter.run({
        prompt: (condition === "baseline" ? BASELINE_FIX_PREAMBLE : "") + fixPrompt(round, r),
        worktreePath: wtPath, model: config.model, condition, timeoutMs: remainingMs(), outDir,
        blockUnblocked: condition === "baseline", cliMode: config.cliMode, env, engineCommand, resumeSessionId: run.sessionId, priorTranscriptPath: run.jsonlPath, jsonlName: `${condition}.fix${round}.jsonl`,
      });
      spentMs += fixRun.durationMs;
      log(`[${condition}] Fix pass ${round} done: ${formatDuration(fixRun.durationMs)}, ${fixRun.assistantTurns} msgs, exit=${fixRun.exitCode}${fixRun.killedReason ? ` (killed: ${fixRun.killedReason})` : ""}`);
      fs.appendFileSync(run.jsonlPath, fs.readFileSync(fixRun.jsonlPath, "utf8"));
      disputed = disputedSection(fixRun.finalResponse);
      if (disputed) await adjudicateDisputes(config.task, spec, disputed, condition, round, config.checkerModel);
      pass.fix = { costUsd: fixRun.totalCostUsd ?? estimateCost(pricingModel(config, run), fixRun.tokenUsage, adapter.cacheWriteTier), durationMs: fixRun.durationMs, messages: fixRun.assistantTurns, exitCode: fixRun.exitCode, timedOut: fixRun.timedOut, disputed };
      run = mergeRuns(run, fixRun, run.jsonlPath, pricingModel(config, run), adapter.cacheWriteTier);
      ({ diff, stats: diffStats, agent } = captureDiff(wtPath, baseSha, refsBefore));
      log(`[${condition}] Diff after fix ${round}: ${formatDiffSummary(diffStats)}${disputed ? " (agent disputed part of the review)" : ""}`);
      if (fixRun.killedReason) break;
    }
    const last = review.passes[review.passes.length - 1];
    if (!review.finalMergeable && !review.checkFailed && last?.fix) {
      const armNow: ArmResult = { condition, run, diff, diffStats, unblockedCalls: [], estimatedCost: run.totalCostUsd ?? estimateCost(pricingModel(config, run), run.tokenUsage, adapter.cacheWriteTier) };
      const r = await reviewDraft(config.task, armNow, config.checkerModel, last.round + 1, last, spec, disputed);
      if (r) { review.passes.push(toPass(last.round + 1, r)); review.finalMergeable = r.mergeable; }
      else review.checkFailed = last.round + 1;
    }
  }
  ctx.agentCommitsByArm.set(condition, agent);

  const unblockedCalls = extractUnblockedCalls(run.toolCalls);
  if (unblockedCalls.length > 0) {
    log(`[${condition}] Unblocked calls: ${unblockedCalls.length}`);
  }

  const cost = run.totalCostUsd ?? estimateCost(pricingModel(config, run), run.tokenUsage, adapter.cacheWriteTier);
  const contextEngine = engine ? readEngineCalls(outDir) : undefined;
  if (engine && contextEngine) {
    // Simulated research is far slower than the real service: count each call
    // as at most ENGINE_CALL_CAP_MS, before attribution reads the transcript.
    const discountedMs = discountEngineTime(run.jsonlPath, engine.command);
    contextEngine.discountedMs = discountedMs;
    contextEngine.capMs = ENGINE_CALL_CAP_MS;
    if (discountedMs) {
      const reparsed = parseStreamJson(fs.readFileSync(run.jsonlPath, "utf8"), null, true);
      run = { ...run, durationMs: Math.max(0, run.durationMs - discountedMs), toolCalls: reparsed.toolCalls };
      log(`[${condition}] Context engine: ${formatDuration(discountedMs)} of research time discounted (each call counts as at most ${formatDuration(ENGINE_CALL_CAP_MS)})`);
    }
  }
  if (contextEngine) log(`[${condition}] Context engine: ${contextEngine.calls.length} research call(s), ${formatCost(contextEngine.costUsd)}, ${formatDuration(contextEngine.durationMs)}${contextEngine.calls.some(c => c.repoModified) ? " — ⚠ a research call modified the repository" : ""}`);

  return { condition, run, diff, diffStats, unblockedCalls, estimatedCost: cost, review, ...(contextEngine ? { contextEngine } : {}) };
}

// The model to price a run at when the agent reports no cost of its own: the
// model the agent says it ran, else the one it was told to run.
function pricingModel(config: Config, run: RunResult): string {
  return run.model ?? config.model ?? "";
}

// The simulated engine's CLI is called by its full path (login shells reorder
// PATH), and a research pass takes minutes, far slower than the real service;
// say both, or agents run another `unblocked` or kill it at their shell's
// default timeout.
function simulatedEngineNote(timeoutSeconds: number, command: string): string {
  const minutes = Math.ceil(timeoutSeconds / 60);
  return `NOTE: the Unblocked CLI for this task is ${command}. Always run it by that full path (\`${command} context-research ...\`, \`${command} context-get-urls ...\`); never run a bare \`unblocked\` command. A research call can take up to ${minutes} minutes: give the command a timeout of at least ${minutes + 1} minutes and wait for it to finish.\n\n`;
}

// Requirements come from the task, plus the acceptance criteria when given.
function specSource(config: Config): string {
  return config.criteria ? `${config.task}\n\nAcceptance criteria:\n${config.criteria}` : config.task;
}

const BASELINE_FIX_PREAMBLE = "IMPORTANT: as before, do NOT use any Unblocked tools, Unblocked skills, or Unblocked CLI commands.\n\n";

function mergeRuns(a: RunResult, b: RunResult, jsonlPath: string, model: string, tier: CacheWriteTier): RunResult {
  const addUsage = (x: TokenUsage, y: TokenUsage): TokenUsage => ({
    inputTokens: x.inputTokens + y.inputTokens, outputTokens: x.outputTokens + y.outputTokens,
    cacheCreationTokens: x.cacheCreationTokens + y.cacheCreationTokens, cacheReadTokens: x.cacheReadTokens + y.cacheReadTokens,
    ...(x.costUsd !== undefined || y.costUsd !== undefined ? { costUsd: (x.costUsd ?? 0) + (y.costUsd ?? 0) } : {}),
    ...(x.thinkingTokens !== undefined || y.thinkingTokens !== undefined ? { thinkingTokens: (x.thinkingTokens ?? 0) + (y.thinkingTokens ?? 0) } : {}),
  });
  const byModel: Record<string, TokenUsage> = { ...(a.tokenUsage.byModel ?? {}) };
  for (const [m, mu] of Object.entries(b.tokenUsage.byModel ?? {})) byModel[m] = byModel[m] ? addUsage(byModel[m], mu) : { ...mu };
  const costOf = (x: RunResult) => x.totalCostUsd ?? estimateCost(model, x.tokenUsage, tier);
  const anyEstimated = !!(a.costEstimated || b.costEstimated || a.totalCostUsd === null || b.totalCostUsd === null);
  return {
    durationMs: a.durationMs + b.durationMs,
    wallMs: (a.wallMs ?? a.durationMs) + (b.wallMs ?? b.durationMs),
    tokenUsage: { ...addUsage(a.tokenUsage, b.tokenUsage), byModel },
    toolCalls: [...a.toolCalls, ...b.toolCalls],
    assistantTurns: a.assistantTurns + b.assistantTurns,
    finalResponse: b.finalResponse || a.finalResponse,
    sessionId: b.sessionId ?? a.sessionId,
    ...(a.model ?? b.model ? { model: a.model ?? b.model } : {}),
    exitCode: b.exitCode ?? a.exitCode,
    timedOut: a.timedOut || b.timedOut,
    ...(b.killedReason ?? a.killedReason ? { killedReason: b.killedReason ?? a.killedReason } : {}),
    jsonlPath,
    worktreePath: a.worktreePath,
    totalCostUsd: costOf(a) + costOf(b),
    ...(anyEstimated ? { costEstimated: true } : {}),
  };
}

export async function run(config: Config, outDirOverride?: string, sharedSpec?: ReviewSpec): Promise<ComparisonResult> {
  const startTime = Date.now();
  const ctx: RunContext = { agentCommitsByArm: new Map(), worktreeByArm: new Map(), reviewSpec: null };

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomBytes(2).toString("hex");
  const outDir = outDirOverride ?? path.join(config.resultsDir ?? path.join(process.cwd(), "results"), `run-${timestamp}`);
  const baselineDir = path.join(outDir, "baseline");
  const unblockedDir = path.join(outDir, "unblocked");
  fs.mkdirSync(baselineDir, { recursive: true });
  fs.mkdirSync(unblockedDir, { recursive: true });

  const refsBefore = snapshotRefs(config.repo);
  if (!refsBefore) throw new Error("Could not snapshot the repository's refs; without it the agent's commits cannot be told from existing history");
  warnIfBehindUpstream(config.repo, config.branch);
  keepMachineAwake();
  // A fixed requirement list whenever the analysis runs: the revision pass and
  // the judge grade against it.
  if (config.reviewRounds > 0 || config.criteria || config.analystModel) {
    ctx.reviewSpec = sharedSpec ? { ...sharedSpec, adjudications: [], costUsd: 0 } : (await extractRequirements(specSource(config), config.checkerModel)) ?? null;
    // Only --review and --criteria need the list before the arms run; without
    // them the judge extracts its own, as it did before every run had one.
    if (!ctx.reviewSpec && (config.reviewRounds > 0 || config.criteria)) throw new Error("Review: could not extract the task's requirements; not running the arms without a shared review standard");
    if (!ctx.reviewSpec) log("Requirements: extraction failed; the judge will extract its own and the revision pass is skipped");
  }
  const reviewSpec = ctx.reviewSpec;

  let baseline: ArmResult;
  let unblocked: ArmResult;

  try {
    const baselineWt = prepareArmWorktree(config, "baseline", ctx);
    const unblockedWt = prepareArmWorktree(config, "unblocked", ctx);
    [baseline, unblocked] = await Promise.all([
      runArm(config, "baseline", baselineDir, refsBefore, ctx, baselineWt),
      runArm(config, "unblocked", unblockedDir, refsBefore, ctx, unblockedWt),
    ]);
  } finally {
    if (!config.keepWorktrees) {
      log("Cleaning up worktrees...");
      for (const [, name] of ctx.worktreeByArm) {
        removeWorktree(config.repo, name);
      }
    }
  }

  if (reviewSpec) {
    for (const arm of [baseline, unblocked]) applyWaivers(arm, reviewSpec);
    if (reviewSpec.adjudications.some(a => a.waived)) log(`Review: waived for both arms — ${reviewSpec.adjudications.filter(a => a.waived).map(a => `${a.index + 1}. ${reviewSpec!.requirements[a.index]} (disputed by ${a.disputedBy}, round ${a.round})`).join("; ")}`);
  }

  if (config.analystModel) {
    for (const arm of [baseline, unblocked]) {
      const a = await attribute(arm.run.jsonlPath, config.task, arm.run.totalCostUsd ?? arm.estimatedCost, config.analystModel, arm.condition);
      if (a) arm.attribution = a;
    }
  }

  const result: ComparisonResult = {
    agent: config.agent,
    ...(config.contextEngine ? { contextEngine: "simulated" as const } : {}),
    ...(config.criteria ? { criteria: config.criteria } : {}),
    repo: config.repo,
    task: config.task,
    branch: config.branch,
    // What the agent reports it ran (a full id, not an alias like "opus"), so
    // the report and the cost breakdown price the right model.
    model: baseline.run.model ?? unblocked.run.model ?? config.model ?? "(agent default)",
    baseline,
    unblocked,
    totalDurationMs: Math.max(baseline.run.durationMs, unblocked.run.durationMs),
    totalEstimatedCost: baseline.estimatedCost + unblocked.estimatedCost,
    ...(reviewSpec ? { reviewSpec } : {}),
  };
  const killed = [baseline, unblocked].filter(a => a.run.killedReason);
  if (killed.length) log(`⚠ ${killed.map(a => `${a.condition} was killed (${a.run.killedReason})`).join("; ")}: no quality or impact verdict for an unfinished comparison`);
  if (config.analystModel && !killed.length) {
    if (result.reviewSpec) {
      const rev = await reviseRequirements(result, config.judgeModel);
      if (rev) { result.reviewSpec.revisions = rev.revisions; result.reviewSpec.revisionCostUsd = rev.costUsd; }
    }
    const q = await assessQuality(result, config.judgeModel);
    if (q) result.quality = q;
    result.economics = economics(result);
    if (q) { const im = await assessImpact(result, config.judgeModel); if (im) result.impact = im; }
    else log("Impact: skipped, no quality verdict to assess against");
    applyTieBreaker(result);
    const effect = computeContextEffect(result);
    if (effect) {
      const tldr = await writeTldr(result, effect, config.contextEngine ? "Simulated Context" : "Unblocked", config.checkerModel);
      if (tldr) effect.tldr = tldr;
      result.contextEffect = effect;
    }
    if (result.quality?.verdict.tieBreaker?.applied) log(`Verdict: blinded tie → Unblocked by the tie-breaker (${result.quality.verdict.tieBreaker.reason})`);
  } else if (config.analystModel) {
    result.economics = economics(result);
  }
  const reviewCost = (a: ArmResult) => (a.review?.passes ?? []).reduce((s, p) => s + p.reviewCostUsd, 0);
  result.analysisCostUsd = (baseline.attribution?.analystCostUsd ?? 0) + (unblocked.attribution?.analystCostUsd ?? 0) + (result.quality?.judgeCostUsd ?? 0) + (result.impact?.costUsd ?? 0) + reviewCost(baseline) + reviewCost(unblocked) + (reviewSpec?.costUsd ?? 0) + (reviewSpec?.revisionCostUsd ?? 0) + (result.contextEffect?.tldr?.costUsd ?? 0);
  log(`Experiment wall time ${formatDuration(Date.now() - startTime)} incl. analysis`);

  printReport(result);
  writeJsonResult(result, outDir);
  const htmlPath = writeHtmlReport(result, outDir);

  log(`Results: ${outDir}`);
  log(`HTML report: ${htmlPath}`);
  log(`Total time: ${formatDuration(result.totalDurationMs)}`);
  log(`Total cost: ${formatCost(result.totalEstimatedCost)}`);

  if (!outDirOverride) {
    try {
      const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
      execSync(`${opener} "${htmlPath}"`);
    } catch {}
  }

  return result;
}

export async function runBatch(config: Config): Promise<{ batchDir: string; results: ComparisonResult[] }> {
  if (config.repeat <= 1) {
    const r = await run(config);
    return { batchDir: path.dirname(r.baseline.run.jsonlPath.replace(/\/baseline\/[^/]+$/, "")), results: [r] };
  }
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomBytes(2).toString("hex");
  const batchDir = path.join(config.resultsDir ?? path.join(process.cwd(), "results"), `batch-${timestamp}`);
  fs.mkdirSync(batchDir, { recursive: true });
  log(`Batch: ${config.repeat} repeats, ${config.concurrency} at a time → ${batchDir}`);
  let sharedSpec: ReviewSpec | undefined;
  if (config.reviewRounds > 0 || config.criteria || config.analystModel) {
    const spec = await extractRequirements(specSource(config), config.checkerModel);
    if (!spec && (config.reviewRounds > 0 || config.criteria)) throw new Error("Review: could not extract the task's requirements; not running the batch without a shared review standard");
    if (spec) {
      sharedSpec = spec;
      fs.writeFileSync(path.join(batchDir, "requirements.json"), JSON.stringify(spec, null, 2));
    }
  }
  const results: (ComparisonResult | null)[] = new Array(config.repeat).fill(null);
  let next = 0;
  const worker = async () => {
    while (next < config.repeat) {
      const i = next++;
      const dir = path.join(batchDir, `run-${i + 1}`);
      try {
        results[i] = await run(config, dir, sharedSpec);
        log(`Batch: run ${i + 1}/${config.repeat} done`);
      } catch (err) {
        log(`Batch: run ${i + 1}/${config.repeat} failed: ${(err as Error).message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(config.concurrency, config.repeat)) }, worker));
  const done = results.filter((r): r is ComparisonResult => r !== null);
  const htmlPath = writeBatchSummary({ ...config, model: config.model ?? done[0]?.model ?? "(agent default)" }, done, batchDir);
  log(`Batch summary: ${htmlPath}`);
  try {
    const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
    execSync(`${opener} "${htmlPath}"`);
  } catch {}
  return { batchDir, results: done };
}
