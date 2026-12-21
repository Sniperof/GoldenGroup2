const fs=require('fs');
const {chromium}=require(process.env.DEF045_PLAYWRIGHT || 'playwright');
(async()=>{
 const {createServer}=await import('vite');
 const path=require('path');
 const root=path.resolve('packages/web');
 const source=`import React from 'react';
 import {createRoot} from 'react-dom/client';import {MemoryRouter,Routes,Route} from 'react-router-dom';
 import {api} from '/src/lib/api.ts';
 import TeamScheduler from '/src/pages/planning/TeamScheduler.tsx';
 import Scheduler from '/src/components/telemarketing/AppointmentSchedulerModal.tsx';
 const periodic=location.hash==='#periodic';
 function Booking(){
   const [scheduled,setScheduled]=React.useState(location.hash==='#denied');
   if(scheduled)return <MyVisits/>;
   return <Scheduler isOpen customerName="Synthetic" defaultDate="2035-05-01" defaultTime={periodic?'12:00':'10:00'}
     entityDetails={{}} onClose={()=>{}} customerOpenTasks={[{taskListItemId:'fixture',openTaskId:periodic?11:10,
       openTaskType:periodic?'periodic_maintenance':'emergency_maintenance',openTaskStatus:'in_scheduling'}]}
     onSave={async data=>{
       const context={taskListId:'fixture',taskListItemId:periodic?'i11':'i10',teamKey:'team_0'};
       await api.telemarketing.bookVisit({...context,date:data.visitDate,timeSlot:data.visitTime,call:{contactLabel:'Fixture'},
         selectedOpenTasks:data.selectedTaskEntries,answeredBy:'customer'});
       setScheduled(true);
     }}/>;
 }
 import MyVisits from '/src/pages/visits/MyVisitsPage.tsx';
 import Detail from '/src/pages/visits/VisitDetailPage.tsx';
 import Login from '/src/pages/auth/Login.tsx';
 createRoot(document.getElementById('root')).render(<MemoryRouter initialEntries={['/login']}><Routes><Route path="/login" element={<Login/>}/><Route path="/" element={location.hash==='#schedule'?<TeamScheduler/>:<Booking/>}/><Route path="/field-visits/:id" element={<Detail/>}/></Routes></MemoryRouter>);`;
 const name='def045-fixture-'+process.pid+'.jsx';
 const entry=path.resolve(root,name);
 fs.writeFileSync(entry,source,{flag:'wx'});
 process.on('exit',()=>fs.unlinkSync(entry));
 const vite=await createServer({root,configFile:false,envFile:false,cacheDir:path.resolve('../vite045'),esbuild:{jsx:'automatic'},resolve:{alias:{'@golden-crm/shared':path.resolve('packages/shared/index.ts')}},server:{host:'127.0.0.1',port:56446,strictPort:true,hmr:false,fs:{allow:[root,path.resolve('packages/shared'),fs.realpathSync('node_modules'),fs.realpathSync('packages/web/node_modules')]}},plugins:[{name:'fixture',configureServer(server){
 server.middlewares.use((req,res,next)=>{
 if(req.url==='/fixture'){res.setHeader('content-type','text/html;charset=utf-8');res.end('<div id="root"></div><script type=module src="/'+name+'"></script>');return}
 next()})}}]});
 await vite.listen();
 const browser=await chromium.launch({channel:'chrome',headless:true});
 try {
 for(const mode of process.env.FIXTURE_PHASE==='schedule'?['schedule']:['denied','emergency','periodic']){
 const page=await browser.newPage({geolocation:{latitude:0.1,longitude:0.2},permissions:['geolocation']});page.setDefaultTimeout(4500);let sent=[];
 page.on('response',r=>{if(r.status()>=400)console.log(r.status(),r.url())});
 page.on('pageerror',err=>console.log('pageerror',err.message));
 page.on('console',m=>{if(m.type()==='error')console.log(m.text().slice(0,120))});
 await page.route('**/*',async r=>{
 const u=new URL(r.request().url());
 if(u.origin!=='http://127.0.0.1:56446')return r.abort();
 if(u.pathname==='/api/employees/schedule-pool')return r.fulfill({json:[{id:11,canAppearInSchedule:true,name:'Fixture Lead',roleId:1,role:'fixture',status:'active',branchId:1}]});
 if(u.pathname==='/api/team-types/branch')return r.fulfill({json:{branchId:1,teamTypeIds:[1]}});
 if(u.pathname==='/api/team-types')return r.fulfill({json:[{id:1,key:'custom045',name:'Custom 045',isActive:true,slots:[{slotKey:'lead045',label:'Lead',slotFunction:'lead',minMembers:1,maxMembers:1,roleIds:[1]}],taskTypes:['emergency_maintenance','periodic_maintenance']}]});
 if(u.pathname.endsWith('/team-moves'))return r.fulfill({json:{closedTeamKeys:[],employees:[],moves:[]}});
 if(u.pathname==='/api/schedules/2035-05-01'){
   const res=await fetch('http://127.0.0.1:'+process.env.FIXTURE_PORT+u.pathname,{method:r.request().method(),headers:{'Content-Type':'application/json',authorization:r.request().headers().authorization||''},body:r.request().postData()});
   if(!res.ok)console.log('FAIL schedule',(await res.clone().text()).slice(0,200));
   return r.fulfill({status:res.status,json:await res.json()});
 }
 if(u.pathname.startsWith('/api/')){
 if(r.request().method()!=='GET'){
 const start=u.pathname==='/api/auth/login'||['/api/telemarketing/call-logs','/api/telemarketing/book-visit'].includes(u.pathname)||/^\/api\/field-visits\/(16|17)\/start$/.test(u.pathname);
 if(!start&&!/^\/api\/emergency-result\/(10|11)\/approve$/.test(u.pathname))return r.abort();
if(!start&&mode!=='denied')sent.push({path:u.pathname,body:r.request().postDataJSON()});
 const res=await fetch('http://127.0.0.1:'+process.env.FIXTURE_PORT+u.pathname+u.search,{method:'POST',headers:{'Content-Type':'application/json',authorization:r.request().headers().authorization||''},body:r.request().postData()});if(!res.headers.get('content-type')?.includes('application/json')){console.log('FAIL',u.pathname,res.status,(await res.text()).slice(0,320));return r.abort()}const json=await res.json();
 if(res.status!==200)console.log(json);return r.fulfill({status:res.status,json})}
 const i=Number(mode==='periodic'), id=16+i;
 if(mode!=='denied'&&(u.pathname.endsWith('/my-visits')||/^\/api\/emergency-result\/(10|11)(\/(parts|deliveries|payment-entries|installments))?$/.test(u.pathname))){
   const response=await fetch('http://127.0.0.1:'+process.env.FIXTURE_PORT+u.pathname+u.search,{headers:{authorization:r.request().headers().authorization||''}});
   return r.fulfill({status:response.status,json:await response.json()});
 }
 if(u.pathname.endsWith('/my-visits'))return r.fulfill({json:[{id,status:mode==='denied'?'in_progress':'scheduled',clientName:'Synthetic',scheduledTime:'10:00',taskCount:1}]});
 if(mode!=='denied'&&u.pathname==='/api/field-visits/'+id){
 const response=await fetch('http://127.0.0.1:'+process.env.FIXTURE_PORT+'/fixture/'+id,{headers:{authorization:r.request().headers().authorization||''}});
 return r.fulfill({json:await response.json()});
 }
 if(u.pathname==='/api/field-visits/'+id)return r.fulfill({json:{id,status:'in_progress',client_name:'Synthetic',tasks:[{id:106+i,task_type:i?'periodic_maintenance':'emergency_maintenance',source_open_task_id:10+i,status:sent.length?'completed':'pending',result_id:sent.length?1:null}]}});
 return r.fulfill({json:[]})}
 if(u.hostname!=='127.0.0.1')return r.abort();return r.continue();
 });
 try{
 await page.clock.setFixedTime(new Date(mode==='schedule'?'2035-04-30T10:00:00':'2035-05-01T10:00:00'));
 await page.goto('http://127.0.0.1:56446/fixture#'+mode);
 await page.getByPlaceholder('أدخل اسم المستخدم').fill(mode==='denied'?'observer045':'field045');
 await page.getByPlaceholder('أدخل كلمة المرور').fill(process.env.FIXTURE_PASSWORD);
 await page.locator('button[type="submit"]').click();
 if(mode==='schedule'){
   await page.getByText('Custom 045',{exact:true}).first().click();
   await page.locator('article [aria-label="Lead"]').click();
   await page.getByText('Fixture Lead',{exact:true}).first().click();
   const saved=page.waitForResponse(r=>r.request().method()==='PUT'&&r.url().endsWith('/api/schedules/2035-05-01'));
   await page.getByText('حفظ الجدول',{exact:true}).click();
   if(!(await saved).ok())throw Error('schedule not saved');
   console.log('PASS schedule');await page.close();continue;
 }
 if(mode!=='denied')await page.getByText('تأكيد موعد الزيارة',{exact:true}).click();
 await page.locator('article').filter({hasText:mode==='denied'?'Synthetic':mode==='periodic'?'synthetic D':'synthetic C'}).first().click();
 if(mode==='denied'){
 await page.getByText('لا تملك صلاحية تسجيل النتيجة').waitFor();
 if(await page.getByRole('button',{name:'تسجيل النتيجة'}).count()||sent.length)throw Error('unauthorized');
 const status=await page.evaluate(async()=> (await fetch('/api/emergency-result/10/approve?visitId=16&visitTaskId=106',{
   method:'POST',headers:{Authorization:'Bearer '+localStorage.getItem('hr_token'),'Content-Type':'application/json'},body:'{}'
 })).status);
 if(status!==403)throw Error('Missing permission was not enforced');
 console.log('PASS denied');await page.close();continue;
 }
 await page.getByText('بدء الزيارة',{exact:true}).click();
 await page.getByText('تسجيل النتيجة',{exact:true}).click();
 await page.getByText('تَطبيق الصيانة',{exact:true}).click();
 const next=()=>page.getByText('حفظ والانتقال للتالي',{exact:true}).click();
 await next();
 await page.getByText(/عند نقص أي قراءة/).waitFor();
 await page.locator('textarea').first().fill('discard this');
 await next();
 await page.getByText(/ملاحظات الفني/).first().waitFor();
 await page.getByText('إضافة قطعة',{exact:true}).click();
 await page.getByPlaceholder(/اكتب اسم القطعة/).fill('Discarded part 045');
 await page.getByText('حفظ القطعة',{exact:true}).click();
 await page.getByText('Discarded part 045',{exact:true}).first().waitFor();
 await page.keyboard.press('Escape');
 await page.getByText('تسجيل النتيجة',{exact:true}).click();
 await page.getByText('تَطبيق الصيانة',{exact:true}).click();
 if(await page.locator('textarea').first().inputValue()||sent.length)throw Error('draft leaked');
 await page.locator('textarea').first().fill('before');
 await next();
 await page.getByText(/ملاحظات الفني/).first().waitFor();
 await next();
 await page.getByText('الحالة الفنية بعد الصيانة',{exact:true}).last().waitFor();
 await page.locator('textarea').first().fill('after');await next();
 await page.getByText(mode==='emergency'?'تمت المعالجة':'نُفذت',{exact:true}).click();
 if(sent.length)throw Error('premature write');
 const approval=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().includes('/approve?'));
 await page.getByText('اعتماد النتيجة',{exact:true}).click();
 if(!(await approval).ok())throw Error('Approval refused');
 await page.getByText('جاري الحفظ...',{exact:true}).waitFor({state:'detached'});
 await page.getByText('اعتماد النتيجة',{exact:true}).waitFor({state:'detached'});
 if(sent.length!==1||sent[0].body.parts.length||!sent[0].path.endsWith('/approve')||sent[0].body.preState.additionalNotes!=='before'||sent[0].body.postState.additionalNotes!=='after')throw Error('unexpected approval');
 const savedResult=await page.evaluate(async taskId=>{
   const r=await fetch('/api/emergency-result/'+taskId,{headers:{Authorization:'Bearer '+localStorage.getItem('hr_token')}});
   return r.json();
 },mode==='periodic'?11:10);
 if(savedResult.attempts?.length!==1||savedResult.attempts[0].preState?.additionalNotes!=='before'||
    savedResult.attempts[0].postState?.additionalNotes!=='after')throw Error('Missing persisted readings '+JSON.stringify(savedResult.attempts?.[0]?.preState||savedResult.error));
 console.log('PASS integrated',mode,sent[0].path);

 }catch(e){console.log('FAIL',mode,String(e).slice(0,220),(await page.locator('body').innerText()).slice(-400));process.exitCode=1;break}
 await page.close();
 }
 }finally{await browser.close();await vite.close()}
})().catch(err=>{console.error(err);process.exit(1)})
