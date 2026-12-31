"""Portable openat-style file operations. Only directories inside the share are opened."""
import datetime, errno, json, os, shutil, stat, sys, uuid
from contextlib import contextmanager

ROOT, ACTION, PAYLOAD = sys.argv[1:]
args = json.loads(PAYLOAD)
DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK

class Problem(Exception):
    def __init__(self, status, message):
        self.status, self.message = status, message

def info(fd, name):
    return os.stat(name, dir_fd=fd, follow_symlinks=False)

@contextmanager
def folder(parts):
    fd = os.open(ROOT, DIR)
    try:
        for name in parts:
            nxt = os.open(name, DIR, dir_fd=fd)
            os.close(fd)
            fd = nxt
        yield fd
    finally:
        os.close(fd)

def absent(fd, name):
    try:
        info(fd, name)
    except FileNotFoundError:
        return
    raise Problem(409, "Un fichier ou dossier porte déjà ce nom")

def remove(fd, name):
    if stat.S_ISDIR(info(fd, name).st_mode):
        child = os.open(name, DIR, dir_fd=fd)
        try:
            for item in os.listdir(child):
                remove(child, item)
        finally:
            os.close(child)
        os.rmdir(name, dir_fd=fd)
    else:
        os.unlink(name, dir_fd=fd)

def copy(source, name, target, dest):
    mode = info(source, name).st_mode
    if stat.S_ISDIR(mode):
        src = os.open(name, DIR, dir_fd=source)
        try:
            os.mkdir(dest, dir_fd=target)
            dst = os.open(dest, DIR, dir_fd=target)
            try:
                for item in os.listdir(src):
                    copy(src, item, dst, item)
            finally:
                os.close(dst)
        finally:
            os.close(src)
    elif stat.S_ISREG(mode):
        with os.fdopen(os.open(name, FILE, dir_fd=source), "rb") as f:
            if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
                raise Problem(400, "Fichier spécial non pris en charge")
            with os.fdopen(os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o664 | (mode & 0o111), dir_fd=target), "wb") as out:
                shutil.copyfileobj(f, out)
    else:
        raise Problem(400, "Impossible de copier un lien symbolique ou un fichier spécial")

def emit(data):
    print(json.dumps(data, ensure_ascii=False), flush=True)

def main():
    parts = args.get("folder", [])
    name = args.get("name")
    if ACTION in ("list", "mkdir", "upload"):
        with folder(parts) as fd:
            if ACTION == "list":
                rows = []
                for item in os.listdir(fd):
                    try:
                        s = info(fd, item)
                    except FileNotFoundError:
                        continue
                    kind = "directory" if stat.S_ISDIR(s.st_mode) else "file" if stat.S_ISREG(s.st_mode) else "other"
                    rows.append(dict(name=item, type=kind, size=s.st_size, modified=datetime.datetime.fromtimestamp(s.st_mtime, datetime.timezone.utc).isoformat()))
                return dict(files=rows)
            absent(fd, name)
            if ACTION == "mkdir":
                os.mkdir(name, dir_fd=fd)
            else:
                tmp = ".powerpilot-upload-" + uuid.uuid4().hex
                size = 0
                try:
                    with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o664, dir_fd=fd), "wb") as out:
                        while True:
                            block = sys.stdin.buffer.read(65536)
                            if not block:
                                break
                            size += len(block)
                            if size > 1024**3:
                                raise Problem(413, "Maximum 1 Gio par fichier")
                            out.write(block)
                    if args.get('expected') is not None and size != int(args['expected']):
                        raise Problem(400, 'Téléversement incomplet')
                    os.link(tmp, name, src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
                finally:
                    try: os.unlink(tmp, dir_fd=fd)
                    except FileNotFoundError: pass
                return dict(ok=True, size=size)
            return dict(ok=True)
    path = args["path"]
    with folder(path[:-1]) as fd:
        old = path[-1]
        mode = info(fd, old).st_mode
        if ACTION == "rename":
            if old != name:
                absent(fd, name)
                os.rename(old, name, src_dir_fd=fd, dst_dir_fd=fd)
        elif ACTION == "delete":
            remove(fd, old)
        elif ACTION == "download":
            if stat.S_ISLNK(mode):
                raise Problem(403, "Les liens symboliques ne sont pas suivis dans Fichiers partagés")
            if not stat.S_ISREG(mode):
                raise Problem(400, "Fichier invalide")
            with os.fdopen(os.open(old, FILE, dir_fd=fd), "rb") as f:
                s = os.fstat(f.fileno())
                if not stat.S_ISREG(s.st_mode):
                    raise Problem(400, "Fichier invalide")
                emit(dict(size=s.st_size, name=old))
                shutil.copyfileobj(f, sys.stdout.buffer)
            return None
        elif ACTION in ("copy", "move"):
            if ACTION == "move" and path[:-1] == parts:
                return dict(ok=True)
            if not (stat.S_ISREG(mode) or stat.S_ISDIR(mode)):
                raise Problem(400, "Fichier spécial non pris en charge")
            with folder(parts) as target:
                absent(target, old)
                if ACTION == "move":
                    os.rename(old, old, src_dir_fd=fd, dst_dir_fd=target)
                else:
                    tmp = ".powerpilot-copy-" + uuid.uuid4().hex
                    try:
                        copy(fd, old, target, tmp)
                        absent(target, old)
                        if stat.S_ISREG(mode):
                            os.link(tmp, old, src_dir_fd=target, dst_dir_fd=target, follow_symlinks=False)
                        else:
                            os.rename(tmp, old, src_dir_fd=target, dst_dir_fd=target)
                    finally:
                        try: remove(target, tmp)
                        except FileNotFoundError: pass
        else:
            raise Problem(400, "Action invalide")
    return dict(ok=True)

try:
    result = main()
    if result is not None:
        emit(result)
except Problem as exc:
    emit(dict(error=exc.message, status=exc.status))
except OSError as exc:
    status, message = {
        errno.ENOENT: (404, "Fichier introuvable"),
        errno.EEXIST: (409, "Un fichier ou dossier porte déjà ce nom"),
        errno.ELOOP: (403, "Les liens symboliques ne sont pas suivis dans Fichiers partagés"),
        errno.ENOTDIR: (403, "Les liens symboliques ne sont pas suivis dans Fichiers partagés"),
        errno.EACCES: (403, "Accès refusé"),
        errno.EPERM: (403, "Accès refusé"),
    }.get(exc.errno, (500, "Opération de fichier impossible"))
    emit(dict(error=message, status=status))
