import { npmDependencyLimits } from './project-npm-dependencies.js';

/** Static receiver inside the existing container boundary. No host extraction or scripts. */
export const NPM_BOOTSTRAP = String.raw`
const crypto=require('node:crypto');
let npmState;
const digest=data=>crypto.createHash('sha256').update(data).digest('hex');
async function receiveNpm(entry) {
 if(entry.type==='npm-start') {
  if(npmState || typeof entry.root!=='string' || entry.root.includes(String.fromCharCode(92)) || entry.root.includes(String.fromCharCode(0)) ||
   (entry.root && !entry.root.split('/').every(part=>part && part!=='.' && part!=='..')) ||
   !/^[a-f0-9]{64}$/.test(entry.packageDigest) || !/^[a-f0-9]{64}$/.test(entry.lockDigest) ||
   !Number.isInteger(entry.archiveCount) || entry.archiveCount<0 || entry.archiveCount>${npmDependencyLimits.archives}) throw Error('依赖快照无效');
  npmState={...entry, directory:await fs.mkdtemp(path.join(require('node:os').tmpdir(),'keeco-npm-')), files:[], total:0, current:null};
 } else {
  if(!npmState) throw Error('缺少依赖快照');
  const state=npmState;
  if(entry.type==='npm-archive') {
   if(state.current || entry.index!==state.files.length || entry.index>=state.archiveCount ||
    !Number.isInteger(entry.size) || entry.size<=0 || entry.size>${npmDependencyLimits.archiveBytes} || (state.total+=entry.size)>${npmDependencyLimits.totalBytes})
    throw Error('依赖归档超过大小限制');
   const match=typeof entry.integrity==='string' && /^(sha512|sha384|sha256|sha1)-([A-Za-z0-9+/]+={0,2})$/.exec(entry.integrity);
   if(!match) throw Error('依赖完整性信息无效');
   const expected=Buffer.from(match[2],'base64');
   if(expected.length!==({sha512:64,sha384:48,sha256:32,sha1:20})[match[1]] || expected.toString('base64')!==match[2]) throw Error('依赖完整性信息无效');
   const file=path.join(state.directory,entry.index+'.tgz');
   state.current={file,handle:await fs.open(file,'wx',0o600),hash:crypto.createHash(match[1]),expected:match[2],size:entry.size,received:0};
  } else if(entry.type==='npm-chunk') {
   const current=state.current;
   if(!current || typeof entry.data!=='string' || entry.data.length>65536) throw Error('依赖数据块无效');
   const data=Buffer.from(entry.data,'base64');
   if(!data.length || data.toString('base64')!==entry.data || (current.received+=data.length)>current.size) throw Error('依赖数据块无效');
   current.hash.update(data);await current.handle.writeFile(data);
  } else if(entry.type==='npm-archive-end') {
   const current=state.current;
   if(!current || current.received!==current.size || current.hash.digest('base64')!==current.expected) throw Error('依赖完整性不匹配');
   await current.handle.close();state.files.push(current.file);state.current=null;
  } else throw Error('依赖记录无效');
 }
}
async function prepareNpm() {
 if(!npmState) return;
 const state=npmState;
 if(state.current || state.files.length!==state.archiveCount) throw Error('依赖快照不完整');
 const root=path.join(process.env.KEECO_SNAPSHOT_ROOT || '/workspace',state.root);
 if(digest(await fs.readFile(path.join(root,'package.json')))!==state.packageDigest ||
    digest(await fs.readFile(path.join(root,'package-lock.json')))!==state.lockDigest) throw Error('依赖来源已变化');
 try {await fs.lstat(path.join(root,'npm-shrinkwrap.json'));throw Error('npm shrinkwrap 需要单独的环境绑定');}
 catch(error){if(error.code!=='ENOENT') throw error;}
 const userConfig=path.join(state.directory,'user.npmrc'),globalConfig=path.join(state.directory,'global.npmrc');
 await fs.writeFile(userConfig,'',{flag:'wx'});await fs.writeFile(globalConfig,'',{flag:'wx'});
 const flags=['--offline','--ignore-scripts','--no-audit','--no-fund','--cache='+path.join(state.directory,'cache'),'--userconfig='+userConfig,'--globalconfig='+globalConfig];
 const runNpm=(args,cwd)=>new Promise((resolve,reject)=>{
  const child=spawn(process.env.KEECO_SNAPSHOT_NPM || '/usr/local/bin/npm',args,{cwd,stdio:['ignore','inherit','inherit']});
  child.on('error',reject);
  child.on('exit',(code,signal)=>code===0?resolve():reject(Error('依赖准备失败：'+(signal||code))));
 });
 for(let offset=0;offset<state.files.length;offset+=64)
  await runNpm(['cache','add',...flags,'--',...state.files.slice(offset,offset+64)],state.directory);
 const lock=JSON.parse(await fs.readFile(path.join(root,'package-lock.json'),'utf8'));
 const installLinks=Object.values(lock.packages).some(entry=>typeof entry.resolved==='string' && entry.resolved.startsWith('file:') && !entry.link);
 await runNpm(['ci',...flags,...(installLinks?['--install-links']:[])],root);
 await fs.rm(state.directory,{recursive:true,force:true});
}
`;
