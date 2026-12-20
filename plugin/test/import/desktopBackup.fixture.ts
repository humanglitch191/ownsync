// Independent filesystem harness for migration writer and Worker tests.
import {moveFolder,publishedAfterFailure,type Publish} from '../../src/import/backupFolder';
import type { BackupDestination, BackupDirectory } from '../../src/import/writer';

type FS = Pick<typeof import('fs/promises'), 'lstat' | 'mkdir' | 'mkdtemp' | 'readFile' | 'readdir' | 'realpath' | 'rename' | 'rm' | 'rmdir' | 'statfs' | 'open'>;
type Paths = Pick<typeof import('path'), 'join' | 'dirname' | 'relative' | 'isAbsolute' | 'sep'>;

export function desktopBackupDirectory(fs: FS, path: Paths, root: string): BackupDirectory {
    async function* files(folder: string): AsyncGenerator<string> {
        for (const entry of await fs.readdir(path.join(root, folder), { withFileTypes: true })) {
            const relative = folder ? folder + '/' + entry.name : entry.name;
            if (entry.isDirectory()) yield* files(relative);
            else if (entry.isFile()) yield relative;
            else throw Error('Unexpected entry in backup ' + relative);
        }
    }
    return {
        async list() {
            const paths: string[] = [];
            for await (const file of files('')) paths.push(file);
            return paths;
        },
        read: relative => fs.readFile(path.join(root, relative)),
    };
}

export async function desktopBackup(fs: FS, path: Paths, vault: string, parent: string): Promise<BackupDestination> {
    if (!path.isAbsolute(parent)) throw Error('Type the full path of a folder outside this vault, not just its name.');
    const [vaultRoot, outside] = await Promise.all([fs.realpath(vault), fs.realpath(parent).catch(error => {
        const cause: unknown = error;
        if (!cause || typeof cause !== 'object' || !('code' in cause) || cause.code !== 'ENOENT' && cause.code !== 'ENOTDIR') throw error;
        throw Error('No folder at ' + parent + '. Make the folder first, then type its full path.');
    })]);
    const relative = path.relative(vaultRoot, outside);
    if (!relative || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
        throw Error('Choose a backup folder outside the vault');
    // Also refuse a case alias on a case-insensitive volume.
    for (let dir = outside; ; dir = path.dirname(dir)) {
        const [a, b] = await Promise.all([fs.lstat(vaultRoot), fs.lstat(dir)]);
        if (a.ino && a.ino === b.ino && a.dev === b.dev) throw Error('Choose a backup folder outside the vault');
        if (dir === path.dirname(dir)) break;
    }
    const available=async()=>{
        const {bavail,bsize}=await fs.statfs(outside);
        return Math.min(Number.MAX_SAFE_INTEGER,bavail*bsize);
    };
    function output(root:string,publish:Publish,discard:()=>Promise<void|string>){
        let manifest:Uint8Array|undefined,left:string|undefined;
        return {
            ...desktopBackupDirectory(fs, path, root),
            location: root,
            async write(relative:string, bytes:Uint8Array) {
                const file = path.join(root, relative);
                await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
                const handle = await fs.open(file, 'wx', 0o600);
                try { await handle.writeFile(bytes); await handle.sync(); }
                finally { await handle.close(); }
                if (relative === 'inventory.json') manifest = bytes.slice();
            },
            publish: () => publish(() => manifest, p => { left = p }), leftover: () => left, discard,
        };
    }
    return {available,
        forMove:(key,delta)=>moveFolder(key,delta,'Ownsync backup ',{
            containers:async()=>(await fs.readdir(outside,{withFileTypes:true})).filter(e=>e.isDirectory()).map(e=>path.join(outside,e.name)),
            createContainer:async name=>{const p=path.join(outside,name);await fs.mkdir(p,{mode:0o700});return p},
            async exists(p){
                try{if(!(await fs.lstat(p)).isDirectory())throw Error('Unexpected backup entry '+p);return true}
                catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return false;throw e}
            },
            mkdir:p=>fs.mkdir(p,{mode:0o700}),rename:(a,b)=>fs.rename(a,b),remove:p=>fs.rm(p,{recursive:true}),
            directory:p=>desktopBackupDirectory(fs,path,p),output:(p,publish)=>output(p,publish,()=>fs.rm(p,{recursive:true,force:true})),
        },available),
        async begin(){
            const container=await fs.mkdtemp(path.join(outside,'Ownsync backup ')),root=path.join(container,'unverified');
            try{await fs.mkdir(root,{mode:0o700})}catch(error){
                // Remove the container only while it is empty and this attempt created it.
                try{if(!(await fs.readdir(container)).length)await fs.rmdir(container)}catch{/* keep the original error */}
                throw error;
            }
            return output(root,async(manifest,leftover)=>{
                const final=path.join(container,'verified');
                try{await fs.rename(root,final)}catch(error){
                    const published=await publishedAfterFailure(()=>fs.lstat(final).then(s=>s.isDirectory(),()=>false),desktopBackupDirectory(fs,path,final),manifest());
                    if(!published){
                        if(published===undefined && error && typeof error==='object')Object.assign(error,{partial:final});
                        throw error;
                    }
                    try{await fs.rm(root,{recursive:true,force:true})}catch{leftover(root)}
                }
                return final;
            },async()=>{
                // Remove only this attempt's folder, then the container if nothing else is in it.
                await fs.rm(root,{recursive:true,force:true});
                if(!(await fs.readdir(container)).length)await fs.rmdir(container);
            });
        },
    };
}
