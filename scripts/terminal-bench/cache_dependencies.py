"""Cache the exact signed-repository apt dependencies; no task/workspace edits."""
from pathlib import Path
import subprocess,shlex,json,hashlib,urllib.request,urllib.parse,concurrent.futures,tarfile,time,sys
import argparse
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--root',type=Path,required=True)
parser.add_argument('--container',required=True,help='A disposable task container currently installing KIT')
args=parser.parse_args()
root=args.root.expanduser().resolve()
container=args.container
cache=root/'kit-deps-cache'
cache.mkdir(exist_ok=True)
def docker(*args):
 return subprocess.check_output(['docker','exec',container,*args],text=True,timeout=60)
subprocess.run(['docker','cp',container+':/var/cache/apt/archives/.',str(cache)],check=True,timeout=60)
uris=docker('apt-get','--print-uris','-qq','--yes','-o','Debug::NoLocking=true','install','--no-install-recommends','libwebkit2gtk-4.1-0','libgtk-3-0','ca-certificates','python3','socat')
items={}
for line in uris.splitlines():
 if not line.startswith("'"):continue
 url,name,size,*_=shlex.split(line)
 parsed=urllib.parse.urlsplit(url)
 if parsed.hostname not in ['archive.ubuntu.com','security.ubuntu.com'] or '/' in name or not name.endswith('.deb'):raise RuntimeError('Unexpected repository/package path')
 items[name]={'url':urllib.parse.urlunsplit(('https',parsed.netloc,parsed.path,parsed.query,'')),'size':int(size)}
files=set(items)|{p.name for p in cache.glob('*.deb')}
packages=sorted({name.split('_')[0] for name in files})
metadata=docker('apt-cache','show',*packages)
hashes={}
for block in metadata.split('\n\n'):
 row=dict(line.split(': ',1) for line in block.splitlines() if ': ' in line and not line.startswith(' '))
 if 'Filename' in row and 'SHA256' in row:
  hashes[Path(row['Filename']).name]=row['SHA256']
  if all(k in row for k in ['Package','Version','Architecture']):
   local_name=row['Package']+'_'+row['Version'].replace(':','%3a')+'_'+row['Architecture']+'.deb'
   hashes[local_name]=row['SHA256']
if files-set(hashes):raise RuntimeError('Missing signed-metadata hashes: '+str(files-set(hashes)))
def download(item):
 name,row=item
 path=cache/name
 if path.exists() and hashlib.sha256(path.read_bytes()).hexdigest()==hashes[name]:return name
 data=urllib.request.urlopen(row['url'],timeout=120).read()
 if len(data)!=row['size'] or hashlib.sha256(data).hexdigest()!=hashes[name]:raise RuntimeError('Package integrity mismatch '+name)
 temporary=path.with_suffix('.download');temporary.write_bytes(data);temporary.replace(path)
 return name
with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
 for name in pool.map(download,items.items()):print('cached',name,flush=True)
# Copying a file while apt acquired it cannot silently admit partial data.
for path in cache.glob('*.deb'):
 if path.name not in hashes or hashlib.sha256(path.read_bytes()).hexdigest()!=hashes[path.name]:raise RuntimeError('Cached file integrity mismatch '+path.name)
manifest={'created_at_epoch':time.time(),'source':'Ubuntu apt metadata in the current unchanged task container','packages':{p.name:hashes[p.name] for p in sorted(cache.glob('*.deb'))}}
(cache/'checksums.sha256').write_text(''.join(f'{sha}  {name}\n' for name,sha in manifest['packages'].items()))
temporary=root/'kit-deps-cache.tar.tmp'
with tarfile.open(temporary,'w') as archive:
 for name in [*manifest['packages'],'checksums.sha256']:archive.add(cache/name,arcname=name,recursive=False)
final=root/'kit-deps-cache.tar';temporary.replace(final)
manifest['archive_sha256']=hashlib.sha256(final.read_bytes()).hexdigest()
(root/'kit-deps-cache-manifest.json').write_text(json.dumps(manifest,indent=2)+'\n')
print(json.dumps({'packages':len(manifest['packages']),'bytes':final.stat().st_size,'sha256':manifest['archive_sha256']}),flush=True)
