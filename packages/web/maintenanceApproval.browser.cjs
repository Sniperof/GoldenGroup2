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
 import ResultModal from '/src/taskTypes/emergency_maintenance/EmergencyResultModal.tsx';
 function VisitWithSavedResult(){
   const [show,setShow]=React.useState(false);
   return <><Detail/><button onClick={()=>setShow(true)}>Fixture reopen saved result</button>
     {show&&<ResultModal taskId={periodic?11:10} visitId={periodic?17:16} visitTaskId={periodic?107:106}
       maintenanceKind={periodic?'periodic':'emergency'} readOnly onClose={()=>setShow(false)}/>}</>;
 }
 import Login from '/src/pages/auth/Login.tsx';
 createRoot(document.getElementById('root')).render(<MemoryRouter initialEntries={['/login']}><Routes><Route path="/login" element={<Login/>}/><Route path="/" element={location.hash==='#schedule'?<TeamScheduler/>:<Booking/>}/><Route path="/field-visits/:id" element={<VisitWithSavedResult/>}/></Routes></MemoryRouter>);`;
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
 const page=await browser.newPage({geolocation:{latitude:0.1,longitude:0.2},permissions:['geolocation']});page.setDefaultTimeout(12000);let sent=[];
 page.on('response',r=>{if(r.status()>=400)console.log(r.status(),r.url())});
 page.on('pageerror',err=>console.log('pageerror',err.message));
 page.on('console',m=>{if(m.type()==='error')console.log(m.text().slice(0,120))});
 await page.route('**/*',async r=>{
 const u=new URL(r.request().url());
 if(u.origin!=='http://127.0.0.1:56446')return r.abort();
 if(u.pathname==='/api/exchange-rates/current')return r.fulfill({json:{usdLinkEnabled:false,current:{rate:10000}}});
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
 if(u.pathname==='/api/system-lists'&&u.searchParams.get('category')==='discount_reason')return r.fulfill({json:[{id:12,value:'discount'}]});
 if(u.pathname==='/api/system-lists'&&u.searchParams.get('category')==='diagnosis_problem_types')return r.fulfill({json:[{id:45,value:'Fixture fault'}]});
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
 await page.goto('http://127.0.0.1:56446/fixture#'+mode,{waitUntil:'domcontentloaded',timeout:45000});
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
 const addFault=async details=>{
   await page.getByRole('button',{name:'عطل مُكتشَف ميدانياً'}).click();
   await page.getByLabel('نوع العطل',{exact:true}).click();
   await page.getByRole('option',{name:'Fixture fault'}).click();
   await page.getByPlaceholder('تفاصيل (اختياري)').fill(details);
   await page.getByRole('button',{name:'حفظ',exact:true}).first().click();
   await page.getByText(details,{exact:true}).waitFor();
 };
 const faultNames=mode==='periodic'?['Draft A','Draft B','Draft C','Draft D']:['Draft A','Draft B'];
 for(const details of faultNames)await addFault(details);
 const fault=details=>page.locator(mode==='periodic'?'tr':'li').filter({hasText:details});
 const prompt=details=>mode==='periodic'?fault(details).locator('xpath=following-sibling::tr[1]'):fault(details);
 for(const details of faultNames)await fault(details).getByText('مسودة',{exact:true}).waitFor();
 await fault('Draft A').getByRole('button',{name:'تأجيل',exact:true}).click();
 await prompt('Draft A').getByLabel('السبب',{exact:true}).click();
 await page.getByRole('option',{name:'بانتظار قطعة'}).click();
 await prompt('Draft A').getByRole('button',{name:'تأكيد',exact:true}).click();
 await fault('Draft A').getByText('مؤجَّل',{exact:true}).waitFor();
 for(const details of faultNames.slice(1))await fault(details).getByText('مُبلَّغ',{exact:true}).waitFor();
 await next();
 await page.getByRole('button',{name:'السابق'}).click();
 for(const details of [...faultNames, 'Existing fault']){
   if(details!=='Existing fault') await fault(details).getByText('مسودة',{exact:true}).waitFor();
   await fault(details).getByRole('button',{name:'تسجيل الإصلاح',exact:true}).click();
   await prompt(details).getByPlaceholder(mode==='periodic'?'ملاحظات (اختياري)':'ملاحظات الحلّ (اختياري)').fill('repair '+details);
   await prompt(details).getByRole('button',{name:'تأكيد الحلّ',exact:true}).click();
   await fault(details).getByText('محلول',{exact:true}).waitFor();
 }
 if(sent.length)throw Error('Fault draft wrote before approval');
 const count=await fetch('http://127.0.0.1:'+process.env.FIXTURE_PORT+'/fixture-fault-count/'+(mode==='periodic'?11:10)).then(r=>r.json());
 if(count.n!==1||count.unresolved!==1)throw Error('Problem row written before final approval');
 console.log('PASS independent fault drafts, defer/repair and back navigation',mode,faultNames.length);
 if(mode==='periodic'){
   // An agreement covers the visit fees, so use a separately billable part.
   await page.getByText('إضافة قطعة',{exact:true}).click();
   await page.getByRole('button',{name:'صيانة طارئة',exact:true}).click();
   await page.getByPlaceholder(/اكتب اسم القطعة/).fill('Paid fixture part');
   await page.getByText('سعر الوحدة (ل.س)',{exact:true}).locator('..').locator('input').fill('200000');
   await page.getByText('حفظ القطعة',{exact:true}).click();
   await page.getByText('Paid fixture part',{exact:true}).first().waitFor();
 }
 await next();
 await page.getByText('الحالة الفنية بعد الصيانة',{exact:true}).last().waitFor();
 await page.locator('textarea').first().fill('after');await next();
 await page.getByText(mode==='emergency'?'تمت المعالجة':'نُفذت',{exact:true}).click();
 if(sent.length)throw Error('premature write');
 const chooseCloser=async()=>{
   await page.getByRole('button',{name:'اعتماد النتيجة',exact:true}).click();
   await page.getByText('اختر موظف التسكير لاعتماد النتيجة',{exact:true}).waitFor();
   if(sent.length)throw Error('Missing closer sent approval');
   await page.getByLabel('موظف التسكير',{exact:true}).click();
   if(await page.getByRole('option',{name:'Other branch',exact:true}).count())throw Error('Other branch closer exposed');
   await page.getByRole('option',{name:mode==='periodic'?'Extra branch closer':'Local closer',exact:true}).click();
 };
 let approval;
 {
 const fee=page.getByText('أجور مواصلات وخدمة',{exact:true}).locator('..').locator('input');
 const fee2=page.getByText('أجور الخدمة والتركيب',{exact:true}).locator('..').locator('input');
 const charge=await fee.isEnabled()?fee:fee2;
 if(mode==='emergency'){if(!(await charge.isEnabled()))throw Error('Both synthetic visit fees are covered');await charge.fill('200000');}
 await page.getByText('تقسيط',{exact:true}).click();
 await page.getByRole('button',{name:'توليد تلقائي',exact:true}).click();
 if(sent.length)throw Error('Generate caused approval');
 await page.getByRole('button',{name:'حفظ مسودة',exact:true}).click();
 if(sent.length||!(await page.getByText('تكاليف الصيانة والقرار النهائي',{exact:true}).isVisible()))throw Error('Draft caused approval or closed');
 const beforeApproval=async()=>{
   const state=await fetch('http://127.0.0.1:'+process.env.FIXTURE_PORT+'/fixture-fault-count/'+(mode==='periodic'?11:10)).then(r=>r.json());
   if(sent.length||state.n!==1||state.unresolved!==1||state.installments||state.results)throw Error('Draft produced persisted effects');
 };
 await beforeApproval();
 console.log('PASS generate and draft did not approve',mode);
 const confirm=()=>page.getByRole('button',{name:'تأكيد جدول الأقساط',exact:true}).click();
 const final=page.getByRole('button',{name:'اعتماد النتيجة',exact:true});
 if(await final.isEnabled())throw Error('Unconfirmed schedule can approve');
 await confirm();
 if(sent.length||!(await final.isEnabled()))throw Error('Confirm wrote or did not unlock final');
 await beforeApproval();
 if(mode==='emergency')await charge.fill('210000');
 else {
   await page.getByText('نسبة الحسم %',{exact:true}).locator('..').locator('input').fill('10');
   await page.getByLabel('سبب الحسم',{exact:true}).click();
   await page.getByRole('option',{name:'discount',exact:true}).click();
 }
 if(await final.isEnabled())throw Error('Changing total did not invalidate confirmation');
 await page.getByRole('button',{name:'توليد تلقائي',exact:true}).click();
 await confirm();
 const amount=page.locator('table input[type=number]').first();
 const original=await amount.inputValue();
 await amount.fill(String(Number(original)+100));
 if(await final.isEnabled()||await page.getByRole('button',{name:'تأكيد جدول الأقساط',exact:true}).isEnabled())throw Error('An unbalanced draft can be confirmed or approved');
 await amount.fill(original);
 if(await final.isEnabled())throw Error('Previous confirmation was reused after edit');
 await confirm();
 if(sent.length||!(await final.isEnabled()))throw Error('Premature write after reconfirming');
 console.log('PASS installment confirmation does not write; totals and edits invalidate',mode);
 await beforeApproval(); await chooseCloser(); await beforeApproval();
  [approval]=await Promise.all([page.waitForResponse(r=>r.request().method()==='POST'&&r.url().includes('/approve?'),{timeout:30000}),final.click()]);
 }
 if(!(await approval).ok())throw Error('Approval refused');
 await page.getByText('جاري الحفظ...',{exact:true}).waitFor({state:'detached'});
 await page.getByText('اعتماد النتيجة',{exact:true}).waitFor({state:'detached'});
 if(!sent[0]?.body.installments?.length||sent[0]?.body.costs?.closingEmployeeId!==(mode==='periodic'?85:80)||sent.length!==1||sent[0].body.parts.length!==(mode==='periodic'?1:0)||!sent[0].path.endsWith('/approve')||sent[0].body.preState.additionalNotes!=='before'||sent[0].body.postState.additionalNotes!=='after')throw Error('unexpected approval');
 const savedResult=await page.evaluate(async taskId=>{
   const r=await fetch('/api/emergency-result/'+taskId,{headers:{Authorization:'Bearer '+localStorage.getItem('hr_token')}});
   return r.json();
 },mode==='periodic'?11:10);
 if(savedResult.attempts?.length!==1||savedResult.attempts[0].preState?.additionalNotes!=='before'||
    savedResult.attempts[0].postState?.additionalNotes!=='after')throw Error('Missing persisted readings '+JSON.stringify(savedResult.attempts?.[0]?.preState||savedResult.error));
 const expected=mode==='periodic'?180000:210000;
 const savedInstallments=await page.evaluate(async taskId=>{
   const r=await fetch('/api/emergency-result/'+taskId+'/installments',{headers:{Authorization:'Bearer '+localStorage.getItem('hr_token')}});
   return r.json();
 },mode==='periodic'?11:10);
 if(!savedInstallments.confirmed||savedInstallments.installments.reduce((sum,i)=>sum+Number(i.amountSyp),0)!==expected||
    savedResult.problems.length!==faultNames.length+1||savedResult.problems.some(p=>p.status!=='resolved')||savedResult.phases.costs.closingEmployeeId!==(mode==='periodic'?85:80))throw Error('Saved result mismatch '+JSON.stringify({savedInstallments,closer:savedResult.phases?.costs?.closingEmployeeId,problems:savedResult.problems?.length}));
 if(mode==='periodic'){
   await page.getByRole('button',{name:'Fixture reopen saved result'}).click();
   await page.getByText('تَطبيق الصيانة',{exact:true}).click();
   await page.getByRole('button',{name:/إجراء الصيانة/}).click();
   for(const details of [...faultNames, 'Existing fault']){await fault(details).getByText('محلول',{exact:true}).waitFor();if(await fault(details).getByText('مسودة',{exact:true}).count())throw Error('Saved problem still draft');}
   await page.getByRole('button',{name:/تكاليف الصيانة والقرار/}).click();
   await page.getByText('جدول الأقساط مُعتمد — تم إنشاء الاستحقاقات',{exact:true}).waitFor();
   await page.getByLabel('موظف التسكير',{exact:true}).getByText('Extra branch closer',{exact:true}).waitFor();
   if(sent.length!==1)throw Error('Read-only reopen wrote');
   console.log('PASS periodic result reopened: five saved faults, confirmed installments and closer');
 }
 console.log('PASS integrated',mode,sent[0].path);

 }catch(e){console.log('FAIL',mode,String(e).slice(0,220),(await page.locator('body').innerText()).slice(-400));process.exitCode=1;break}
 await page.close();
 }
 }finally{await browser.close();await vite.close()}
})().catch(err=>{console.error(err);process.exit(1)})
