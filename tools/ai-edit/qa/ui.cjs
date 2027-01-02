// Observers only, never generates a submit, confirmation or recovery request.
const { chromium }=require('playwright'),fs=require('fs'),path=require('path');
const origin='http://127.0.0.1:'+process.argv[2];
const launch=chromium.launch.bind(chromium);
const stream=path.resolve(__dirname,'../evidence/browser-routing.jsonl');
const events={script:path.basename(process.argv[1]),run:process.argv.slice(2),start:new Date().toISOString(),foreign:0,post:{},selection:0,offline:[],frames:[],pages:0};
chromium.launch=async options=>{
 const b=await launch({...options,args:[...(options.args||[]),'--disable-background-networking','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
 const original=b.newPage.bind(b);
 b.newPage=async o=>{
   const p=await original({...o,serviceWorkers:'block'});
   events.pages++;
   await p.route(/^https?:/,r=>{if(new URL(r.request().url()).origin!==origin){events.foreign++;return r.abort('blockedbyclient')}return p.beforeSuggestion?p.beforeSuggestion(r):r.continue()});
   await p.routeWebSocket(url=>url.host!==new URL(origin).host,ws=>ws.close());
   p.on('websocket',ws=>{for(const kind of ['framesent','framereceived'])ws.on(kind,({payload})=>{
     if(typeof payload!=='string'||!payload.startsWith('{'))return;
     try{const msg=JSON.parse(payload);if(msg.type==='hello')events.offline.push(msg.ai_offline===true);if(kind==='framesent'&&['selection','selection.set'].includes(msg.type))events.selection++}catch{}
   })});
   p.on('request',r=>{
     if(r.method()==='POST'){const name=new URL(r.url()).pathname.split('/').at(-1);
      events.post[name]=(events.post[name]||0)+1;
      if(name==='review-receipt'){const {frameId,sceneGeneration,viewportGeneration,poseRevision,proof}=r.postDataJSON();
       events.frames.push({frameId,sceneGeneration,viewportGeneration,poseRevision,taskId:proof.taskId,reportDigest:proof.reportDigest})}
     }
   });
   return p;
 };
 b.on('disconnected',()=>fs.appendFileSync(stream,JSON.stringify(events)+'\n'));
 return b;
};
