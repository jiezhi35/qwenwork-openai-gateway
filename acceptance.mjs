import fs from 'fs';
const cfg=JSON.parse(fs.readFileSync(new URL('./config.json',import.meta.url),'utf8'));
const H={'Authorization':'Bearer '+cfg.apiKey,'Content-Type':'application/json'};
const B='http://127.0.0.1:18200';
const rows=[];
async function hit(method,path,body){
  const r=await fetch(B+path,{method,headers:H,body:body?JSON.stringify(body):undefined});
  const ct=r.headers.get('content-type')||'';
  let brief='';
  if(ct.includes('json')){const j=await r.json().catch(()=>null);brief=JSON.stringify(j).slice(0,100);}
  else {const rd=r.body.getReader();const {value}=await rd.read();brief=new TextDecoder().decode(value||new Uint8Array()).slice(0,80);rd.cancel();}
  rows.push([method+' '+path, r.status, ct.split(';')[0], brief]);
}
await hit('GET','/healthz');
await hit('GET','/v1/models');
await hit('GET','/v1/models/glm-5.4');
await hit('POST','/v1/chat/completions',{model:'flash',messages:[{role:'user',content:'1+1=?'}],max_tokens:24});
await hit('POST','/v1/chat/completions',{model:'glm-5.4',messages:[{role:'user',content:'hi'}],max_tokens:24,stream:true});
await hit('POST','/v1/messages',{model:'minimax-m4',max_tokens:24,messages:[{role:'user',content:'hi'}]});
await hit('POST','/v1/responses',{model:'flash',input:'say ok'});
await hit('POST','/v1/messages/count_tokens',{model:'flash',messages:[{role:'user',content:'你好 hello'}]});
await hit('GET','/v1/balance');
await hit('POST','/v1/embeddings',{input:'x'});
console.log('\n端点验收');
for(const r of rows) console.log(String(r[0]).padEnd(42), String(r[1]).padEnd(5), String(r[2]).padEnd(26), r[3]);