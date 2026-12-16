import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = 'qcsstudio/Network-QCSS';
const workflow = 'qcs-public-advisory-scan.yml';
const minute = 60_000;
const dateInIndia = time => new Date(time + 330 * minute).toISOString().slice(0,10);
const phases = { main: 0, guard: 6, recovery: 75, audit: 95 };
export const schedules = new Map();
for (const [label, start] of [['0900', 210], ['1700', 690]]) {
  for (const [phase, offset] of Object.entries(phases)) {
    const n = start + offset;
    schedules.set([n % 60, Math.floor(n / 60), '* * *'].join(' '), { label, start, offset, phase });
  }
}

export function windowFor(event, cron, now) {
  if (event === 'push' || event === 'workflow_dispatch')
    return { slot: dateInIndia(now) + '-adhoc', phase: event, scheduled: false };
  const spec = schedules.get(cron);
  if (event !== 'schedule' || !spec) throw Error('Unrecognized scheduled event');
  const day = dateInIndia(now);
  const start = Date.parse(day + 'T00:00:00Z') + spec.start * minute;
  if (now < start + spec.offset * minute || now >= start + 240 * minute)
    throw Error('Outside this scan window. Do not credit a delayed event to another window.');
  return { slot: day + '-' + spec.label, phase: spec.phase, scheduled: true, start };
}

function checkName(plan, result, attempt) {
  return ['qcs-check', plan.slot, plan.phase, result, attempt].join('-');
}

function reportName(attempt) {
  return Number(attempt) === 1 ? 'qcs-public-sources' : 'qcs-public-sources-attempt-' + attempt;
}

function validArtifact(a, name, run, now) {
  return a.name === name && a.expired === false && Date.parse(a.expires_at) > now &&
    a.size_in_bytes > 0 && /^sha256:[a-f0-9]{64}$/.test(a.digest) &&
    Number.isSafeInteger(a.id) && a.workflow_run?.id === run.id &&
    a.workflow_run.head_branch === 'main' && a.workflow_run.head_sha === run.head_sha &&
    Date.parse(a.created_at) >= Date.parse(run.run_started_at) && Date.parse(a.created_at) <= now;
}

// Only GitHub's successful, scheduled main-branch runs can cover a window.
// Cache hits, manual tests and activity from other workflows are never receipts.
export async function inspect(window, now, get) {
  const history = await get('/workflows/' + workflow + '/runs?branch=main&event=schedule&per_page=40');
  const observed = [];
  for (const run of history.workflow_runs) {
    if (run.event !== 'schedule' || run.head_branch !== 'main' || run.conclusion !== 'success' ||
        run.status !== 'completed' || !Number.isSafeInteger(run.id) || !Number.isInteger(run.run_attempt) ||
        run.path !== '.github/workflows/' + workflow ||
        !(Date.parse(run.created_at) >= window.start && Date.parse(run.created_at) <= now)) continue;
    const cron = [...schedules.keys()].find(key => run.display_title === 'QCS advisory scan (' + key + ')');
    const spec = schedules.get(cron);
    if (!spec || !window.slot.endsWith('-' + spec.label) ||
        Date.parse(run.created_at) < window.start + spec.offset * minute) continue;
    const { artifacts } = await get('/runs/' + run.id + '/artifacts?per_page=30');
    const valid = name => artifacts.find(a => validArtifact(a, name, run, now));
    const proof = result => valid(checkName({slot:window.slot, phase:spec.phase}, result, run.run_attempt));
    const report = valid(reportName(run.run_attempt));
    const entry = { phase: spec.phase, run: run.id, attempt: run.run_attempt,
      createdAt:run.created_at, startedAt:run.run_started_at };
    if (report && proof('collected')) {
      observed.push({ ...entry, result:'collected', artifact:report.id, digest:report.digest });
    } else if (proof('verified')) observed.push({ ...entry, result:'verified' });
  }
  return observed;
}

export async function decide(window, now, get) {
  if (!window.scheduled) return { ...window, skip:false, observed:[] };
  let observed;
  try {
    observed = await inspect(window, now, get);
  } catch {
    // A history outage must never suppress public feed discovery.
    return { ...window, skip:false, observed:[], historyUnavailable:true };
  }
  const evidence = observed.find(row => row.result === 'collected');
  return { ...window, skip:Boolean(evidence), observed, evidence };
}

