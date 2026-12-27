
import json,struct,numpy as np,glob,os
def uvcheck(p):
    d=open(p,'rb').read()
    n=struct.unpack('<I',d[12:16])[0]
    j=json.loads(d[20:20+n].decode('utf-8'))
    off=20+n; blen=struct.unpack('<I',d[off:off+4])[0]; binc=d[off+8:off+8+blen]
    names=[m.get('name') for m in j.get('materials',[])]
    bad=[]
    for mesh in j.get('meshes',[]):
        for pr in mesh['primitives']:
            if 'TEXCOORD_0' not in pr['attributes']: continue
            a=j['accessors'][pr['attributes']['TEXCOORD_0']]
            bv=j['bufferViews'][a['bufferView']]
            stride=bv.get('byteStride') or 8
            start=bv.get('byteOffset',0)+a.get('byteOffset',0)
            raw=np.frombuffer(binc,dtype=np.uint8,count=a['count']*stride,offset=start)
            uv=np.frombuffer(raw.tobytes(),dtype='<f4').reshape(-1,stride//4)[:,:2]
            if len(np.unique(np.round(uv,4),axis=0))<=1:
                bad.append((names[pr.get('material',-1)] if pr.get('material',-1)>=0 else '?', a['count']))
    return bad
for p in sorted(glob.glob('public/assets/models/trucks/bodies/*/body.glb')):
    b=uvcheck(p)
    if b: print('%-12s ZERO-UV prims: %d  %s' % (p.split(os.sep)[-2], len(b), b[:3]))
print('scanned', len(glob.glob('public/assets/models/trucks/bodies/*/body.glb')))
