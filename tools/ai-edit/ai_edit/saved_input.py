"""One root slider or one assembly argument. Child saved values are informational only."""
from __future__ import annotations
import ast,difflib,math,json
from pathlib import Path
from .contract import digest,decode,exact

def sidecar(entry):
    return Path(entry).with_suffix('.params.json').name

def read(raw):
    data=exact(decode(raw),'schema values')
    values=data['values']
    if (type(data['schema'])!=int or data['schema']!=1 or not isinstance(values,dict) or len(values)!=1
        or any(not k.isidentifier() or type(x) not in (float,int) or not 0<x<1000 for k,x in values.items())):
        raise ValueError('只接受单个数值覆盖')
    return values

def argument(raw,child,param):
    """Resolve exactly one unaliased-by-rebinding SDK call with a literal keyword."""
    from .plan_guard import _Source
    source=_Source(raw.decode('utf8'))
    nodes=list(ast.walk(source.tree))
    imports=[alias for node in nodes if isinstance(node,ast.Import) for alias in node.names if alias.name=='simplecadapi']
    calls=[node for node in nodes if isinstance(node,ast.Call) and isinstance(node.func,ast.Attribute)
           and node.func.attr=='use']
    if len(imports)!=1 or len(calls)!=1:raise ValueError('装配只支持单个明确的子件调用')
    call=calls[0]
    name=imports[0].asname or imports[0].name
    if len(call.args)!=1 or not isinstance(call.args[0],ast.Constant) or not isinstance(call.args[0].value,str):
        raise ValueError('装配使用动态路径，无法核对子件依赖。请使用固定的工程内相对路径。')
    if call.args[0].value!=child:
        raise ValueError('装配引用与已声明的子件参数文件不匹配，请核对子件路径。')
    if not (isinstance(call.func.value,ast.Name) and call.func.value.id==name
        and len(call.args)==1 and isinstance(call.args[0],ast.Constant) and call.args[0].value==child
        and len(call.keywords)==1 and call.keywords[0].arg==param
        and isinstance(call.keywords[0].value,ast.Constant) and type(call.keywords[0].value.value)==float
        and 0<call.keywords[0].value.value<1000):
        raise ValueError('装配必须以唯一的浮点字面量指定该零件参数')
    for node in nodes:
        if (isinstance(node,ast.Name) and node.id==name and not isinstance(node.ctx,ast.Load)
            or isinstance(node,ast.arg) and node.arg==name
            or isinstance(node,ast.alias) and node is not imports[0] and (node.asname or node.name)==name
            or isinstance(node,ast.Attribute) and node.attr=='use' and node is not call.func):
            raise ValueError('装配调用有重绑定风险')
    return source,call.keywords[0].value


def bind_worker(entry):
    """AppContainer only. Keep the SDK's parsing and runtime application of the saved values."""
    import simplecadapi.runtime.params as params
    files=list(entry.parent.glob('*.params.json'))
    if not files:return lambda:None
    file,=files
    child=entry.with_name(file.name.removesuffix('.params.json')+'.py')
    values=read(file.read_bytes())
    spec,=params.list_parameters(child)
    if (spec.name not in values or spec.kind!='float' or spec.declared!='literal' or spec.issues
        or spec.unit!='mm' or spec.control not in ('number','slider')):
        raise ValueError('覆盖与单个毫米参数不匹配')
    allowed=[values[spec.name]]
    if child!=entry:
        _,node=argument(entry.read_bytes(),child.name,spec.name)
        allowed.append(node.value)
    for x in allowed:
      if ((spec.min is not None and x<spec.min) or (spec.max is not None and x>spec.max)
        or (spec.step is not None and not math.isclose((x-(spec.min or 0))/spec.step,
                 round((x-(spec.min or 0))/spec.step),abs_tol=1e-8))):
        raise ValueError('保存值或装配实参不在滑块范围或步长内')
    if child==entry:
        prior=params.saved_params_file
        params.saved_params_file=lambda c:file if c.path.resolve()==entry.resolve() else prior(c)
        return lambda:None
    # An isolated worker serves exactly one operation. Observe the actual child
    # run, including the SDK override, without changing any supplied argument.
    from simplecadapi.runtime import runner
    original=runner.run_notebook
    observed=[]
    def record(path,*args,**kwargs):
        result=original(path,*args,**kwargs)
        if result.config.path.resolve()==child.resolve():
            if kwargs.get("saved") or kwargs.get("overrides")!={spec.name:node.value}:
                raise ValueError("装配覆盖与声明不符")
            observed.append(result.values.get(spec.name))
        return result
    runner.run_notebook=record
    def verified():
        if not observed or not all(type(x)==float and x==node.value for x in observed):
            raise ValueError("未能证实装配传值与零件运行值相同")
        return dict(child=child.name,parameter=spec.name,argument=node.value,actual=observed[0])
    return verified

def verify_packet(params,files,entry):
    key=sidecar(entry)
    if key not in files:
        if any(params.get(k) for k in ('saved','overrides','values')):
            raise ValueError('有效参数需要可核对的已保存覆盖，已暂停')
        return
    values=read(files[key])
    if params!={'saved':values,'values':values,'overrides':{}}:
        raise ValueError('实际运行参数和已保存数值不一致，拒绝修改')

