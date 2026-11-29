import { firebaseConfig } from './firebase-config.js';

const $ = id => document.getElementById(id);
const bridge = window.OnomichiTripBridge;
const TRIP_PATH = ['trips', 'onomichi-2026', 'itinerary', 'main'];
const LOCKED_TRAVEL = new Set(['saga-out','shink-out','localtrain','bus-on','bus-return','dinner-bus-out','dinner-bus-back','return-shink','midori']);
let auth, db, api, snapshotUnsubscribe=null, currentUser=null, sharedReady=false, editMode=false;
let itineraryRef=null, saving=false, autoSigningIn=false, attemptedInit=false;
let photoUnsubscribe=null, photoConnected=false, cloudPhotoIds=new Map(), migrationActive=false;
let expenseUnsubscribe=null, expenseConnected=false, cloudExpenseIds=new Map(), expenseMigrationActive=false;

function status(text){if($('sharedStatus'))$('sharedStatus').textContent=text;}
function help(text){if($('sharedHelp'))$('sharedHelp').textContent=text;}
function show(id,value){const el=$(id);if(el)el.hidden=!value;}
function disableSaving(flag){saving=flag;$('sharedSave').disabled=flag;$('sharedDelete').disabled=flag;}
function editModeSet(on){
  editMode=!!on&&sharedReady&&!!currentUser;
  document.body.classList.toggle('shared-editing',editMode);
  $('sharedEditMode').textContent=editMode?'編集モードをOFF':'編集モードをON';
  show('sharedAdd',editMode);
}
function refreshActions(){
  // Guest editing: all users are silently authenticated as anonymous visitors.
  show('sharedSignIn',false);
  show('sharedSignOut',false);
  show('sharedCopyUid',false);
  show('sharedInit',false);
  show('sharedIdentity',false);
  show('sharedEditMode',!!currentUser&&sharedReady);
  if(!sharedReady)editModeSet(false);
}
function errorMessage(error){
  const code=String(error?.code||'');
  if(code.includes('permission-denied'))return 'Firestoreのセキュリティルールが未設定か、公開されていません。Firebase ConsoleのFirestore → ルールで設定してね。';
  if(code.includes('popup-blocked')||code.includes('popup-closed-by-user'))return 'Googleログイン画面を開けませんでした。SafariまたはChromeでサイトを直接開いて試してね。';
  if(code.includes('unauthorized-domain'))return 'Firebase認証の承認済みドメインに kokiaus0216-prog.github.io を追加してね。';
  if(code.includes('operation-not-allowed'))return 'Firebase Authentication → ログイン方法で「匿名」を有効にしてね。';
  return '処理できませんでした：'+(error?.message||String(error));
}
function timeValue(text){
  const m=String(text||'').match(/(\d{1,2}):(\d{2})/);
  return m?m[1].padStart(2,'0')+':'+m[2]:'';
}
function generateId(){
  const candidate=window.crypto?.randomUUID?.();
  return 'custom-'+(candidate||String(Date.now())+'-'+Math.random().toString(36).slice(2));
}
function transitUI(){
  const kind=$('sharedKind').value;
  show('sharedTransit',kind==='train'||kind==='bus');
}
function openForm(id=null){
  if(!currentUser||!sharedReady||!editMode)return;
  const s=id?bridge.getStop(id):null;
  if(id&&!s){help('その予定は別の端末で削除されたようです。最新の旅程を確認してね。');return;}
  $('sharedDialogTitle').textContent=s?'予定を編集':'予定を追加';
  $('sharedId').value=s?.id||'';
  $('sharedDay').value=String(s?.d||1);
  $('sharedTime').value=timeValue(s?.t)||'12:00';
  $('sharedName').value=s?.name||'';
  $('sharedDesc').value=s?.desc||'';
  $('sharedTag').value=s?.tag||'';
  $('sharedMap').value=s?.map||'';
  $('sharedIcon').value=s?.i||'🍁';
  const kind=s?bridge.kindOf(s):'other';
  $('sharedKind').value=kind;
  $('sharedKind').disabled=!!s&&LOCKED_TRAVEL.has(s.id);
  const tr=s?bridge.transportOf(s):null;
  $('sharedFrom').value=tr?.from||'';
  $('sharedTo').value=tr?.to||'';
  $('sharedArrive').value=timeValue(tr?.arrive);
  $('sharedTransportDetail').value=tr?.detail||'';
  const statusSelect=$('sharedTravelStatus');
  statusSelect.value=tr?.status==='予約済'?'予約済':tr?.status==='要確認'?'要確認':'利用予定';
  show('sharedDelete',!!s);
  $('sharedError').textContent='';
  transitUI();
  $('sharedDialog').showModal();
}
function closeForm(){
  if($('sharedDialog').open)$('sharedDialog').close();
}
async function transact(mutator){
  if(!currentUser||!sharedReady||!api||!itineraryRef)throw new Error('共有編集が準備できていません');
  await api.runTransaction(db,async transaction=>{
    const snap=await transaction.get(itineraryRef);
    if(!snap.exists()||!Array.isArray(snap.data().items))throw new Error('共有旅程がまだ初期登録されていません');
    const items=snap.data().items;
    const next=mutator(items.map(s=>({...s})));
    if(!Array.isArray(next)||next.length>100)throw new Error('予定が多すぎるため保存できません');
    transaction.set(itineraryRef,{
      items:next,
      schemaVersion:1,
      updatedBy:currentUser.uid,
      updatedName:currentUser.displayName||currentUser.email||'メンバー',
      updatedAt:api.serverTimestamp()
    });
  });
}
function readForm(){
  const id=$('sharedId').value||generateId();
  const previous=bridge.getStop(id);
  const d=Number($('sharedDay').value);
  const t=$('sharedTime').value;
  const name=$('sharedName').value.trim();
  const kind=$('sharedKind').value;
  if(!/^\d{2}:\d{2}$/.test(t)||!name||![1,2].includes(d))throw new Error('日付・時刻・予定名を入力してね');
  const result={
    ...(previous||{}),id,d,t,
    name:name.slice(0,90),
    kind, i:($('sharedIcon').value.trim()||'🍁').slice(0,8),
    desc:$('sharedDesc').value.trim().slice(0,800),
    tag:$('sharedTag').value.trim().slice(0,140),
    map:$('sharedMap').value.trim().slice(0,600)
  };
  if(kind==='bus'||kind==='train'){
    const currentTransport=previous?bridge.transportOf(previous):null;
    result.transport={
      type:currentTransport?.type||(kind==='bus'?'路線バス':'鉄道'),
      from:$('sharedFrom').value.trim().slice(0,80),
      to:$('sharedTo').value.trim().slice(0,80),
      depart:t,
      arrive:$('sharedArrive').value||'',
      detail:$('sharedTransportDetail').value.trim().slice(0,240),
      status:$('sharedTravelStatus').value
    };
  }else{delete result.transport;}
  return result;
}

