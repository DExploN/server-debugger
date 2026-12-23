const sampleColumns=['pid','application_name','wait_time','blocked_by']
const sampleRows=[['4271','orders-api','00:01:24','3910'],['4276','orders-api','00:01:20','3910'],['4302','billing-worker','00:00:58','4271'],['4330','orders-api','00:00:46','3910'],['4357','stock-sync','00:00:38','4330'],['4361','orders-api','00:00:12','3910']]
const records=[]
const session=crypto.getRandomValues(new Uint32Array(2)).join("-")
const path='/etc/nginx/nginx.conf'
const configs={'prod-web':'proxy_read_timeout 30s;','stage-web':'proxy_read_timeout 60s;'}
function query(sql){
 if(sql.trim()===initialSQL)return {columns:sampleColumns,rows:sampleRows}
 const n=sql.trim().match(/^select\s+(\d+);?$/i)
 if(n)return {columns:['?column?'],rows:[[n[1]]]}
 if(/^select\b/i.test(sql.trim()))return {columns:['demo'],rows:[['Пример результата']]}
}
function execute(type,target,text,option){
 const op={session,seq:records.length+1,at:new Date().toISOString(),chat:active.name,chatId:active.id??=String(records.length+1),type,target,text}
 let data
 if(type==='SQL'){
  data=query(text)
  op.output='shop-db · SSH-туннель · '
  if(!data)op.output+='Демо: запрос не поддержан · строк 0'
  else{
   op.output+='Демо · строк '+data.rows.length
   op.output+=option==='agent'?' · у агента\n'+[data.columns,...data.rows].map(r=>r.join(' | ')).join('\n'):
    (option==='save'?' · @result':'')+' · только вам, строки скрыты в журнале и файле'
  }
 }else if(type==='SFTP'){
  if(option)configs[target]=configs[option]
  op.output=(option?'Записано · ':'')+configs[target]
 }else{
  const output=new Map([
   [logs,target==='prod-web'?'POST /api/orders  502\nupstream timed out while reading response header':'GET /health  200 OK'],
   [restart,'shop-nginx Restarting\nshop-nginx Started'],
   ['hostname',target],['whoami','operator'],['uptime','up 4 days, load average: 0.12, 0.08, 0.05'],
   ['nginx -t','nginx: syntax is ok\nnginx: configuration file test is successful']
  ]).get(text.trim())
  op.code=output===undefined?127:0
  op.output=output??'Ошибка демо: команда не поддержана'
 }
 records.push(op)
 return {...op,data}
}
const historyLog=execute('SSH','prod-web',logs)
console.assert(query('SELECT 42;').rows[0][0]==='42')
const [roundTrip]=readLog(JSON.stringify({...historyLog,seq:7}))
console.assert(roundTrip.session===session&&roundTrip.seq===7&&roundTrip.output===historyLog.output)
console.assert(readLog(['agent','command','result'].map(type=>JSON.stringify({
 ...historyLog,seq:undefined,session:undefined,type,text:type,operation:1
})).join('\n')).map(r=>r.output).join()==='result')
render()