def make_plan(files,entry,proof,target,thickness):
    """No compilation. Prove a unique parameter cell, one use, one stock and the measured face."""
    from .provenance.history import validate_history
    from .provenance.syntax import one
    from .provenance.scalar import _thickness
    from .plan_guard import _Source
    def require(ok):
        if not ok:raise ValueError('笔记本参数、装配传值和板厚的关系无法唯一证明')
    if 'failure' in proof:raise ValueError(proof['failure'])
    b=proof['binding']
    validate_history(b,target)
    require(all(b[k]==target[k] for k in ('definitionId','definitionBindingKey','occurrenceKey')))
    key,=[k for k in files if k.endswith('.params.json')]
    child=key.removesuffix('.params.json')+'.py'
    require(child in files)
    raw=files[key]
    (param,saved),=read(raw).items()
    old=saved
    if child!=entry:
        key=entry
        raw=files[entry]
        outer,value=argument(raw,child,param)
        old=value.value
        require(proof.get('childRun')==dict(child=child,parameter=param,argument=old,actual=old))
    site,=b['chain']
    path=site['path']
    require(path in files and path!=entry and Path(path).name==path and path.endswith('.py'))
    notebook=ast.parse(files[child].decode())
    source=_Source(files[path].decode())
    require(site['fileSha256']==source.digest)
    geom=one((f for f in source.tree.body if isinstance(f,ast.FunctionDef) and f.name==site['scope']),'几何函数有歧义')
    require(not geom.decorator_list and not geom.args.defaults and not geom.args.vararg and not geom.args.kwarg
            and not geom.args.kwonlyargs and not geom.args.posonlyargs and len(geom.args.args)==1)
    arg=geom.args.args[0].arg
    refs=[x for x in ast.walk(geom) if isinstance(x,ast.Name) and x.id==arg]
    first=geom.body[0]
    require(len(refs)==1 and isinstance(first,ast.Assign) and first.value is refs[0]
            and len(first.targets)==1 and isinstance(first.targets[0],ast.Name))
    name=first.targets[0].id
    traced=one((n for n in ast.walk(geom) if isinstance(n,ast.Call) and source.record(n)==site['call']),'缺少已跟踪的刀具')
    # Substitute the independently read argument in the static analysis tree only.
    # Only the root JSON or the one assembly literal can be changed.
    first.value=ast.copy_location(ast.Constant(old),first.value)
    spec=_thickness(geom,traced,target)
    require(spec.name==name and abs(old-target['entryMm'][2])<1e-6)
    imp=one((a for x in ast.walk(notebook) if isinstance(x,ast.Import) for a in x.names
             if a.name==Path(path).stem),'几何模块导入有歧义')
    assigns=[n for n in ast.walk(notebook) if isinstance(n,ast.Assign) and len(n.targets)==1
             and isinstance(n.targets[0],ast.Name) and n.targets[0].id==param]
    assign,=assigns
    require(isinstance(assign.value,ast.Constant) and type(assign.value.value)==float)
    call=one((c for c in ast.walk(notebook) if isinstance(c,ast.Call) and isinstance(c.func,ast.Attribute)
            and c.func.attr==geom.name and isinstance(c.func.value,ast.Name)
            and c.func.value.id==(imp.asname or imp.name)),'未找到唯一板厚调用点')
    require(len(call.args)==1 and not call.keywords and isinstance(call.args[0],ast.Name) and call.args[0].id==param)
    parents={child:node for node in ast.walk(notebook) for child in ast.iter_child_nodes(node)}
    uses=[node for node in ast.walk(notebook) if isinstance(node,ast.Name) and node.id==param
          and node is not assign.targets[0] and node is not call.args[0]]
    require(len(uses)==1 and isinstance(parents[uses[0]],ast.Tuple)
            and isinstance(parents[parents[uses[0]]],ast.Return))
    require(type(thickness) in (float,int) and .01<thickness<1000 and abs(old-thickness)>.01)
    if child==entry:
        desired=dict(schema=1,values={param:thickness})
        candidate=json.dumps(desired,ensure_ascii=False,indent=2)+'\n'
        require(read(candidate.encode())==desired['values'])
    else:
        lo,hi=outer.bounds(value)
        replacement=repr(float(thickness))
        candidate=(raw[:lo]+replacement.encode()+raw[hi:]).decode()
        outer.compare([(lo,hi,replacement)],candidate)
        require(argument(candidate.encode(),child,param)[1].value==thickness)
    info=dict(parameter=param,operation='setThickness',originalMm=old,valueMm=thickness,defaultMm=assign.value.value,
              savedMm=saved,parameterOriginalMm=old,parameterValueMm=thickness,shared=False,unit='mm',
              impact=['更新当前工程已保存的板厚覆盖','顶面和盲孔止面随板厚移动'],
              preserve=['参数声明默认值','底面基准 Z=0','孔径、位置、孔深及贯通结构','装配放置'])
    if child!=entry:
        info.update(argumentMm=old,child=child)
        info['impact'][0]='仅更新本次装配传入的板厚'
        info['preserve'].insert(0,'零件单独打开时的保存值')
    b.update(level='L1',path=key,memberKey='P_'+digest([entry,param])[:16],sourceInfo=info,
             originalSha256=digest(raw),equivalentSha256=digest(raw),candidateSha256=digest(candidate.encode()),
             parameterProof=dict(module=path,scope=geom.name,parameter=param,argument=arg,
                                 declaration=assign.lineno,call=call.lineno))
    patch=''.join(difflib.unified_diff(raw.decode().splitlines(True),candidate.splitlines(True),fromfile=key,tofile=key))
    return dict(level='L1',binding=b,candidate=candidate,equivalent=raw.decode()),key,patch
