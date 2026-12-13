import fs from 'fs';
const cfg=JSON.parse(fs.readFileSync(new URL('./config.json',import.meta.url),'utf8'));
const B='http://127.0.0.1:18200';
const H={'Authorization':'Bearer '+cfg.apiKey,'Content-Type':'application/json'};
// 1) tools / function calling
let r=await fetch(B+'/v1/chat/completions',{method:'POST',headers:H,body:JSON.stringify({
  model:'glm-5.4',
  messages:[{role:'user',content:'北京现在天气怎么样？用工具查。'}],
  tools:[{type:'function',function:{name:'get_weather',description:'查天气',parameters:{type:'object',properties:{city:{type:'string'}},required:['city']}}}],
  tool_choice:'auto',max_tokens:200
})});
console.log('### tools',r.status); console.log((await r.text()).slice(0,700));
// 2) 响应格式 response_format json_object
r=await fetch(B+'/v1/chat/completions',{method:'POST',headers:H,body:JSON.stringify({
  model:'flash',messages:[{role:'user',content:'输出 JSON: {"ok":true}'}],response_format:{type:'json_object'},max_tokens:50
})});
console.log('\n### json_object',r.status); console.log((await r.text()).slice(0,300));
// 3) 错误 key
r=await fetch(B+'/v1/chat/completions',{method:'POST',headers:{'Authorization':'Bearer wrong-key','Content-Type':'application/json'},body:JSON.stringify({model:'flash',messages:[{role:'user',content:'x'}]})});
console.log('\n### wrong key',r.status); console.log((await r.text()).slice(0,200));
// 4) /v1/messages/count_tokens
r=await fetch(B+'/v1/messages/count_tokens',{method:'POST',headers:H,body:JSON.stringify({model:'flash',messages:[{role:'user',content:'hello world'}]})});
console.log('\n### count_tokens',r.status); console.log((await r.text()).slice(0,200));