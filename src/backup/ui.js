// Dashboard section "Backup & recovery". Spliced into the manager page (itself a template literal): no backticks,
// no dollar-brace, no backslashes below. All dynamic text goes through textContent.
const tabButton = '<button class="tab" data-tab="backup">Backup & recovery</button>';

const overviewHtml = "<div class=\"card panel\" id=\"backupOverview\" aria-label=\"Backup and recovery overview\"><div class=\"sectionhead\"><div><strong>Backup &amp; recovery</strong><p class=\"sub\">Archive health and latest recovery point</p></div><button class=\"quiet\" data-goto=\"backup\">Open tab →</button></div><div class=\"mini\"><div><span>Status</span><strong id=\"bkOverviewStatus\">Loading…</strong></div><div><span>Backup index</span><strong id=\"bkOverviewCount\">—</strong></div><div><span>Verified variants</span><strong id=\"bkOverviewVerified\">—</strong></div><div><span>Missing variants</span><strong id=\"bkOverviewMissing\">—</strong></div><div><span>Latest snapshot</span><strong id=\"bkOverviewSnapshot\">—</strong></div><div><span>Recovery</span><strong id=\"bkOverviewRecovery\">—</strong></div></div><div class=\"hint\" id=\"bkOverviewNote\">Backup status will appear here.</div></div>";

const sectionHtml = `
<section id="backup" class="view"><div class="sectionhead"><div><strong>Backup & recovery</strong><p class="sub">Keeps your music in a private archive channel with its own index, and saves separate daily snapshots of both the main index and backup index in the shared snapshot channel. Snapshot creation exports existing records; it does not rescan Telegram.</p></div><button id="bkRefresh" class="quiet">↻ Refresh</button></div>
<div id="bkBanner" class="tmp-warn" hidden></div>
<div class="card section"><strong>Setup</strong>
<div class="tmp-form">
<div><label class="label" for="bkArchive">Archive channel (ID, @username or t.me link)</label><input id="bkArchive" class="input" maxlength="200" placeholder="-1001234567890"></div>
<div><label class="label" for="bkSnapChan">Shared snapshot destination (private channel for both indexes)</label><input id="bkSnapChan" class="input" maxlength="200" placeholder="-1009876543210"></div>
<div><label class="label" for="bkTz">Timezone</label><input id="bkTz" class="input" maxlength="64" placeholder="Asia/Kathmandu"></div>
<div class="toolbar" style="align-items:end"><div style="flex:1"><label class="label" for="bkStart">Window start</label><input id="bkStart" class="input" maxlength="5" placeholder="00:00"></div><div style="flex:1"><label class="label" for="bkEnd">Window end</label><input id="bkEnd" class="input" maxlength="5" placeholder="06:00"></div></div>
</div>
<div class="toolbar" style="margin-top:12px"><button id="bkSave" class="primary">Save settings</button><span id="bkSaveStatus" class="status"></span></div></div>
<div class="card section"><strong>Controls</strong>
<div class="toolbar" style="margin-top:10px"><button id="bkScan">Start initial archive scan</button><button id="bkCompare">Start reconciliation</button><button id="bkPause">Pause backups</button><button id="bkResume">Resume backups</button><button id="bkRetry">Retry failed jobs</button><button id="bkSnap">Create both snapshots now</button></div>
<div class="toolbar" style="margin-top:10px"><button id="bkRestore" class="danger">Restore from snapshot…</button><button id="bkReset" class="danger">Reset backup index…</button><span id="bkCtlStatus" class="status"></span></div></div>
<div class="card section"><strong>Archive index</strong><div id="bkArchiveGrid" class="tmp-grid"></div></div>
<div class="card section"><strong>Reconciliation (main index vs archive)</strong><div id="bkReconGrid" class="tmp-grid"></div></div>
<div class="card section"><strong>Backup activity</strong><div id="bkActGrid" class="tmp-grid"></div><div id="bkCurrent" class="sub"></div></div>
<div class="card section"><strong>Progress and ETA</strong><div id="bkProgress"></div><div id="bkEtaGrid" class="tmp-grid"></div><div id="bkEtaNote" class="sub"></div></div>
<div class="card section"><strong>Snapshots</strong><div id="bkSnapGrid" class="tmp-grid"></div></div>
<div class="card section"><div class="sectionhead"><div><strong>Backup activity and errors</strong></div><div class="toolbar"><select id="bkLevel" class="input" style="width:130px"><option value="">All events</option><option value="error">Errors</option><option value="warn">Warnings</option></select></div></div><div id="bkEvents"></div><div id="bkFailed"></div></div>
</section>`;

