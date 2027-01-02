"""Open only bounded disposable offline copies. The host never imports a project."""
from pathlib import Path
import argparse, hashlib, json, os, re, stat, sys, time
W=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(W/'src-course/tools/m05'))
from run import serve

def component(text):
    if not re.fullmatch('[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}',text) or os.path.isreserved(text):
        raise ValueError('无效副本名或样件名')
    return text

def safe(p,dir=False):
    st=p.lstat()
    if (st.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT or p.resolve()!=p or
        (not stat.S_ISDIR(st.st_mode) if dir else
        (not stat.S_ISREG(st.st_mode) or st.st_nlink!=1 or st.st_size>16<<20))):
        raise ValueError('拒绝链接、特殊文件或超限文件')
    return p

def prepare(name,sample,resume):
    if name.lower() in ('original','e5-runtime') or name.lower().startswith('e5-'):
        raise ValueError('请使用新的独立副本名')
    base=safe(W/'fixtures',True)
    root=base/name
    if resume:
        safe(root,True)
        safe(safe(root/'history',True)/'versions.sqlite3')
        previous=component(safe(root/'sample.txt').read_text('ascii'))
        if sample and sample!=previous:raise ValueError('重开时选择的示例与副本来源不符')
        sample=previous
    sample=sample or 'b60'
    src=safe(base/'original' if sample=='b60' else safe(W/'samples',True)/sample,True)
    inp={}
    for f in src.iterdir():
        if f.name.startswith('.') or f.suffix not in ('.py','.json') or os.path.isreserved(f.name):
            raise ValueError('示例只允许单层 Python 源码和入口的拆解记录')
        inp[f.name]=safe(f).read_bytes()
        if len(inp)>256 or sum(map(len,inp.values()))>32<<20:raise ValueError('工程超过限制')
    hints=[n for n in inp if n.endswith('.explode.json')]
    if len(hints)!=1 or not hints[0].endswith('.explode.json'):
        raise ValueError('请提供唯一入口的 .explode.json')
    entry=hints[0].removesuffix('.explode.json')+'.py'
    data=[n for n in inp if n.endswith('.json') and n!=hints[0]]
    if len(data)>1 or any(not n.endswith('.params.json') or n.removesuffix('.params.json')+'.py' not in inp for n in data):
        raise ValueError('不接受未声明的参数文件')
    if entry not in inp:raise ValueError('缺少与拆解记录同名的建模入口')
    seed={n:hashlib.sha256(data).hexdigest() for n,data in inp.items()}
    dest=root/'model'
    if not resume:
        root.mkdir()
        safe(root,True)
        dest.mkdir()
        safe(dest,True)
        for n,data in inp.items():
            with (dest/n).open('xb') as f:f.write(data)
            if safe(dest/n).read_bytes()!=data:raise ValueError('复制后输入不一致')
        with (root/'initial.json').open('x') as f:json.dump(seed,f,indent=2)
        with (root/'sample.txt').open('x') as f:f.write(sample)
    safe(dest,True)
    for file in dest.iterdir():
        if file.name=='.sca-editor':safe(file,True)
        else:safe(file)
    os.environ.update(SCA_OFFLINE_FIXTURE=str(dest),SCA_OFFLINE_SEED=json.dumps(seed))
    return root,dest/entry

def main():
    p=argparse.ArgumentParser()
    p.add_argument('name',type=component)
    p.add_argument('--port',type=int,default=20420)
    p.add_argument('--sample',type=component)
    p.add_argument('--offline',action='store_true',required=True)
    p.add_argument('--resume',action='store_true')
    p.add_argument('--inspect',action='store_true',help='仅使用普通检查工具，不开放 AI 几何编辑')
    p.add_argument('--open-browser',action='store_true')
    a=p.parse_args()
    if not 1024<=a.port<65535:p.error('端口超出范围')
    os.environ['SCA_OFFLINE_INSPECT']='1' if a.inspect else '0'
    root,entry=prepare(a.name,a.sample,a.resume)
    launch=root/('run-'+str(time.time_ns()))
    launch.mkdir()
    with serve(entry,launch,a.port) as url:
        if url!=f'http://127.0.0.1:{a.port}/':raise ValueError('仅限本机')
        print(url,launch,flush=True)
        (launch/'READY').write_text(url)
        if a.open_browser:
            try:os.startfile(url)
            except OSError:print('请手动使用浏览器打开上面的本机地址。',flush=True)
        try:
            while not (launch/'STOP').exists():time.sleep(.4)
        except KeyboardInterrupt:pass
        finally:(launch/'STOP').touch()
if __name__=='__main__':main()
