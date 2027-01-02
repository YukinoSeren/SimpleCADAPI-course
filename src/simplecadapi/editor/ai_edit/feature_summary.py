"""Public dimension summaries contain neither page credentials nor private task text."""
def source_info(source,contract,request):
    if source.get('sourceInfo'):return source['sourceInfo']
    if not source:return None
    impact=source.get('parameterImpact',{})
    count=len(source.get('members',[]))
    return dict(parameter='成员孔径',originalMm=contract['target']['diameterMm'],valueMm=request['diameterMm'],
                impact=[impact.get('notice') or f'同组 {count} 孔，仅对所选成员建立独立例外'],
                preserve=['孔深、孔位、其余成员与装配放置'],shared=bool(impact.get('shared',count>1)),
                operation='setDiameter',unit='mm')

def initial_dimensions(files,entry,parameters):
    from .saved_input import argument,read,sidecar
    values=dict(parameters.get('values',{}))
    for key in files:
        if key.endswith('.params.json') and key!=sidecar(entry):
            param,=read(files[key])
            child=key.removesuffix('.params.json')+'.py'
            values[param]=argument(files[entry],child,param)[1].value
    return values

def catalogue(node,initial):
    m=node['metadata']
    public={'parameters':m.get('dimensions',initial.get('dimensions',initial['parameters'].get('values',{})))}
    if node['versionId']!='V0':public['request']='已验证修改'
    if m.get('sourceInfo'):public['sourceInfo']=m['sourceInfo']
    if m.get('parameters',{}).get('saved'):public['parameters']={**public['parameters'],**m['parameters']['values']}
    return dict(versionId=node['versionId'],parentVersionId=node['parentVersionId'],
                restoredFrom=node['restoredFrom'],createdMs=node['createdNs']//1000000,metadata=public)