$('sharedKind').addEventListener('change',transitUI);
$('sharedCancel').addEventListener('click',closeForm);
$('sharedDialog').addEventListener('click',e=>{if(e.target===$('sharedDialog'))closeForm();});
document.addEventListener('click',event=>{
  const btn=event.target.closest('[data-shared-edit]');
  if(btn){event.preventDefault();openForm(btn.dataset.sharedEdit);}
});
$('sharedEditMode').addEventListener('click',()=>editModeSet(!editMode));
$('sharedAdd').addEventListener('click',()=>openForm(null));
$('sharedCopyUid').addEventListener('click',async()=>{
  if(!currentUser)return;
  try{await navigator.clipboard.writeText(currentUser.uid);help('UIDをコピーしました。Firebaseのアクセスルールに登録してね。');}
  catch{window.prompt('このUIDをコピーしてね',currentUser.uid);}
});
$('sharedForm').addEventListener('submit',async event=>{
  event.preventDefault();
  if(saving)return;
  let value;
  try{value=readForm();}
  catch(e){$('sharedError').textContent=e.message;return;}
  const old=bridge.getStop(value.id);
  if(old&&LOCKED_TRAVEL.has(old.id)&&
    (timeValue(old.t)!==value.t||Number(old.d)!==value.d||bridge.transportOf(old)?.arrive!==value.transport?.arrive)&&
    !window.confirm('予約・乗車時刻を変更します。実際の予約や時刻表には自動反映されません。続ける？'))return;
  disableSaving(true);
  $('sharedError').textContent='';
  try{
    await transact(items=>{
      const i=items.findIndex(x=>x.id===value.id);
      if(old&&i<0)throw new Error('ほかの端末で削除されています。画面を確認してね');
      if(i>=0)items[i]=value;else items.push(value);
      return items;
    });
    closeForm();
    help('保存できました。変更はもう一方の端末にも反映されます。');
  }catch(e){$('sharedError').textContent=errorMessage(e);}
  finally{disableSaving(false);}
});
$('sharedDelete').addEventListener('click',async()=>{
  if(saving)return;
  const id=$('sharedId').value;
  const old=bridge.getStop(id);
  if(!old)return;
  if(!window.confirm('「'+old.name+'」を2人の共有旅程から削除する？ この予定に紐づく端末内の写真は自動削除されません。'))return;
  disableSaving(true);
  try{
    await transact(items=>items.filter(x=>x.id!==id));
    closeForm();
    help('共有旅程から削除しました。');
  }catch(e){$('sharedError').textContent=errorMessage(e);}
  finally{disableSaving(false);}
});

