import bpy, sys, os, json
argv = sys.argv[sys.argv.index("--")+1:]
inp = argv[0]
bpy.ops.wm.read_factory_settings(use_empty=True)
ext = os.path.splitext(inp)[1].lower()
if ext == ".fbx": bpy.ops.import_scene.fbx(filepath=inp)
elif ext == ".obj": bpy.ops.wm.obj_import(filepath=inp)
elif ext == ".blend": bpy.ops.wm.open_mainfile(filepath=inp)
elif ext in (".glb",".gltf"): bpy.ops.import_scene.gltf(filepath=inp)
from mathutils import Vector
meshes = [o for o in bpy.context.scene.objects if o.type == "MESH"]
mins=[1e9]*3; maxs=[-1e9]*3
for o in meshes:
    for c in o.bound_box:
        w=o.matrix_world@Vector(c)
        for i in range(3):
            mins[i]=min(mins[i],w[i]); maxs[i]=max(maxs[i],w[i])
size=[round(maxs[i]-mins[i],2) for i in range(3)]
print("MJPROBE " + json.dumps({
 "mats": [m.name for m in bpy.data.materials],
 "imgs": [{"n": i.name, "f": i.filepath, "w": i.size[0]} for i in bpy.data.images],
 "size": size,
 "objs": [o.name for o in meshes][:12],
}))
