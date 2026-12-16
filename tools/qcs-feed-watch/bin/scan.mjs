import { readFile, mkdir, open, rename, rm, writeFile, appendFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SOURCES, scanSource } from '../src/feeds.mjs';

const HOUR = 3600000;
const sorted = (a,b) => b.priority - a.priority ||
  String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')) || a.candidateId.localeCompare(b.candidateId);

function validateState(s,now) {
  if (!s || s.version!==1 || !Array.isArray(s.records) || !s.sources || typeof s.sources!=='object' ||
    Array.isArray(s.sources) || !Number.isFinite(Date.parse(s.checkedAt)) || Date.parse(s.checkedAt)>now ||
    s.records.some(r=>!r || typeof r.candidateId!=='string' || !Array.isArray(r.cves) ||
      !Number.isFinite(Date.parse(r.firstSeenAt))) || Object.values(s.sources).some(v=>!v || typeof v!=='object'||Array.isArray(v)))
    throw Error('Invalid or future scan state. Restore the previous validated snapshot.');
}
// The report is a discovery index, never an article or a dispatch instruction.
// Preserve all source identities for overlapping CVEs, even across rolling windows.
export async function collect(previous, {now = Date.now(), scan = scanSource, sources = SOURCES} = {}) {
  now=new Date(now).getTime();
  const at = new Date(now).toISOString();
  if (previous!=null) validateState(previous,now);
  const state = {version:1, checkedAt:at, sources:{}, records:[]};
  const summaries = [];
  const records = new Map((previous?.records || []).filter(r => Date.parse(r.firstSeenAt) >= now-7*24*HOUR)
    .map(r=>[r.candidateId,r]));
  const batch = async (source) => {
    const prior = previous?.sources[source.id] || {coverageGap:['google-cloud','ubuntu','redhat'].includes(source.id)};
    const options = {now:at, limit:32};
    if (source.format==='cve-delta') options.priorityCves=[...new Set([...records.values()].filter(r=>r.sourceId!=='cve-program').flatMap(r=>r.cves))];
    const out=await scan(source,prior,options);
    if (out.sourceId!==source.id) throw Error('Mismatched feed result');
    state.sources[source.id]=out.state;
    let changes=0;
    for (const c of out.candidates) {
      if (records.has(c.candidateId)) continue;
      changes++;
      // Only public vendor metadata is retained in the downloadable report.
      const {sourceId,vendor,externalId,title,url,publishedAt,updatedAt,cves,contentHash,candidateId,priority,reason}=c;
      records.set(candidateId,{sourceId,vendor,externalId,title,url,publishedAt,updatedAt,cves,
        contentHash,candidateId,priority,reason,firstSeenAt:c.firstSeenAt||at});
    }
    return {id:source.id,status:out.status,items:out.items,changes,
      lastSuccessAt:out.state.lastSuccessAt||null,coverageGap:out.coverageGap,overflow:out.overflow,
      deferred:out.deferred,metadataSkipped:out.metadataSkipped,...(out.error?{error:out.error}:{})};
  };
  const ordinary=sources.filter(s=>s.format!=='cve-delta');
  for(let i=0;i<ordinary.length;i+=4) summaries.push(...await Promise.all(ordinary.slice(i,i+4).map(batch)));
  for(const s of sources.filter(s=>s.format==='cve-delta')) summaries.push(await batch(s));
  const all=[...records.values()].sort(sorted);
  state.records=all.slice(0,3000);
  const status={version:1, checkedAt:at, baseline:!previous, previousCheck:previous?.checkedAt||null,
    releaseAuthority:false, sources:summaries, dropped:all.length-state.records.length,
    changed:summaries.reduce((n,s)=>n+s.changes,0),
    blocked:summaries.filter(s=>s.status==='blocked').map(s=>s.id),
    gaps:summaries.filter(s=>s.coverageGap||s.status==='needs-browser-review'||s.overflow).map(s=>s.id)};
  state.blocked=status.blocked;
  const cisa=state.sources['cisa-kev'];
  const watchDelayed=!cisa?.lastSuccessAt||status.blocked.includes('cisa-kev')||now-Date.parse(cisa.lastSuccessAt)>18*HOUR;
  return {state,status,report:{...status,watchDelayed,watchCheckedAt:cisa?.lastSuccessAt??null,watch:cisa?.watch||[],records:state.records}};
}

export async function run(root=process.cwd(), opts={}) {
  const stateDir=resolve(root,'state'), reports=resolve(root,'artifacts');
  await mkdir(stateDir,{recursive:true}); await mkdir(reports,{recursive:true});
  const file=resolve(stateDir,'discovery.json'),lock=resolve(root,'.discovery.lock');
  const lease=await open(lock,'wx');
  try {
    const before=await readFile(file,'utf8').then(raw=>{
      const value=JSON.parse(raw);
      validateState(value,Date.now());
      return value;
    }).catch(e=>{if(e.code!=='ENOENT')throw e;return null});
    if(opts.recovery&&before?.version===1&&Array.isArray(before.blocked)&&!before.blocked.length&&
      Date.now()>=Date.parse(before.checkedAt)&& Date.now()-Date.parse(before.checkedAt)<3*HOUR){
      console.log('A recent full scan already completed. No repeat discovery needed.');
      if(process.env.GITHUB_OUTPUT)await appendFile(process.env.GITHUB_OUTPUT,'skip=true\n');
      return;
    }
    const {state,status,report}=await collect(before,opts);
    const snapshot=JSON.stringify(state);
    if(snapshot.length>30_000_000)throw Error('Snapshot exceeds storage bound');
    await writeFile(resolve(reports,'public-sources.json'), JSON.stringify(report));
    await writeFile(file+'.tmp',snapshot,{mode:0o600});
    await rename(file+'.tmp',file);
    console.log(JSON.stringify(status));
    if(process.env.GITHUB_STEP_SUMMARY) {
      const rows=status.sources.map(s=>[s.id,s.status,s.changes,s.deferred,s.overflow,s.metadataSkipped].join(' | '));
      await appendFile(process.env.GITHUB_STEP_SUMMARY,[
        '## Public vendor feed health',status.checkedAt,'',
        'Source | Result | Candidate changes | Deferred | Overflow | Metadata filtered',
        '---|---|---:|---:|---:|---:',...rows,'',
        'Discovery only. Source mentions may overlap. Confirm affected products and fixes with vendors before using.',
        'History is bounded to seven days and 3,000 records. Excluded by capacity '+status.dropped+'.',
        status.baseline?'New baseline. Previous coverage is not assumed.':'',''
      ].join('\n'));
    }
    if(status.gaps.length) console.warn('::warning::Check coverage for '+status.gaps.join(', '));
    if(status.blocked.length||status.dropped)process.exitCode=1;
    return report;
  } finally {await lease.close();await rm(lock);}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))
  await run(process.cwd(),{recovery:process.argv.includes('--recovery')});
