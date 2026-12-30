import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const exe=path.resolve(process.argv[2]??'');
if(!process.argv[2]||!fs.existsSync(exe))throw new Error('usage: node harness-security.mjs <path-to-Harness.exe>');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const results=[];
async function run(mode, flags) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'dmt-harness-'+mode+'-'));
  const port=await new Promise((res,rej)=>{const s=net.createServer();s.once('error',rej);s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>res(p));});});
  const token='sec-adapter-'+crypto.randomBytes(8).toString('hex');
  const panel='sec-panel-'+crypto.randomBytes(8).toString('hex');
  const ownerToken='sec-owner-'+crypto.randomBytes(8).toString('hex');
  const log=path.join(root,'harness.log');
  const fd=fs.openSync(log,'w');
  const childEnv={...process.env,DSH_MOSS_EVENTS_REGISTRY:path.join(repoRoot,'contracts/events/v1/registry.json'),MOSS_TEAM_OWNER_TOKEN:ownerToken};
  delete childEnv.MOSS_AUDIT_HOT_MIN_FACTS;
  const child=spawn(exe,['--root',root,'--port',String(port),'--team','team-a','--leader','s-perf-leader','--adapter-token',token,'--panel-token',panel,'--real-tools',...flags],{cwd:root,env:childEnv,stdio:['ignore',fd,fd],windowsHide:true});
  fs.closeSync(fd);
  const base=`http://127.0.0.1:${port}`;
  const out={mode,checks:[]};
  let persistedBaseline=null;
  const check=async(name,fn)=>{try{const v=await fn();out.checks.push({name,pass:!!v.pass,status:v.status,code:v.code??null,leak:!!v.leak});}catch(e){out.checks.push({name,pass:false,error:String(e).slice(0,300)});}};
  let pumping=false;
  const timer=setInterval(async()=>{if(pumping)return;pumping=true;try{await fetch(base+'/harness/pump',{method:'POST',headers:{authorization:'Bearer '+token}});}catch{}pumping=false;},300);
  try {
    let ready=false;for(let i=0;i<300;i++){await sleep(150);if(child.exitCode!==null)throw new Error('exited '+child.exitCode);try{if((await fetch(base+'/health/ready')).ok){ready=true;break;}}catch{}}
    if(!ready)throw new Error('not ready');
    const injectBody='{"toolName":"dmt_list","status":"error","outcome":"error"}';
    if(mode==='default') {
      await check('default GET diagnostics unauthenticated 404',async()=>{const r=await fetch(base+'/harness/audit-hot-diagnostics');return {pass:r.status===404,status:r.status};});
      await check('default GET diagnostics with token 404',async()=>{const r=await fetch(base+'/harness/audit-hot-diagnostics',{headers:{authorization:'Bearer '+token}});return {pass:r.status===404,status:r.status};});
      await check('default POST inject with token 404',async()=>{const r=await fetch(base+'/harness/audit-hot-test-inject',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:injectBody});return {pass:r.status===404,status:r.status};});
    } else if(mode==='flags') {
      await check('diagnostics no token 401',async()=>{const r=await fetch(base+'/harness/audit-hot-diagnostics');return {pass:r.status===401,status:r.status};});
      await check('diagnostics wrong token 401',async()=>{const r=await fetch(base+'/harness/audit-hot-diagnostics',{headers:{authorization:'Bearer wrong'}});return {pass:r.status===401,status:r.status};});
      await check('inject no token 401',async()=>{const r=await fetch(base+'/harness/audit-hot-test-inject',{method:'POST',headers:{'content-type':'application/json'},body:injectBody});return {pass:r.status===401,status:r.status};});
      await check('inject wrong token 401',async()=>{const r=await fetch(base+'/harness/audit-hot-test-inject',{method:'POST',headers:{authorization:'Bearer wrong','content-type':'application/json'},body:injectBody});return {pass:r.status===401,status:r.status};});
      const secret='TOPSECRET_ARGS_938471';
      const cases=[
        ['malformed json 400','{"toolName":', 'invalid_json'],
        ['unknown arguments field 400 and not echoed','{"toolName":"dmt_list","status":"error","outcome":"error","arguments":{"secret":"'+secret+'"}}','invalid_field'],
        ['unknown result field 400 and not echoed','{"toolName":"dmt_list","status":"error","outcome":"error","result":"'+secret+'"}','invalid_field'],
        ['non-string value 400','{"toolName":123,"status":"error","outcome":"error"}','invalid_value'],
        ['missing toolName 400','{"status":"error","outcome":"error"}','invalid_value'],
        ['invalid status 400','{"toolName":"dmt_list","status":"weird","outcome":"error"}','invalid_value'],
        ['invalid outcome 400','{"toolName":"dmt_list","status":"error","outcome":"allow"}','invalid_value'],
        ['oversized toolName 400','{"toolName":"'+'x'.repeat(129)+'","status":"error","outcome":"error"}','invalid_value'],
      ];
      for(const [name,body,code] of cases) await check(name,async()=>{const r=await fetch(base+'/harness/audit-hot-test-inject',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body});const raw=await r.text();const j=JSON.parse(raw);return {pass:r.status===400&&j.error?.code===code&&!raw.includes(secret),status:r.status,code:j.error?.code??null,leak:raw.includes(secret)};});
      await check('valid injection 200 response omits toolCallId/toolName',async()=>{const r=await fetch(base+'/harness/audit-hot-test-inject',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:'{"toolName":"dmt_list","toolCallId":"sec-inj-1","status":"error","outcome":"error","errorCode":"SECRET_CODE_VALUE"}'});const raw=await r.text();const j=JSON.parse(raw);return {pass:r.status===200&&j.ok===true&&!raw.includes('SECRET_CODE_VALUE')&&!raw.includes('toolCallId')&&!raw.includes('toolName'),status:r.status,code:j.ok?null:j.error?.code,leak:raw.includes('SECRET_CODE_VALUE')};});
      await check('diagnostics valid token excludes args/result secrets',async()=>{const r=await fetch(base+'/harness/audit-hot-diagnostics',{headers:{authorization:'Bearer '+token}});const raw=await r.text();const j=JSON.parse(raw);persistedBaseline=j.persisted;return {pass:r.status===200&&j.ok===true&&!raw.includes(secret)&&!raw.includes('SECRET_CODE_VALUE')&&Number.isInteger(j.persisted?.revision),status:r.status};});
    }
    await fetch(base+'/v1/bootstrap',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({adapterInstanceId:'m159-sec',adapterVersion:'0.1.0-lab',bindings:[{sessionId:'s-perf-leader',teamId:'team-a',role:'leader'}]})});
    await sleep(1000);
    const rid='sec-'+crypto.randomUUID();
    const env={protocolVersion:'1.0',requestId:rid,hookName:'tools/pre-execute',hook:'pre-execute',session:{sessionId:'s-perf-leader',trustedTeamBinding:{teamId:'team-a',role:'leader'}},occurredAtMs:Date.now(),seq:1,toolCall:{callId:'sec-pre-1',toolName:'dmt_summary',args:{}},idempotencyKey:rid};
    await check('production pre-execute dmt_summary unchanged',async()=>{const r=await fetch(base+'/v1/hooks/tools/pre-execute',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(env)});const j=await r.json();out.dispatch={status:r.status,outcome:j.outcome??null,decision:j.decision??null,reasonCode:j.reasonCode??null};return {pass:r.status===200&&j.outcome==='continue',status:r.status,code:j.outcome??null};});
    if(mode==='flags') {
      await check('owner-tools route dispatches dmt_summary through authorized hot path',async()=>{const r=await fetch(base+'/v1/teams/team-a/owner-tools/dmt_summary',{method:'POST',headers:{authorization:'Bearer '+ownerToken,'X-Moss-Owner-Session-Id':'s-perf-leader','content-type':'application/json'},body:JSON.stringify({arguments:{},commandId:'sec-owner-summary',requestId:'sec-owner-summary-req'})});return {pass:r.status===200,status:r.status};});
      await check('owner-tools write category creates a task',async()=>{const r=await fetch(base+'/v1/teams/team-a/owner-tools/dmt_create',{method:'POST',headers:{authorization:'Bearer '+ownerToken,'X-Moss-Owner-Session-Id':'s-perf-leader','content-type':'application/json'},body:JSON.stringify({arguments:{title:'security regression task',weight:1},commandId:'sec-owner-create',requestId:'sec-owner-create-req'})});const j=await r.json();return {pass:r.status===200&&j.ok===true,status:r.status};});
      await check('owner-tools rejects tool outside read/write allowlists',async()=>{const r=await fetch(base+'/v1/teams/team-a/owner-tools/ask_user_question',{method:'POST',headers:{authorization:'Bearer '+ownerToken,'X-Moss-Owner-Session-Id':'s-perf-leader','content-type':'application/json'},body:JSON.stringify({arguments:{},commandId:'sec-owner-denied',requestId:'sec-owner-denied-req'})});const j=await r.json();return {pass:r.status===403&&j.error?.code==='owner_tool_not_allowed',status:r.status,code:j.error?.code??null};});
      const opsHeaders={authorization:'Bearer '+ownerToken,'X-Moss-Owner-Session-Id':'s-perf-leader','content-type':'application/json'};
      for(const readPath of ['health','inventory','recovery','backups','exports']) {
        await check('ops GET '+readPath+' is served for owner',async()=>{const r=await fetch(base+'/v1/teams/team-a/ops/'+readPath,{headers:opsHeaders});if(readPath==='recovery'){const j=await r.json();return {pass:r.status===404&&j.error?.code==='recovery_not_available',status:r.status,code:j.error?.code??null};}return {pass:r.status===200,status:r.status};});
      }
      await check('ops mutation without owner auth is denied',async()=>{const r=await fetch(base+'/v1/teams/team-a/ops/backups',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({backupId:'sec-unauth-backup'})});return {pass:r.status===401,status:r.status};});
      await check('ops backup create completes audited pre and post',async()=>{const r=await fetch(base+'/v1/teams/team-a/ops/backups',{method:'POST',headers:opsHeaders,body:JSON.stringify({backupId:'sec-backup-1',reason:'security regression'})});const j=await r.json();return {pass:r.status===200&&j.ok===true&&j.executed===true,status:r.status};});
      await check('ops backup verify reaches post audit on missing backup',async()=>{const r=await fetch(base+'/v1/teams/team-a/ops/backups/sec-backup-1/verify',{method:'POST',headers:opsHeaders,body:'{}'});return {pass:r.status===200,status:r.status};});
      await check('ops export invalid format records pre-denial',async()=>{const r=await fetch(base+'/v1/teams/team-a/ops/exports',{method:'POST',headers:opsHeaders,body:JSON.stringify({commandId:'sec-export-1',format:'xml'})});const j=await r.json();return {pass:r.status===400&&j.error?.code==='export_format_unsupported',status:r.status,code:j.error?.code??null};});
      await check('ops cleanup invalid request records pre-denial audit',async()=>{const r=await fetch(base+'/v1/teams/team-a/ops/cleanup',{method:'POST',headers:opsHeaders,body:JSON.stringify({})});const j=await r.json();return {pass:r.status===400,status:r.status,code:j.error?.code??null};});
      await check('ops restore preview reports not applicable for missing backup with audited post',async()=>{const r=await fetch(base+'/v1/teams/team-a/ops/restores/preview',{method:'POST',headers:opsHeaders,body:JSON.stringify({backupId:'missing-backup'})});const j=await r.json();return {pass:r.status===200&&j.ok===false&&j.canApply===false,status:r.status,code:j.error?.code??null};});
      await check('ops restore apply without confirm is rejected and audited',async()=>{const r=await fetch(base+'/v1/teams/team-a/ops/restores/apply',{method:'POST',headers:opsHeaders,body:JSON.stringify({backupId:'sec-backup-1',confirm:false})});const j=await r.json();return {pass:r.status===400&&j.error?.code==='restore_confirm_required',status:r.status,code:j.error?.code??null};});
      const denyRid='sec-deny-'+crypto.randomUUID();
      const denyEnv={...env,requestId:denyRid,idempotencyKey:denyRid,seq:2,toolCall:{callId:'sec-deny-1',toolName:'ask_user_question',args:{question:'security regression'}}};
      await check('production pre-execute ask_user_question is denied by non-coop guard',async()=>{const r=await fetch(base+'/v1/hooks/tools/pre-execute',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(denyEnv)});const j=await r.json();return {pass:r.status===200&&j.outcome==='deny',status:r.status,code:j.outcome??null};});
      await check('five injected dispatcher errors are accepted',async()=>{let ok=true;for(let i=0;i<5;i++){const r=await fetch(base+'/harness/audit-hot-test-inject',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({toolName:'dmt_list',toolCallId:'hot-err-'+i,status:'error',outcome:'error',errorCode:'INJECTED_ERROR'})});const j=await r.json();if(r.status!==200||j.ok!==true)ok=false;}return {pass:ok,status:200};});
      await check('default hot projection emits three warn findings with evidence3/4/5 and no cooldown',async()=>{const r=await fetch(base+'/harness/audit-hot-diagnostics',{headers:{authorization:'Bearer '+token}});const j=await r.json();const p=j.projections.find(x=>x.tools.some(t=>t.toolName==='dmt_list'&&t.outcome==='error'&&t.status==='error'));const warns=p?.findings.filter(f=>f.ruleId==='tool-failure-window'&&f.effect==='warn'&&f.status==='open'&&f.verdict==='hit')??[];const counts=warns.map(f=>f.evidenceCount);const win=p?.windows.find(x=>x.key==='dmt_list|s-perf-leader');const normalized=p?.warnings.includes('tool-failure-window|dmt_list|s-perf-leader')??false;const noRawMs=!p?.warnings.some(k=>/\|\d{10,}$/.test(k));out.hotDebug={projectionCount:j.projections.length,counts,cooldownCount:p?.cooldowns.length,windowCount:win?.atMs.length,normalized,noRawMs,suppressions:warns.map(x=>x.suppression)};return {pass:!!p&&warns.length===3&&JSON.stringify(counts)===JSON.stringify([3,4,5])&&p.cooldowns.length===0&&win?.atMs.length===6&&normalized&&noRawMs&&warns.every(x=>!x.suppression),status:r.status};});
      for(const [seq,hookPath] of [[3,'session/event'],[4,'turn/start']]) {
        const requestId='sec-obs-'+seq;
        const obsEnv={protocolVersion:'1.0',requestId,hookName:hookPath,hook:hookPath,session:{sessionId:'s-perf-leader',trustedTeamBinding:{teamId:'team-a',role:'leader'}},occurredAtMs:Date.now(),seq,idempotencyKey:requestId};
        await check('production observation '+hookPath+' is accepted',async()=>{const r=await fetch(base+'/v1/hooks/'+hookPath,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(obsEnv)});const j=await r.json();return {pass:r.status===200&&j.outcome==='warn'&&j.reasonCode==='accepted',status:r.status,code:j.reasonCode??null};});
      }
      await check('hot projection routes observations and seals prior turn state without persisted audit growth',async()=>{const r=await fetch(base+'/harness/audit-hot-diagnostics',{headers:{authorization:'Bearer '+token}});const j=await r.json();const p=j.projections.find(x=>(x.factsByType??[]).some(y=>y.type==='TurnFact'));const byType=Object.fromEntries((p?.factsByType??[]).map(x=>[x.type,x.count]));out.observationDebug={projections:j.projections.map(x=>({active:x.activeFactCount,recent:x.recentSummaries,receipts:x.receipts,facts:x.factsByType})),turn:p?.turnId,persistedBefore:persistedBaseline,persistedAfter:j.persisted};return {pass:!!p&&p.activeFactCount===1&&byType.TurnFact===1&&p.recentSummaries>=1&&JSON.stringify(j.persisted)===JSON.stringify(persistedBaseline),status:r.status};});
    }
    if(mode==='bootstrap') {
      await check('unknown-team ops mutation fails closed when fallback cannot persist',async()=>{const r=await fetch(base+'/v1/teams/team-bootstrap/ops/backups',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({backupId:'bootstrap-fallback-backup'})});const j=await r.json();return {pass:r.status===503&&j.error?.code==='audit_sink_failed',status:r.status,code:j.error?.code??null};});
      await check('failed bootstrap fallback creates no hot projection',async()=>{const r=await fetch(base+'/harness/audit-hot-diagnostics',{headers:{authorization:'Bearer '+token}});const j=await r.json();out.bootstrapDebug={projections:j.projections.length,persistedRegisteredTeam:j.persisted};return {pass:r.status===200&&j.projections.length===0,status:r.status};});
    }
  } catch(e) { out.error=String(e?.stack||e).slice(0,2000); }
  finally { clearInterval(timer); if(child.pid)spawnSync('taskkill',['/PID',String(child.pid),'/F'],{stdio:'ignore',windowsHide:true}); await sleep(250); try{fs.rmSync(root,{recursive:true,force:true});}catch{} }
  return out;
}
const defaultRun=await run('default',[]);
const flagRun=await run('flags',['--audit-hot-probe','--audit-hot-test-inject']);
const bootstrapRun=await run('bootstrap',['--audit-hot-probe']);
const all=[...defaultRun.checks,...flagRun.checks,...bootstrapRun.checks];
const summary={default:defaultRun,flags:flagRun,bootstrap:bootstrapRun,total:all.length,passed:all.filter(x=>x.pass).length,productionDispatcherSame:JSON.stringify(defaultRun.dispatch)===JSON.stringify(flagRun.dispatch),dispatchDefault:defaultRun.dispatch,dispatchFlags:flagRun.dispatch};
if(process.env.DMT_SECURITY_OUT)fs.writeFileSync(process.env.DMT_SECURITY_OUT,JSON.stringify(summary,null,2));
console.log(JSON.stringify(summary,null,2));
if(summary.passed!==summary.total||!summary.productionDispatcherSame)process.exitCode=1;
