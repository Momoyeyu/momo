"""Attach to the user's explicitly selected running Fabric client; never launch/login."""
import hashlib, json, os, stat, re, tempfile, zipfile
from pathlib import Path
import httpx
from .minecraft import minecraft, MinecraftError
DIRECTORY = Path.home()/'.momo'/'minecraft-bridge'
def mod_resource():
    from .mods import integration_root
    root = integration_root('momo.minecraft')
    if root is None:
        raise MinecraftError('Enable the Minecraft Mod first')
    return root/'resources/minecraft/momo-fabric-companion-0.1.0.jar'

def read(session):
    if not isinstance(session, str) or not re.fullmatch(r'[1-9][0-9]{0,9}',session):
        raise MinecraftError('Invalid session')
    try:
        fd=os.open(DIRECTORY/(session+'.json'),os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
        with os.fdopen(fd) as stream:
            info=os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid() or info.st_mode&0o077 or info.st_size>4096: raise ValueError()
            value=json.load(stream)
        if (type(value['pid']) is not int or value['pid']!=int(session)
            or type(value['port']) is not int or not 1024<=value['port']<=65535
            or not isinstance(value['token'],str) or not re.fullmatch(r'[!-~]{32,512}',value['token'])):
            raise ValueError()
        os.kill(value['pid'],0)
        return value
    except (OSError,ValueError,KeyError,TypeError,OverflowError): raise MinecraftError('Game session unavailable') from None

def inspect(session):
    value=read(session)
    try:
        with httpx.Client(timeout=2,trust_env=False) as client:
            response=client.post(f"http://127.0.0.1:{value['port']}/command",headers={'Authorization':'Bearer '+value['token']},json={'type':'ping'})
            response.raise_for_status();data=response.json()
        if not isinstance(data,dict) or type(data.get('protocol')) is not int or data['protocol']!=1:
            raise ValueError()
        return value,data
    except (httpx.HTTPError,ValueError): raise MinecraftError('Game bridge unavailable') from None

def sessions():
    rows=[]
    # Old JVM session files must not consume the live-client result limit.
    # Prefer newest files, while bounding both discovery and network probes.
    candidates = []
    for path in DIRECTORY.glob('*.json'):
        try:
            if re.fullmatch(r'[1-9][0-9]{0,9}', path.stem):
                candidates.append((path.lstat().st_mtime_ns, path))
        except OSError:
            continue  # A client removed its session file while the picker was open.
    for _, path in sorted(candidates, reverse=True)[:256]:
        try:
            value,data=inspect(path.stem)
            rows.append({'id':path.stem,'pid':value['pid'],'ready':bool(data.get('world')),'world':data.get('world'),'account':data.get('account'),'playerName':data.get('playerName'),'worldName':data.get('worldName'),'dimension':data.get('dimension')})
            if len(rows)>=16:break
        except MinecraftError: continue
    return {'sessions':rows}

def attach(session,world,account,permissions,client,lease):
    minecraft.gate(client,lease)
    value,data=inspect(session)
    if not world or not account or data.get('world')!=world or data.get('account')!=account or 'game.observe' not in permissions: raise MinecraftError('Selected game identity changed')
    return minecraft.connect(value['port'],value['token'],world,account,permissions,client,lease,value['pid'])

def require_fabric_dependency(companion, directory):
    dependency = json.loads(companion.with_name('dependency.json').read_bytes())['baritone']
    # Check the expected name first in large modpacks. A renamed dependency
    # remains valid only when its complete file digest matches.
    for candidate in sorted(directory.glob('*.jar'), key=lambda p:p.name != dependency['file']):
        if candidate.is_symlink() or not candidate.is_file():
            continue
        try:
            with candidate.open('rb') as stream:
                info = os.fstat(stream.fileno())
                if (not candidate.is_symlink() and stat.S_ISREG(info.st_mode)
                        and info.st_size <= dependency['maxBytes']
                        and hashlib.file_digest(stream, 'sha256').hexdigest() == dependency['sha256']):
                    return
        except OSError:
            continue
    raise MinecraftError(f"Install {dependency['file']} in the selected instance first")

def install(instance_path):
    root=Path(instance_path).expanduser()
    if not root.is_dir() or root.is_symlink() or any(p.is_symlink() for p in root.parents): raise MinecraftError('Select an existing game instance')
    mod = mod_resource()
    if not mod.is_file(): raise MinecraftError('Companion mod resource unavailable')
    dest=root/'mods'
    if dest.is_symlink(): raise MinecraftError('Symlink mod directory forbidden')
    require_fabric_dependency(mod, dest)
    dest.mkdir(exist_ok=True)
    target=dest/mod.name
    updated=False
    previous=None
    if target.exists() or target.is_symlink():
        info=target.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_size>128*1024*1024: raise MinecraftError('Existing mod is not a regular companion resource')
        if target.read_bytes()==mod.read_bytes(): return {'installed':True,'updated':False,'restartRequired':True}
        # The explicit install operation may replace our managed companion, never another mod.
        try:
            with zipfile.ZipFile(target) as archive:
                metadata=archive.getinfo('fabric.mod.json')
                if metadata.file_size>65536: raise ValueError()
                value=json.loads(archive.read(metadata))
                if value.get('id')!='momo_companion' or value.get('entrypoints',{}).get('client')!=['dev.momo.CompanionClient']: raise ValueError()
        except (OSError,ValueError,KeyError,TypeError,AttributeError,zipfile.BadZipFile):
            raise MinecraftError('Existing file is not the managed momo companion; it was left unchanged') from None
        previous=(info.st_dev,info.st_ino,info.st_mtime_ns,info.st_size)
        updated=True
    fd,temporary=tempfile.mkstemp(prefix='.momo-companion-',suffix='.tmp',dir=dest)
    try:
        with os.fdopen(fd,'wb') as out:
            out.write(mod.read_bytes());out.flush();os.fsync(out.fileno())
        if updated:
            current=target.lstat()
            if (current.st_dev,current.st_ino,current.st_mtime_ns,current.st_size)!=previous: raise MinecraftError('Companion changed during update; retry installation')
            os.replace(temporary,target)
        else:
            # A concurrent file appearing at the destination must not be overwritten.
            os.link(temporary,target)
    finally:
        Path(temporary).unlink(missing_ok=True)
    return {'installed':True,'updated':updated,'restartRequired':True}
