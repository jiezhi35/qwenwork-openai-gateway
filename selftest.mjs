import fs from 'fs';
const cfg=JSON.parse(fs.readFileSync(new URL('./config.json',import.meta.url),'utf8'));
const key=cfg.apiKey;
const B='http://127.0.0.1:18200';
async function post(path,body){
  const r=await fetch(B+path,{method:'POST',headers:{'Authorization':'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify(body)});
  return r;
}
// 非流式
let r=await post('/v1/chat/completions',{model:'flash',messages:[{role:'user',content:'用一句话介绍你自己'}],max_tokens:64});
console.log('### 非流式',r.status, r.headers.get('content-type'));
let t=await r.text(); console.log(t.slice(0,500));
// 流式
r=await post('/v1/chat/completions',{model:'deepseek-flash',messages:[{role:'user',content:'数到5'}],max_tokens:80,stream:true});
console.log('\n### 流式',r.status, r.headers.get('content-type'));
const rd=r.body.getReader();const dec=new TextDecoder();let n=0,buf='';
while(n<8){const {done,value}=await rd.read();if(done)break;buf+=dec.decode(value,{stream:true});n++;}
console.log(buf.slice(0,800));rd.cancel();
// anthropic 通道
r=await post('/v1/messages',{model:'qwen4-max',max_tokens:32,messages:[{role:'user',content:'hi'}]});
console.log('\n### /v1/messages',r.status); console.log((await r.text()).slice(0,400));
// 未知模型回退
r=await post('/v1/chat/completions',{model:'gpt-4o',messages:[{role:'user',content:'ping'}],max_tokens:16});
console.log('\n### 未知模型 gpt-4o ->',r.status); console.log((await r.text()).slice(0,300));