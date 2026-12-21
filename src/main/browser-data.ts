import { isDeepStrictEqual } from 'node:util'
import {
  dataRequest,
  backupBytes,
  browserBackup,
  type BrowserBackup,
  type BrowserDataRequest,
  type BrowserDataResult
} from '../shared/browser-data'

// Quota-managed bytes exclude localStorage. Do not display zero for a closed
// origin whose key/value sizes are unavailable. Keep all values in the host.
export async function siteBytes(
  usage: number | undefined,
  local: () => Promise<string[][]>
): Promise<number | undefined> {
  if (usage === undefined) return
  try {
    return usage + (await local()).reduce((sum, [k, v]) => sum + (k.length + v.length) * 2, 0)
  } catch {
    return
  }
}

export const parseDataRequest = (value: unknown): BrowserDataRequest => {
  const input = dataRequest.parse(value)
  if (input.action === 'restore' && Buffer.byteLength(JSON.stringify(input.backup)) > backupBytes)
    throw Error('Backup exceeds 10 MiB')
  return input
}

export async function replaceData(
  next: BrowserBackup,
  read: () => Promise<BrowserBackup>,
  write: (copy: BrowserBackup) => Promise<void>
): Promise<BrowserBackup> {
  const old = await read()
  if (old.excluded.length) throw Error('Original cannot be restored')
  try {
    await write(next)
    if (!isDeepStrictEqual(await read(), next)) throw Error('Readback mismatch')
  } catch (error) {
    try {
      await write(old)
      if (!isDeepStrictEqual(await read(), old)) throw Error()
    } catch {
      throw new RecoveryError(old)
    }
    throw error
  }
  return old
}
class RecoveryError extends Error {
  constructor(readonly backup: BrowserBackup) {
    super('Restore original backup')
  }
}

// Only ever evaluated in a fresh, script-free document for the application's
// own origin. No page methods or scripts from the uploaded document run here.
const program = String.raw`async ({app,copy,mode})=>{
 const request=r=>new Promise((resolve,reject)=>{
    r.onsuccess=()=>resolve(r.result)
    r.onerror=()=>reject(r.error)
    r.onblocked=()=>reject(Error('Database in use'))
 })
 const list=async()=> (await indexedDB.databases()).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)
 const local=Object.keys(localStorage).sort().map(key=>[key,localStorage.getItem(key)])
 const databases=[],excluded=[]
 if(mode==='inspect'){
   const bytes=(await navigator.storage.estimate().catch(()=>({}))).usage
   return {tabs:[], bytes:bytes===undefined?undefined:bytes+local.reduce((sum,[k,v])=>sum+(k.length+v.length)*2,0)}
 }
 if(mode==='clear'||copy){
   for(const db of await list())await request(indexedDB.deleteDatabase(db.name))
   localStorage.clear()
   if(!copy)return
   for(const {name,version,stores} of copy.databases){
     const open=indexedDB.open(name,version)
     open.onupgradeneeded=()=>{
       const db=open.result
       for(const def of stores){
         const store=db.createObjectStore(def.name,{keyPath:def.keyPath,autoIncrement:def.autoIncrement})
         for(const idx of def.indexes)store.createIndex(idx.name,idx.keyPath,{unique:idx.unique,multiEntry:idx.multiEntry})
         // Advance the generator before restoring records, even when the last
         // generated record was deleted. A temporary key never survives commit.
         if(def.autoIncrement && def.nextKey>1){
           const last=def.nextKey-1
           if(def.keyPath===null)store.add({},last)
           else store.add(def.keyPath.split('.').reduceRight((value,key)=>({[key]:value}),last))
           store.delete(last)
         }
         for(const [key,value] of def.entries){
            if(def.keyPath===null)store.add(value,key)
            else store.add(value)
         }
       }
     }
     ;(await request(open)).close()
   }
   for(const [key,value] of copy.local)localStorage.setItem(key,value)
   return
 }
 const supported=(v,seen=new WeakSet())=>{
   if(v===null || typeof v==='boolean'||typeof v==='string')return true
   if(typeof v==='number')return Number.isFinite(v)&&!Object.is(v,-0)
   if(typeof v!=='object'||seen.has(v))return false
   seen.add(v)
   if(Array.isArray(v))return Object.keys(v).length===v.length&&v.every(x=>supported(x,seen))
   return Object.getPrototypeOf(v)===Object.prototype&&!Object.hasOwn(v,"__proto__")&&Object.values(v).every(x=>supported(x,seen))
 }
 for(const {name,version} of await list()){
   const db=await request(indexedDB.open(name))
   const stores=[]
   try{
     for(const key of db.objectStoreNames){
       const tx=db.transaction(key,'readwrite')
       const store=tx.objectStore(key)
       const indexes=Array.from(store.indexNames).map(name=>{
         const {keyPath,unique,multiEntry}=store.index(name)
         return {name,keyPath,unique,multiEntry}
       })
       const entries=[]
       await new Promise((resolve,reject)=>{
          const r=store.openCursor()
          r.onerror=()=>reject(r.error)
          r.onsuccess=()=>{
             const cursor=r.result
             if(!cursor)return resolve()
             const entry=[cursor.primaryKey,cursor.value]
             if(supported(entry))entries.push(entry)
             else excluded.push(name+'/'+key+' #'+(entries.length+excluded.length+1))
             cursor.continue()
          }
       })
       const def={name:key,keyPath:store.keyPath,autoIncrement:store.autoIncrement,indexes,entries}
       if(store.autoIncrement){
         // IndexedDB exposes the next key only on insert. Abort the transaction
         // so neither the probe record nor the generator advance is persisted.
         const finished=new Promise(resolve=>{tx.onabort=tx.oncomplete=resolve})
         try{
           def.nextKey=await request(store.add({}))
           tx.abort()
           if(!Number.isSafeInteger(def.nextKey))throw Error()
         }catch{
           excluded.push(name+'/'+key+' (autoIncrement)')
           await finished
           continue
         }
         await finished
       }
       stores.push(def)
     }
   }finally{db.close()}
   databases.push({name,version,stores})
 }
 return {app,version:1,local,databases,excluded}
}`

export async function applicationData(
  input: Extract<BrowserDataRequest, { app: string }>,
  evaluate: (code: string) => Promise<unknown>
): Promise<BrowserDataResult> {
  const run = (mode: string, copy?: BrowserBackup): Promise<unknown> => {
    const args = JSON.stringify({ app: input.app, mode, copy })
    return evaluate('(' + program + ')(JSON.parse(' + JSON.stringify(args) + '))')
  }
  const read = async (): Promise<BrowserBackup> => {
    const snapshot = browserBackup.parse(await run('read'))
    if (Buffer.byteLength(JSON.stringify(snapshot)) > backupBytes)
      throw Error('Backup exceeds 10 MiB')
    return snapshot
  }
  if (input.action === 'backup') return { tabs: [], backup: await read() }
  if (input.action === 'restore') {
    try {
      const backup = await replaceData(input.backup, read, async (copy) => {
        await run('write', copy)
      })
      return { tabs: [], backup }
    } catch (error) {
      if (error instanceof RecoveryError)
        return { tabs: [], error: 'rollback', backup: error.backup }
      throw error
    }
  }
  if (input.action === 'clear') {
    await run('clear')
    const after = await read()
    if (after.local.length || after.databases.length) throw Error('Application data still present')
  }
  return (await run('inspect')) as BrowserDataResult
}
