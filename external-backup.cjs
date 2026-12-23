'use strict';
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os'),{randomUUID}=require('node:crypto');
class ExternalBackup{
 constructor(userData){this.settingsFile=path.join(userData,'external-backup.json');this.queue=Promise.resolve();}
 async detectCloudFolders(){
  const home=os.homedir();
  const candidates=[
   {id:'onedrive',label:'OneDrive',icon:'☁️',path:process.env.OneDrive||process.env.OneDriveConsumer||path.join(home,'OneDrive')},
   {id:'gdrive-home',label:'Google Drive',icon:'☁️',path:path.join(home,'Google Drive')},
   {id:'gdrive-mydrive',label:'Google Drive (My Drive)',icon:'☁️',path:path.join(home,'My Drive')},
   {id:'gdrive-g',label:'Google Drive (G:)',icon:'☁️',path:'G:\\My Drive'},
   {id:'dropbox',label:'Dropbox',icon:'📦',path:path.join(home,'Dropbox')},
   {id:'documents',label:'Documents',icon:'📁',path:path.join(home,'Documents')}
  ];
  const seen=new Set(),found=[];
  for(const c of candidates){
   if(!c.path)continue;
   const resolved=path.resolve(c.path);
   const key=resolved.toLowerCase();
   if(seen.has(key))continue;
   try{
    const st=await fs.stat(resolved);
    if(st.isDirectory()){seen.add(key);found.push({id:c.id,label:c.label,icon:c.icon,path:resolved});}
   }catch(_){}
  }
  return found;
 }
 async status(){try{return JSON.parse(await fs.readFile(this.settingsFile,'utf8'));}catch(e){if(e.code==='ENOENT')return {folder:null,lastSuccess:null};throw e;}}
 async settings(value){
  await fs.mkdir(path.dirname(this.settingsFile),{recursive:true});
  const temp=this.settingsFile+'.tmp-'+randomUUID();
  try{
   await fs.writeFile(temp,JSON.stringify(value),{flag:'wx'});
   try{
    await fs.rename(temp,this.settingsFile);
   }catch(_){
    await fs.copyFile(temp,this.settingsFile);
    await fs.unlink(temp).catch(()=>{});
   }
  }finally{
   await fs.unlink(temp).catch(()=>{});
  }
 }
 run(fn){const job=this.queue.then(fn);this.queue=job.catch(()=>{});return job;}
 configure(folder){return this.run(async()=>{
  if(!folder){await this.settings({folder:null,lastSuccess:null});return this.status();}
  const resolved=path.resolve(folder);
  const stat=await fs.stat(resolved);
  if(!stat.isDirectory())throw Error('Folder unavailable');
  await this.settings({folder:resolved,lastSuccess:null});
  return this.status();
 });}
 save(data){return this.run(async()=>{
  const config=await this.status();
  if(!config.folder)return {status:'disabled',...config};
  let temp;
  try{
   // Never recreate a missing selected USB/sync root at a different location.
   if(!(await fs.stat(config.folder)).isDirectory())throw Error('Folder unavailable');
   const dir=path.join(config.folder,'Hisaab-Backups');
   await fs.mkdir(dir,{recursive:true});
   const stamp=new Date().toISOString(),name='hisaab-auto-'+stamp.replace(/[:.]/g,'-')+'-'+randomUUID()+'.json';
   temp=path.join(dir,'.tmp-'+randomUUID());
   const handle=await fs.open(temp,'wx');
   try{
    const isLarge=(data?.rows?.length||0)>500||(data?.journal?.rows?.length||0)>500||(data?.khatas?.length||0)>100;
    await handle.writeFile(isLarge?JSON.stringify(data):JSON.stringify(data,null,2),'utf8');
    await handle.sync();
   }finally{
    await handle.close();
   }
   try{
    await fs.rename(temp,path.join(dir,name));
   }catch(_){
    await fs.copyFile(temp,path.join(dir,name));
    await fs.unlink(temp).catch(()=>{});
   }
   temp=null;
   const next={...config,lastSuccess:stamp,error:null};
   await this.settings(next);
   const files=(await fs.readdir(dir)).filter(n=>/^hisaab-auto-\d{4}-\d{2}-\d{2}T[\dTZ-]+-[0-9a-f-]{36}\.json$/.test(n)).sort();
   for(const old of files.slice(0,Math.max(0,files.length-30)))await fs.unlink(path.join(dir,old)).catch(()=>{});
   return {status:'saved',...next};
  }catch(e){
   if(temp)await fs.unlink(temp).catch(()=>{});
   const next={...config,error:e.message};
   await this.settings(next).catch(()=>{});
   return {status:'error',...next};
  }
 });}
}
module.exports={ExternalBackup};