function readLog(raw){
 const lines=raw.trim().split('\n').map(s=>JSON.parse(s))
 if(lines.length>10000)throw Error()
 const ops=[]
 const archiveSession=lines[0].session??'legacy-'+Date.parse(lines[0].at)
 if(typeof archiveSession!=='string'||!archiveSession)throw Error()
 for(const [i,r] of lines.entries()){
  if(!['type','chat','chatId','target','text','at'].every(k=>typeof r[k]==='string')||!Number.isFinite(Date.parse(r.at)))throw Error()
  const seq=r.seq??i+1
  if((r.session??archiveSession)!==archiveSession||!Number.isSafeInteger(seq)||seq<1||seq<=ops.at(-1)?.seq)throw Error()
  if(['SSH','SQL','SFTP'].includes(r.type)&&typeof r.output==='string'){
   const {type,target,chat,chatId,text,at,output,code}=r
   ops.push({session:archiveSession,seq,type,target,chat,chatId,text,at,output,code:Number.isInteger(code)?code:undefined})
  }else if(r.type==='command'){
   const next=lines[i+1]
   if(next?.type!=='result'||next.operation!==r.operation||next.target!==r.target||next.chatId!==r.chatId)continue
   const {chat,chatId,text,at}=r
   const type=/PostgreSQL|shop-db|SQL/i.test(r.detail+' '+r.target)?'SQL':'SSH'
   ops.push({session:archiveSession,seq,type,target:r.target.split(' ')[0],chat,chatId,text,at,output:type==='SQL'?'Старый журнал · результат скрыт':next.text})
  }
 }
 if(!ops.length)throw Error()
 return ops
}
function openAudit(archive=null){
 const src=archive||records
 show(archive?'Консоль · архив без выполнения':'Консоль · журнал операций',`
 <div class="row">
 <select id="scope" aria-label="Чат"><option value="">Вся сессия</option></select>
 <select id="server" aria-label="Сервер"><option value="">Все серверы</option></select>
 <input id="find" type="search" aria-label="Поиск" placeholder="Поиск по командам и выводу">
 </div>
 <p class="muted">JSONL включает команды и вывод выбранных чатов и серверов без учёта поиска. Закрытые строки SQL скрыты.</p>
 <div id="terminal" tabindex="0"></div><div id="warning" role="alert"></div>
 <div class="row modal-foot">
 <button class="border" id="load">${archive?'К сессии':'Загрузить JSONL'}</button><input type="file" id="file" hidden>
 <button class="border" id="save">Скачать JSONL</button>
 <span class="end muted" id="count"></span><button id="prev">← Назад</button><button class="primary" id="next">Далее →</button></div>`,true)
 const scope=$('scope'),server=$('server'),find=$('find')
 if(archive){
  for(const [id,name] of new Map(src.map(r=>[r.chatId,r.chat])))scope.add(new Option(name,id))
 }else scope.add(new Option('Текущий чат',active.id||'empty',true,true))
 for(const h of new Set(src.map(r=>r.target)))server.add(new Option(h,h))
 const scoped=()=>src.filter(r=>(!scope.value||scope.value===r.chatId)&&(!server.value||server.value===r.target))
 let step
 function draw(n){
  const items=scoped().filter(r=>[r.chat,r.text,r.output,r.target,r.type].join(' ').toLowerCase().includes(find.value.toLowerCase()))
  step=Math.min(items.length,n??(archive?1:items.length))
  $('terminal').innerHTML=items.slice(0,step).map(r=>{
   const label=['№'+r.seq,new Date(r.at).toLocaleTimeString('ru'),r.target,r.type,r.chat].join(' · ')
   return `<pre><b>${esc(label)}</b> ${r.code==null?'':'· код '+r.code}\n${r.type==='SSH'?'$ ':''}${esc(r.text)}\n<span class="${r.code?'error':''}">${esc(r.output)}</span></pre>`
  }).join('')||'Нет операций'
  $('terminal').scrollTop=$('terminal').scrollHeight
  $('count').textContent=step+' / '+items.length
  $('prev').disabled=step<=1
  $('next').disabled=step===items.length
  $('save').disabled=!scoped().length
 }
 scope.onchange=server.onchange=find.oninput=()=>draw()
 $('prev').onclick=()=>draw(step-1)
 $('next').onclick=()=>draw(step+1)
 $('save').onclick=()=>{
  const link=document.createElement('a')
  const safe=value=>value.replace(/[^a-zA-Z0-9_-]+/g,'_').slice(0,60)
  link.download=`server-debugger-${safe(src[0].session)}-chat-${safe(scope.value||'all')}-server-${safe(server.value||'all')}.jsonl`
  link.href=URL.createObjectURL(new Blob([scoped().map(r=>JSON.stringify(r)).join('\n')+'\n']))
  link.click()
  setTimeout(()=>URL.revokeObjectURL(link.href),10000)
 }
 $('load').onclick=()=>archive?openAudit():$('file').click()
 $('file').onchange=async e=>{
  const f=e.target.files[0]
  if(!f)return
  e.target.value=''
  try{
   if(f.size>10485760)throw Error()
   const ops=readLog(await f.text())
   if(modal.open&&e.target.isConnected)openAudit(ops)
  }catch{
   if(e.target.isConnected)$('warning').textContent='Нужен JSONL с операциями до 10 МБ и 10 000 строк.'
  }
 }
 draw()
}