async function startSharing(){
  if(!currentUser||!itineraryRef)return;
  $('sharedInit').disabled=true;
  status('初期旅程を保存中…');
  try{
    await api.runTransaction(db,async transaction=>{
      const snap=await transaction.get(itineraryRef);
      if(snap.exists())return;
      transaction.set(itineraryRef,{
        items:bridge.getDefaults(),
        schemaVersion:1,
        updatedBy:currentUser.uid,
        updatedName:currentUser.displayName||currentUser.email||'メンバー',
        updatedAt:api.serverTimestamp()
      });
    });
    help('共有旅程を作成しました。このサイトを開いている人のスマホに自動反映されます。');
  }catch(e){status('初期登録に失敗');help(errorMessage(e));}
  finally{$('sharedInit').disabled=false;}
}
$('sharedInit').addEventListener('click',startSharing);

function listen(user){
  if(snapshotUnsubscribe){snapshotUnsubscribe();snapshotUnsubscribe=null;}
  sharedReady=false;
  editModeSet(false);
  status('旅程を読み込み中…');
  snapshotUnsubscribe=api.onSnapshot(itineraryRef,snap=>{
    if(!snap.exists()){
      sharedReady=false;editModeSet(false);refreshActions();
      status('共有旅程を自動作成中…');
      help('初回アクセスのため旅程を作成しています。');
      if(!attemptedInit){attemptedInit=true;void startSharing();}
      return;
    }
    const items=snap.data().items;
    if(!bridge.apply(items)){
      sharedReady=false;editModeSet(false);refreshActions();
      status('旅程データの読み込みエラー');
      help('共有データの形式を確認してね。既存の旅程は表示したままにしています。');
      return;
    }
    sharedReady=true;refreshActions();
    if(!editMode)editModeSet(true);
    status(snap.metadata.hasPendingWrites?'変更を同期中…':'共有中・編集できます');
    help('旅程・写真・おこづかい帳は、クラウドのルール設定後に共有できるよ。昔の支出はおこづかい帳の共有ボタンから移せます。持ち物は端末別保存です。');
  },error=>{
    sharedReady=false;editModeSet(false);refreshActions();
    status('共有旅程へアクセスできません');
    help(errorMessage(error));
    $('sharedPanel').open=true;
  });
}

$('sharedSignIn').addEventListener('click',async()=>{
  if(!auth||!api)return;
  status('Googleログイン中…');
  try{await api.signInWithPopup(auth,new api.GoogleAuthProvider());}
  catch(e){status('ログインできませんでした');help(errorMessage(e));$('sharedPanel').open=true;}
});
$('sharedSignOut').addEventListener('click',async()=>{
  if(auth)try{await api.signOut(auth);}catch(e){help(errorMessage(e));}
});


/* Small, compressed shared photographs in Firestore.
   On Spark (free) this avoids Firebase Storage's billing requirement.
   Photos are JPEG previews only, max ~105 KiB each, not original files.
   Access is the same anonymous/public-link access as the itinerary. */
