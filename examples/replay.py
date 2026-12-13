"""Place in src/replay.py. Four progressively bored holes, with a moving tool."""
import numpy as np

from tule import genau as g, outputs

stock = g.box(80, 36, 12)
bit = g.cylinder(5, 38, n=64)
with outputs.replay("replay", title="Boring a plate", fps=30, window=60, ground=-8,
                    camera=dict(azimuth=-65, elevation=34, target=[40,18,11], width=121)) as r:
    r.body("stock", finish="Aluminium")
    r.body("bit", bit, finish="Titanium nitride")
    r.add(stock, transforms={"bit": None}, chapter="Blank")
    for i, x in enumerate((13, 31, 49, 67)):
        # The vertical cylinder always extends above the stock. The new
        # pose covers all the material swept between tip heights.
        for j, z in enumerate(np.r_[np.linspace(21, -1, 34), np.linspace(0, 21, 16)]):
            pose = np.eye(4)
            pose[:3, 3] = x, 18, z
            if j < 34 and z < 12:
                stock = stock - bit.at(x, 18, z)
                r.patch("stock", None, stock)
            r.add(transforms={"bit": pose}, chapter=f"Hole {i+1}" if j == 0 else None)
        if i < 3:
            for dx in np.linspace(0, 18, 16)[1:-1]:
                pose[0, 3] = x+dx
                r.add(transforms={"bit": pose})
    r.add(transforms={"bit": None}, chapter="Result")