const js = `
(function(){
var BK={st:null,busy:false};
function el(tag,props,kids){var n=document.createElement(tag);if(props)for(var k in props){var v=props[k];if(v==null)continue;if(k==="text")n.textContent=v;else if(k==="class")n.className=v;else if(k.slice(0,2)==="on")n[k]=v;else n.setAttribute(k,v)}(kids||[]).forEach(function(c){if(c!=null)n.appendChild(typeof c==="string"?document.createTextNode(c):c)});return n}
function jpost(path,body){return api("backup/"+path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body||{})})}
function when(ms){return ms?new Date(ms).toLocaleString():"never"}
function dur(ms){if(ms==null)return "unknown";var s=Math.round(ms/1000);if(s<60)return s+"s";var m=Math.round(s/60);if(m<90)return m+" min";var h=Math.floor(m/60);if(h<48)return h+" h "+(m%60)+" min";return Math.round(h/24)+" days"}
function stat(label,value,sub){return el("div",{class:"tmp-stat"},[el("b",{text:String(value)}),el("span",{text:label+(sub?" · "+sub:"")})])}
function fill(id,rows){var g=$(id);g.textContent="";rows.forEach(function(r){g.appendChild(stat(r[0],r[1],r[2]))})}
function pbar(label,s,note){var w=el("div",{style:"margin:12px 0"});w.appendChild(el("div",{class:"toolbar",style:"justify-content:space-between"},[el("strong",{text:label}),el("span",{class:"sub",text:num(s.done)+" of "+num(s.total)+" · "+s.percent+"%"+(s.remaining?" · "+num(s.remaining)+" remaining":"")})]));w.appendChild(el("div",{class:"tmp-mini",style:"height:9px"},[el("i",{style:"width:"+s.percent+"%"})]));if(note)w.appendChild(el("div",{class:"sub",text:note}));return w}
function gateText(g){if(!g)return "Ready to transfer";var m={not_configured:"Archive channel not configured",paused:"Paused by you",awaiting_scan:"Waiting for the initial archive scan to finish",blocked:"Blocked: "+(g.reason||""),floodwait:"Telegram FloodWait: resumes in "+dur(g.waitMs),waiting_window:"Waiting for the backup window (opens in "+dur(g.opensInMs)+")",memory_pause:"Paused to protect memory",yielding_to_playback:"Yielding to active playback"};return m[g.state]||g.state}
function renderOverview(st){
  var set=function(id,value){var n=$(id);if(n)n.textContent=value};
  var a=st.archive||{},snap=st.snapshots||{},latest=snap.latest||{},rec=snap.recovery||{},gate=st.gate||{};
  var state=!st.configured?"Not configured":(st.memory&&st.memory.level==="critical"?"Memory protection":gate.state==="paused"?"Paused":st.task?"Running":gate.state==="floodwait"?"FloodWait":gate.state==="waiting_window"?"Waiting for window":a.scanStatus==="complete"?"Healthy":"Setup / scan needed");
  set("#bkOverviewStatus",state);
  set("#bkOverviewCount",st.configured?num(a.totalVariants||0):"—");
  set("#bkOverviewVerified",st.configured?num(a.verified||0):"—");
  set("#bkOverviewMissing",st.configured?num(a.missing||0):"—");
  set("#bkOverviewSnapshot",latest.created_at?when(latest.created_at)+" · "+(latest.status||"pending"):"None yet");
  set("#bkOverviewRecovery",rec.status||"Idle");
  set("#bkOverviewNote",!st.configured?"Configure the archive channel in Backup & recovery to enable backups.":(st.task?"Current task: "+st.task.replace(/_/g," "):gateText(gate)));
}
function render(st){
  BK.st=st;
  renderOverview(st);
  var c=st.config,b=$("#bkBanner");
  if(document.activeElement!==$("#bkArchive"))$("#bkArchive").value=c.archiveChannel||"";
  if(document.activeElement!==$("#bkSnapChan"))$("#bkSnapChan").value=c.snapshotChannel||"";
  if(document.activeElement!==$("#bkTz"))$("#bkTz").value=c.timezone;
  if(document.activeElement!==$("#bkStart"))$("#bkStart").value=c.windowStart;
  if(document.activeElement!==$("#bkEnd"))$("#bkEnd").value=c.windowEnd;
  b.hidden=false;b.textContent=st.configured?(gateText(st.gate)+(st.task?" · running: "+st.task.replace(/_/g," "):"")+" · memory "+st.memory.level+" · batch "+st.memory.batchSize):"Set the archive channel below to begin.";
  var a=st.archive;
  fill("#bkArchiveGrid",[["Archive audio variants",num(a.totalVariants),""],["Verified records",num(a.verified),""],["Missing records",num(a.missing),"deleted from the archive"],["Duplicate variants",num(a.duplicates),"flagged, never deleted"],["Last archive scan",when(a.lastScanAt),a.scanStatus],["Scan progress",a.scanPercent+"%",a.scanError||""]]);
  var r=st.reconciliation;
  fill("#bkReconGrid",[["Main records checked",num(r.checked),""],["Matched in archive",num(r.matched),""],["Missing variants found",num(r.missingIdentified),""],["Remaining to compare",num(r.remaining),""],["Progress",r.percent+"%",r.status],["Skipped (no size)",num(r.skipped),"cannot be matched safely"]]);
  var t=st.activity;
  fill("#bkActGrid",[["Queued",num(t.queued),""],["Transferred",num(t.transferred),""],["Verified",num(t.verified),""],["Failed",num(t.failed),""],["Waiting for FloodWait",num(t.waitingFloodWait),""],["Waiting for next window",num(t.waitingWindow),""],["Needs reconciliation",num(t.needsReconciliation),"after a restart"],["Missing from archive",num(t.missingFromArchive),""]]);
  $("#bkCurrent").textContent=t.current?("Now: "+t.current.stage+" · "+(t.current.title||"Untitled")+(t.current.artist?" — "+t.current.artist:"")):"No transfer in progress.";
  var p=st.progress,box=$("#bkProgress");box.textContent="";
  box.appendChild(pbar("1. Archive indexing",p.archiveIndexing,p.archiveIndexing.verified?"Verified":""));
  box.appendChild(pbar("2. Main vs backup comparison",p.comparison));
  box.appendChild(pbar("3. Transfer and verification",p.transfer));
  box.appendChild(pbar("4. Final reconciliation",p.finalReconciliation));
  var e=st.eta;
  fill("#bkEtaGrid",[["Time remaining",dur(e.etaMs),""],["Expected completion",e.completeAt?when(e.completeAt):"unknown",""],["Transfer rate",e.jobsPerHour+" files/h",e.transferRateBytesPerSec?(fmt(e.transferRateBytesPerSec)+"/s"):""],["Telegram waiting time",e.floodWaitMs?dur(e.floodWaitMs):"none",""],["Next backup window",e.windowOpen?"open now":when(e.nextWindowAt),c.windowStart+"-"+c.windowEnd+" "+c.timezone],["ETA confidence",e.confidence,e.sampleCount+" samples"],["Last ETA recalculation",when(e.recalculatedAt),""]]);
  $("#bkEtaNote").textContent=(e.reasons||[]).join(" · ");
  var s=st.snapshots,rec=s.recovery||{};
  fill("#bkSnapGrid",[["Latest snapshot",s.latest?when(s.latest.created_at):"none",s.latest?s.latest.status:""],["Last successful upload",when(s.lastSuccessAt),""],["Verification",s.verification,""],["Snapshot record count",s.recordCount==null?"n/a":num(s.recordCount),""],["Retained snapshots",num(s.retained),""],["Recovery status",rec.status||"idle",rec.restoredFrom?("from "+rec.restoredFrom):(rec.error||"")]]);
  var f=$("#bkFailed");f.textContent="";
  if(st.failed&&st.failed.length){f.appendChild(el("p",{class:"sub",text:"Failed jobs"}));st.failed.forEach(function(j){f.appendChild(el("div",{class:"event"},[el("div",{text:(j.title||"Untitled")+(j.artist?" — "+j.artist:"")+" ("+j.format+") · "+(j.last_error||"")}),el("div",{class:"time",text:"attempts "+j.attempts+" · "+when(j.updated_at)})]))})}
}
async function loadEvents(){try{var d=await api("backup/activity?limit=60"+($("#bkLevel").value?"&level="+$("#bkLevel").value:""));var r=$("#bkEvents");r.textContent="";if(!d.events.length){r.appendChild(el("div",{class:"sub",text:"No backup activity yet in this process."}));return}d.events.forEach(function(x){var line=x.event.replace(/_/g," ");var detail=[];for(var k in x){if(k==="at"||k==="level"||k==="event")continue;detail.push(k+" "+x[k])}r.appendChild(el("div",{class:"event"},[el("div",{text:line+(detail.length?" · "+detail.join(" · "):"")}),el("div",{class:"time",text:when(x.at)+" · "+x.level})]))})}catch(e){}}
async function load(){if(BK.busy)return;BK.busy=true;try{render(await api("backup/status"));await loadEvents()}catch(e){var b=$("#bkBanner");b.hidden=false;b.textContent="Backup status unavailable: "+e.message}finally{BK.busy=false}}
async function act(path,body,okText){var s=$("#bkCtlStatus");s.textContent="Working…";try{var r=await jpost(path,body);s.textContent=okText||"Done.";await load();return r}catch(e){s.textContent=e.message;if(e.message.indexOf("Confirm")>=0||e.message.indexOf("confirm")>=0){}}}
$("#bkRefresh").onclick=load;$("#bkLevel").onchange=loadEvents;
$("#bkSave").onclick=async function(){
  var body={archiveChannel:$("#bkArchive").value.trim(),snapshotChannel:$("#bkSnapChan").value.trim(),timezone:$("#bkTz").value.trim(),windowStart:$("#bkStart").value.trim(),windowEnd:$("#bkEnd").value.trim()};
  var cur=BK.st&&BK.st.config;
  if(cur&&cur.archiveChannelId&&body.archiveChannel!==cur.archiveChannel){if(!window.confirm("Change the archive channel? The archive scan restarts for the new channel. Existing records of the old channel are kept but no longer used."))return;body.confirm=true}
  var s=$("#bkSaveStatus");s.textContent="Checking channels with Telegram…";
  try{await jpost("config",body);s.textContent="Saved.";await load()}catch(e){s.textContent=e.message}
};
$("#bkScan").onclick=function(){var again=BK.st&&BK.st.archive.scanStatus==="complete";if(again&&!window.confirm("Scan the archive again from the start? Existing records are kept and refreshed."))return;act("scan",{restart:again},"Archive scan requested.")};
$("#bkCompare").onclick=function(){act("compare",{},"Reconciliation requested.")};
$("#bkPause").onclick=function(){act("pause",{},"Backups paused.")};
$("#bkResume").onclick=function(){act("resume",{},"Backups resumed.")};
$("#bkRetry").onclick=function(){act("retry-failed",{},"Failed jobs re-queued.")};
$("#bkSnap").onclick=function(){act("snapshot",{},"Snapshot created and verified.")};
$("#bkRestore").onclick=function(){if(!window.confirm("Restore the backup index from the newest valid snapshot? This REPLACES the current backup index and queue. Telegram messages and the main index are not touched."))return;act("restore",{confirm:"RESTORE"},"Restore finished.")};
$("#bkReset").onclick=function(){if(!window.confirm("Reset the backup index and queue? Telegram messages and the main index are not touched, but you will need to scan the archive again."))return;act("reset",{confirm:"RESET"},"Backup index cleared.")};
document.querySelector('.tab[data-tab="backup"]').addEventListener("click",load);
load();
setInterval(function(){load()},10000);
})();
`;

export const BACKUP_UI = { tabButton, sectionHtml, overviewHtml, js };