function setPhotoStatus(message){
  const el=$('photoShareStatus');
  if(el)el.textContent=message;
}
function updatePhotoControls(){
  const local=window.OnomichiPhotoUI?.localItems?.()||[];
  const pending=window.OnomichiPhotoUI?.unsharedItems?.()||[];
  const button=$('photoShareOld');
  if(button){
    button.hidden=false;
    button.disabled=migrationActive;
    button.textContent=migrationActive?'☁️ 写真を送信中…':pending.length
      ?'📤 未共有の写真 '+pending.length+'枚を確認・共有'
      :'📷 このスマホの写真を確認・共有';
  }
  if(photoConnected&&!migrationActive){
    setPhotoStatus('☁️ 共有アルバム '+cloudPhotoIds.size+'枚 ／ 📱 このスマホ '+local.length+'枚 ／ 未共有 '+pending.length+'枚');
  }
}
async function compressForFirestore(originalDataUrl){
  if(!/^data:image\//.test(originalDataUrl||''))throw new Error('画像データではありません');
  const img=new Image();
  img.src=originalDataUrl;
  await new Promise((resolve,reject)=>{if(img.complete&&img.naturalWidth)resolve();else{img.onload=resolve;img.onerror=()=>reject(new Error('画像を読み込めません'));}});
  let size=Math.min(1050,Math.max(img.naturalWidth,img.naturalHeight)),quality=.78;
  for(let i=0;i<12;i++){
    const ratio=size/Math.max(img.naturalWidth,img.naturalHeight);
    const canvas=document.createElement('canvas');
    canvas.width=Math.max(1,Math.round(img.naturalWidth*ratio));
    canvas.height=Math.max(1,Math.round(img.naturalHeight*ratio));
    const ctx=canvas.getContext('2d',{alpha:false});
    if(!ctx)throw new Error('画像の圧縮に失敗しました');
    ctx.fillStyle='#ffffff';ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.drawImage(img,0,0,canvas.width,canvas.height);
    const encoded=canvas.toDataURL('image/jpeg',quality);
    if(encoded.length<140000)return encoded;
    size=Math.max(400,Math.round(size*.84));quality=Math.max(.48,quality-.045);
  }
  throw new Error('この写真は共有サイズに圧縮できませんでした');
}
async function uploadSharedPhoto(photo){
  if(!photoConnected||!currentUser)throw new Error('共有アルバムに接続できていません');
  if(!/^[a-zA-Z0-9-]{1,90}$/.test(photo.id||''))throw new Error('写真のIDに問題があります');
  if(!/^data:image\//.test(photo.dataUrl||''))throw new Error('画像形式に対応していません');
  if(cloudPhotoIds.has(photo.id))return false;
  const preview=await compressForFirestore(photo.dataUrl);
  const docRef=api.doc(db,'trips','onomichi-2026','photos',photo.id);
  const item={
    id:photo.id,
    spotId:String(photo.spotId||'').slice(0,80),
    day:Number(bridge.getStop(photo.spotId)?.d)||1,
    name:String(photo.name||'旅行の写真').slice(0,100),
    caption:String(photo.caption||'').slice(0,250),
    dataUrl:preview,
    createdAt:Number(photo.createdAt)||Date.now(),
    uploadedBy:currentUser.uid,
    updatedAt:api.serverTimestamp()
  };
  const inserted=await api.runTransaction(db,async transaction=>{
    const snap=await transaction.get(docRef);
    if(snap.exists())return false;
    transaction.set(docRef,item);
    return true;
  });
  if(inserted){cloudPhotoIds.set(item.id,{...item});updatePhotoControls();}
  return inserted;
}
async function updateSharedCaption(id,caption){
  if(!photoConnected||!currentUser)throw new Error('接続されていません');
  if(!cloudPhotoIds.has(id))throw new Error('共有写真が見つかりません');
  await api.updateDoc(api.doc(db,'trips','onomichi-2026','photos',id),{
    caption:String(caption).slice(0,250),updatedAt:api.serverTimestamp()
  });
}
async function deleteSharedPhoto(id){
  if(!photoConnected||!currentUser)throw new Error('接続されていません');
  const item=cloudPhotoIds.get(id);
  if(!item||item.uploadedBy!==currentUser.uid)throw new Error('この写真は投稿した端末からのみ削除できます');
  await api.deleteDoc(api.doc(db,'trips','onomichi-2026','photos',id));
}
window.OnomichiPhotoCloud={
  ready:()=>photoConnected&&!!currentUser,
  canDelete:id=>!!currentUser&&cloudPhotoIds.get(id)?.uploadedBy===currentUser.uid,
  upload:uploadSharedPhoto,
  updateCaption:updateSharedCaption,
  remove:deleteSharedPhoto,
  refreshControls:updatePhotoControls,
  shareLocal:()=>migrateLocalPhotos()
};
async function migrateLocalPhotos(){
  if(migrationActive)return;
  let localCount=0;
  try{
    localCount=await window.OnomichiPhotoUI?.reloadLocal?.()||0;
  }catch(error){
    console.warn('写真の再読み込みに失敗',error);
    window.alert('このブラウザから写真を読み込めませんでした。写真を保存したときと同じSafariで開いてみてね。');
    return;
  }
  updatePhotoControls();
  if(!localCount){
    setPhotoStatus('📱 このブラウザの保存写真は0枚です。写真を追加した端末の同じブラウザで開いてね');
    window.alert('このブラウザに保存されている写真は0枚です。ゆかさんがアップした写真なら、ゆかさんのスマホで、アップロード時と同じSafari（またはLINE内ブラウザ）を開いて操作してね。');
    return;
  }
  if(!photoConnected){
    window.alert('写真共有に接続できていません。アルバムの「共有写真が未接続」表示とFirebaseのルール設定を確認してね。');
    return;
  }
  const unshared=window.OnomichiPhotoUI?.unsharedItems?.()||[];
  if(!unshared.length){
    window.alert('このスマホに保存された写真 '+localCount+'枚はすべて共有済みだよ。別のスマホで表示されない場合は、相手のページを更新してみてね。');
    return;
  }
  if(!window.confirm('このスマホの未共有写真 '+unshared.length+'枚を、旅行サイトを開ける全員に共有します。続ける？'))return;
  migrationActive=true;updatePhotoControls();
  let success=0,failed=0,lastError='';
  for(const photo of unshared){
    setPhotoStatus('☁️ '+(success+failed)+'/'+unshared.length+'枚を共有中…');
    try{await uploadSharedPhoto(photo);success++}
    catch(error){failed++;lastError=String(error?.message||error);console.warn('共有できなかった写真',photo.id,error)}
  }
  migrationActive=false;updatePhotoControls();
  if(failed){
    setPhotoStatus('⚠️ '+success+'枚共有・'+failed+'枚は未共有（容量・権限・通信などを確認）');
    window.alert('共有した写真: '+success+'枚／失敗: '+failed+'枚。\n'+lastError.slice(0,200));
  }else{
    setPhotoStatus('☁️ '+success+'枚の写真を共有したよ！');
    window.alert('📸 '+success+'枚の写真を共有したよ！別のスマホでもアルバムと「ここでの思い出」に表示されるよ。');
  }
}
$('photoShareOld')?.addEventListener('click',migrateLocalPhotos);
function listenToSharedPhotos(){
  if(photoUnsubscribe){photoUnsubscribe();photoUnsubscribe=null}
  photoConnected=false;
  cloudPhotoIds=new Map();
  setPhotoStatus('☁️ 共有写真を読み込み中…');
  const collectionRef=api.collection(db,'trips','onomichi-2026','photos');
  // This limit must match the Firestore list rule to permit a collection query.
  const photoQuery=api.query(collectionRef,api.limit(300));
  photoUnsubscribe=api.onSnapshot(photoQuery,snapshot=>{
    const items=snapshot.docs.map(doc=>({id:doc.id,...doc.data()}));
    cloudPhotoIds=new Map(items.map(p=>[p.id,p]));
    photoConnected=true;
    window.OnomichiPhotoUI?.setRemote?.(items);
    updatePhotoControls();
  },error=>{
    photoConnected=false;
    updatePhotoControls();
    setPhotoStatus('⚠️ 共有写真が未接続。Firestoreの写真用ルールを公開してね');
    console.warn('Photo sync denied',error);
  });
}


/* Shared small travel expenses. Each payment has its own document so that
   multiple phones can add concurrently without overwriting other payments.
   Deletions are tombstones, to prevent old local copies reappearing. */
function setExpenseStatus(message){
  if($('expenseShareStatus'))$('expenseShareStatus').textContent=message;
}
function updateExpenseControls(){
  const local=window.OnomichiExpenseUI?.localItems?.()||[];
  const pending=window.OnomichiExpenseUI?.unsharedItems?.()||[];
  const button=$('expenseShareOld');
  if(button){
    button.hidden=false;
    button.disabled=expenseMigrationActive;
    button.textContent=expenseMigrationActive?'☁️ 支出を共有中…':pending.length
      ?'📤 未共有の支出 '+pending.length+'件を確認・共有'
      :'🪙 このスマホの支出を確認・共有';
  }
  if(expenseConnected&&!expenseMigrationActive){
    const active=[...cloudExpenseIds.values()].filter(x=>!x.deleted).length;
    setExpenseStatus('☁️ 共有のおこづかい帳 '+active+'件 ／ 📱 このスマホ '+local.length+'件 ／ 未共有 '+pending.length+'件');
  }
}
function expenseRecord(item){
  const id=String(item?.id||'');
  const name=String(item?.name||'').trim().slice(0,80);
  const category=String(item?.category||'その他').slice(0,30);
  const payer=item?.payer, date=String(item?.date||'');
  const amount=Number(item?.amount);
  const createdAt=Number(item?.createdAt);
  if(!/^[a-zA-Z0-9-]{1,90}$/.test(id))throw new Error('支出IDの形式が違います');
  if(!name||name.length>80)throw new Error('支出名を確認してね');
  if(!Number.isSafeInteger(amount)||amount<1||amount>10000000)throw new Error('金額を確認してね');
  if(!category.trim()||category.length>30)throw new Error('カテゴリーを確認してね');
  if(!['kaede','yuka'].includes(payer))throw new Error('支払った人を確認してね');
  if(!['1','2'].includes(date))throw new Error('日付を確認してね');
  if(!Number.isSafeInteger(createdAt)||createdAt<1)throw new Error('登録日時を確認してね');
  return {id,name,amount,category,payer,date,createdAt,
    uploadedBy:currentUser.uid,deleted:false,updatedAt:api.serverTimestamp()};
}
async function uploadSharedExpense(item){
  if(!expenseConnected||!currentUser)throw new Error('共有のおこづかい帳に接続できていません');
  if(cloudExpenseIds.has(item.id))return false;
  const expense=expenseRecord(item);
  const ref=api.doc(db,'trips','onomichi-2026','expenses',expense.id);
  const inserted=await api.runTransaction(db,async transaction=>{
    const existing=await transaction.get(ref);
    if(existing.exists())return false;
    transaction.set(ref,expense);
    return true;
  });
  if(inserted){cloudExpenseIds.set(expense.id,{...expense});updateExpenseControls();}
  return inserted;
}
async function removeSharedExpense(id){
  if(!expenseConnected||!currentUser)throw new Error('共有のおこづかい帳に接続できていません');
  const existing=cloudExpenseIds.get(id);
  if(!existing||existing.deleted)throw new Error('共有の支出が見つかりません');
  await api.updateDoc(api.doc(db,'trips','onomichi-2026','expenses',id),{
    deleted:true,updatedAt:api.serverTimestamp()
  });
}
async function migrateLocalExpenses(){
  if(expenseMigrationActive)return;
  const n=window.OnomichiExpenseUI?.reloadLocal?.()||0;
  updateExpenseControls();
  if(!n){
    window.alert('このブラウザに保存された支出は0件です。以前の記録がある場合は、記録したスマホの同じSafariやLINE内ブラウザで開いてね。');
    return;
  }
  if(!expenseConnected){
    window.alert('おこづかい帳のクラウド共有が未接続です。Firebaseの最新Firestoreルールを公開してね。');
    return;
  }
  const unshared=window.OnomichiExpenseUI?.unsharedItems?.()||[];
  if(!unshared.length){
    window.alert('このスマホで記録した支出 '+n+'件はすべて共有済みだよ。');
    return;
  }
  if(!window.confirm('このスマホの未共有の支出 '+unshared.length+'件を共有します。\n支出名と金額は、旅行サイトの公開URLを知る人にも見えるようになります。続ける？'))return;
  expenseMigrationActive=true;updateExpenseControls();
  let success=0,failed=0,lastError='';
  for(const x of unshared){
    setExpenseStatus('☁️ 支出を共有中… '+(success+failed)+'/'+unshared.length+'件');
    try{await uploadSharedExpense(x);success++}
    catch(error){failed++;lastError=String(error?.message||error);console.warn('支出の共有に失敗',x.id,error)}
  }
  expenseMigrationActive=false;updateExpenseControls();
  if(failed){
    setExpenseStatus('⚠️ '+success+'件を共有・'+failed+'件は端末のみ');
    window.alert('共有できた支出 '+success+'件／失敗 '+failed+'件\n'+lastError.slice(0,180));
  }else{
    window.alert('🪙 '+success+'件を共有したよ！ほかのスマホの合計・精算額にも反映されるよ。');
  }
}
window.OnomichiExpenseCloud={
  ready:()=>expenseConnected&&!!currentUser,
  upload:uploadSharedExpense,
  remove:removeSharedExpense,
  shareLocal:()=>migrateLocalExpenses(),
  refreshControls:updateExpenseControls
};
$('expenseShareOld')?.addEventListener('click',migrateLocalExpenses);
function listenToSharedExpenses(){
  if(expenseUnsubscribe){expenseUnsubscribe();expenseUnsubscribe=null}
  expenseConnected=false;cloudExpenseIds=new Map();
  setExpenseStatus('☁️ おこづかい帳を読み込み中…');
  const collectionRef=api.collection(db,'trips','onomichi-2026','expenses');
  const expenseQuery=api.query(collectionRef,api.limit(300));
  expenseUnsubscribe=api.onSnapshot(expenseQuery,snapshot=>{
    const entries=snapshot.docs.map(doc=>({id:doc.id,...doc.data()}));
    cloudExpenseIds=new Map(entries.map(x=>[x.id,x]));
    expenseConnected=true;
    window.OnomichiExpenseUI?.setRemote?.(entries);
    updateExpenseControls();
  },error=>{
    expenseConnected=false;
    setExpenseStatus('⚠️ 支出の共有が未接続。Firestoreの最新ルールを公開してね');
    updateExpenseControls();
    console.warn('Expense sync denied',error);
  });
}

async function boot(){
  if(!bridge){status('サイトの読み込みに失敗');return;}
  if(!firebaseConfig||!firebaseConfig.apiKey||!firebaseConfig.projectId||!firebaseConfig.appId){
    status('Firebase未接続（閲覧のみ）');
    help('管理者がFirebase設定を完了するまで旅程の閲覧はできます。');
    return;
  }
  try{
    status('ゲスト接続を準備中…');
    const version='13.4.0';
    const base='https://www.gstatic.com/firebasejs/'+version+'/';
    const [fa,au,fs]=await Promise.all([
      import(base+'firebase-app.js'),import(base+'firebase-auth.js'),import(base+'firebase-firestore.js')
    ]);
    api={...au,...fs};
    const app=fa.initializeApp(firebaseConfig);
    auth=au.getAuth(app);
    db=fs.getFirestore(app);
    itineraryRef=fs.doc(db,...TRIP_PATH);
    au.onAuthStateChanged(auth,async user=>{
      if(user?.isAnonymous){
        if(snapshotUnsubscribe){snapshotUnsubscribe();snapshotUnsubscribe=null;}
        currentUser=user;
        sharedReady=false;editModeSet(false);refreshActions();
        status('旅程を同期中…');
        listen(user);
        listenToSharedPhotos();
        listenToSharedExpenses();
        return;
      }
      // Do not ask the visitor to log in. Existing Google sessions are signed out
      // for this app and replaced with a persistent Firebase anonymous identity.
      if(autoSigningIn)return;
      autoSigningIn=true;
      currentUser=null;sharedReady=false;refreshActions();
      status('ログイン不要で接続中…');
      try{
        if(user)await au.signOut(auth);
        await au.signInAnonymously(auth);
      }catch(error){
        status('ゲスト接続ができません');
        help(errorMessage(error));
        $('sharedPanel').open=true;
      }finally{autoSigningIn=false;}
    },error=>{
      status('認証設定を確認してね');
      help(errorMessage(error));
    });
  }catch(e){
    status('Firebase接続エラー');
    help(errorMessage(e));
  }
}
boot();