export function finish(plan, result, report, artifact, digest) {
  if (plan.skip) {
    if (result !== 'skipped' || !plan.evidence) throw Error('Missing verified report');
    return { ...plan, result:'verified' };
  }
  const healthy = result === 'success' && report?.version === 1 && report.releaseAuthority === false &&
    report.blocked?.length === 0 && report.dropped === 0 && report.watchDelayed === false &&
    report.sources?.length > 0 && Number.isFinite(Date.parse(report.checkedAt)) &&
    (!plan.scheduled || (Date.parse(report.checkedAt) >= plan.start &&
      Date.parse(report.checkedAt) < plan.start + 240 * minute)) &&
    /^[1-9]\d*$/.test(artifact || '') && /^(sha256:)?[a-f0-9]{64}$/.test(digest || '');
  return { ...plan, result:healthy ? 'collected' : 'incomplete', checkedAt:report?.checkedAt,
    blocked:report?.blocked, dropped:report?.dropped, coverageWarnings:report?.gaps,
    artifact, digest };
}

async function github(path) {
  const response = await fetch('https://api.github.com/repos/' + repo + '/actions' + path, {
    headers: { Authorization: 'Bearer ' + process.env.GH_TOKEN, Accept:'application/vnd.github+json' },
    redirect:'error', signal:AbortSignal.timeout(8000)
  });
  if (!response.ok) throw Error('Unable to check previous run');
  return response.json();
}

async function main(mode) {
  const env = process.env;
  const path = 'artifacts/slot-check.json';
  const output = (key, value) => appendFile(env.GITHUB_OUTPUT, key + '=' + value + '\n');
  if (mode === 'plan') {
    const now = Date.now();
    const plan = await decide(windowFor(env.GITHUB_EVENT_NAME, env.QCS_CRON, now), now, github);
    if (plan.historyUnavailable) console.warn('::warning::Run history unavailable. Collecting again for safety.');
    await mkdir('artifacts', {recursive:true});
    await writeFile(path, JSON.stringify({ ...plan, startedAt:new Date(now).toISOString() }));
    await output('skip', plan.skip);
    await output('report', reportName(env.GITHUB_RUN_ATTEMPT));
    console.log(plan.slot, plan.phase, plan.skip ? 'reusing verified evidence' : 'collecting');
    return;
  }
  if (mode !== 'finish') throw Error('Expected plan or finish');
  const plan = JSON.parse(await readFile(path,'utf8'));
  const report = !plan.skip && env.REPORT_ID ?
    JSON.parse(await readFile('artifacts/public-sources.json','utf8')) : null;
  const receipt = { ...finish(plan, env.COLLECTION_RESULT, report, env.REPORT_ID, env.REPORT_DIGEST),
    run:env.GITHUB_RUN_ID, attempt:env.GITHUB_RUN_ATTEMPT, sha:env.GITHUB_SHA,
    completedAt:new Date().toISOString(), releaseAuthority:false };
  await writeFile(path, JSON.stringify(receipt,null,2));
  await output('name', checkName(plan,receipt.result,receipt.attempt));
  const summary = ['## Public advisory discovery', plan.slot + ' IST · ' + plan.phase + ' · ' + receipt.result, ''];
  for (const row of plan.observed) {
    summary.push('- ' + row.phase + ' ' + row.result + ' [run ' + row.run + '](https://github.com/' + repo + '/actions/runs/' + row.run + ')');
  }
  if (plan.phase === 'audit') {
    if (!plan.observed.some(row => row.phase === 'main' && row.result === 'collected')) {
      summary.push('- No primary collection confirmed. Check the fallback and its timestamp.');
    }
    for (const phase of ['main','recovery']) {
      if (!plan.observed.some(row => row.phase === phase)) {
        const warning = 'No successful ' + phase + ' receipt for ' + plan.slot;
        console.warn('::warning::' + warning);
        summary.push('- ' + warning);
      }
    }
  }
  await appendFile(env.GITHUB_STEP_SUMMARY, summary.join('\n') + '\n');
  if (receipt.result === 'incomplete') process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main(process.argv[2]);
