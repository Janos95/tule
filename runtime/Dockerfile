# The CPU machine image (see DESIGN.md, "Pluggable backends"). Build context:
# the repository root (control/wrangler.jsonc sets it).
#   docker build --platform linux/amd64 -f runtime/Dockerfile -t tule-runtime .
# runtime/Dockerfile.cuda is the same stack on CUDA for GPU machines; keep them in step.
# tule_fidget: tule.sdf's engine, Python bindings to Fidget (implicit surfaces: JIT evaluation and
# meshing; fidget-py/), built as an abi3 wheel for this platform (x86_64 or arm64) in a stage of its own
FROM python:3.13-slim AS fidget
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates gcc libc6-dev \
 && rm -rf /var/lib/apt/lists/* \
 && curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain 1.95.0 \
 && /root/.cargo/bin/rustc --version \
 && pip install --no-cache-dir maturin==1.16.0
COPY fidget-py /src/fidget-py
RUN cd /src/fidget-py && PATH=/root/.cargo/bin:$PATH maturin build --release --locked -o /wheels

# meshoptimizer is an optional codec for geometry replays. Build for both
# machine architectures and the older of the two target C libraries.
FROM python:3.13-slim-bookworm AS meshopt
RUN apt-get update && apt-get install -y --no-install-recommends g++ \
 && pip wheel --no-cache-dir --no-deps --wheel-dir /wheels meshoptimizer==0.2.30a0

FROM python:3.13-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends openssh-server git git-lfs ca-certificates libgl1 libx11-6 ripgrep patch jq curl wget fonts-dejavu-core poppler-utils tini \
 && for p in mesa-libgallium libllvm19 libgl1-mesa-dri libglx-mesa0; do dpkg -L $p 2>/dev/null | while read -r f; do if [ -f "$f" ]; then rm -f "$f"; fi; done; done \
 && rm -rf /var/lib/apt/lists/* /etc/ssh/ssh_host_*
# gmsh meshes tule.fea's quadratic tetrahedra (thin walls, flexures; see python/tule/tetfe.py). It
# never loads Open CASCADE's sample data or its Tcl/Tk test harness (80 MB): their files go, the
# packages stay installed (as for Mesa below)
RUN apt-get update \
 && apt-get install -y --no-install-recommends gmsh \
 && rm -rf /usr/share/opencascade/data /usr/share/opencascade/samples \
 && dpkg-query -W -f '${Package}\n' | grep -E '^(libocct-draw-.*|libtcl8\.6|libtk8\.6)$' \
    | while read -r p; do dpkg -L $p | while read -r f; do if [ -f "$f" ]; then rm -f "$f"; fi; done; done \
 && gmsh --version \
 && rm -rf /var/lib/apt/lists/*
# datasheet sites often refuse curl's and wget's own names (403): they ask as a browser would
RUN printf 'user-agent = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36"\nlocation\n' > /root/.curlrc \
 && printf 'user_agent = Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36\n' >> /etc/wgetrc
# (OCP only needs libGL.so.1 to load; the Mesa drivers, 200 MB, are for rendering. Their files go but the
# packages stay installed, so apt keeps working: `apt-get install --reinstall` brings them back; libz3 stays,
# PrusaSlicer needs it)

# OCP links against VTK libraries at import (vtk is its only heavy dependency)
COPY runtime/prune_vtk.sh /tmp/prune_vtk.sh
RUN pip install --no-cache-dir cadquery-ocp==8.0.1.1.0 numpy scipy scikit-image pillow==11.3.0 websockets==17.4 pytest requests beautifulsoup4 trimesh lxml networkx pymupdf ezdxf python-fcl vl-convert-python==1.9.0.post1 manifold3d==3.5.5 \
 && sh /tmp/prune_vtk.sh && rm /tmp/prune_vtk.sh

# tule.sdf's Fidget bindings, from the stage above
RUN --mount=from=fidget,source=/wheels,target=/tmp/wheels pip install --no-cache-dir /tmp/wheels/*.whl \
 && python -c 'import tule_fidget'
RUN --mount=from=meshopt,source=/wheels,target=/tmp/wheels \
    pip install --no-cache-dir --no-deps /tmp/wheels/*.whl \
 && python -c 'import meshoptimizer'
# Prebuilt Genau (abi3). Install only the wheel for the target machine.
RUN --mount=type=bind,source=runtime/wheels,target=/tmp/genau \
    pip install --no-cache-dir --no-deps --no-index --find-links /tmp/genau genau==0.1.1 \
 && python -c 'import genau as g; assert g.cut(g.box(2), g.box(1)).removed.volume == 1'
RUN --mount=type=bind,source=python,target=/tmp/py,rw pip install --no-cache-dir --no-deps /tmp/py \
 && echo /workspace > "$(python -c 'import site; print(site.getsitepackages()[0])')/workspace.pth"
# (any script imports the project's lib/, as under tule build; appended, so it shadows nothing)
# the tule CLI: screenshot, inspect, docs, snapshot on the machine (and ssh/up from a laptop)
RUN --mount=type=bind,source=cli,target=/tmp/cli,rw pip install --no-cache-dir --no-deps /tmp/cli
COPY skills /opt/tule/skills
COPY templates/project /opt/tule/template
COPY runtime/tule_agent.py runtime/workspace.py runtime/saves.py runtime/local.py runtime/files.py runtime/annotations.py /opt/tule/
# git: saves go to the project's Tule remote (git-remote-tule, from the CLI); big
# files through Git LFS, with the pre-commit hook moving any it missed there
COPY runtime/git-hooks /opt/tule/git-hooks
RUN git config --system init.defaultBranch main \
 && git config --system user.name "Tule agent" && git config --system user.email "agent@tule.local" \
 && git lfs install --system --skip-repo \
 && git config --system core.hooksPath /opt/tule/git-hooks \
 && git config --system lfs.locksverify false \
 && git config --system --add credential.helper "" && git config --system --add credential.helper tule \
 && printf '# SSH sessions and commands start in the project\n[ "$PWD" = "$HOME" ] && [ -d /workspace ] && cd /workspace\n' | cat - /root/.bashrc > /tmp/rc && mv /tmp/rc /root/.bashrc

ENV TULE_WORKSPACE=/workspace PYTHONUNBUFFERED=1
WORKDIR /workspace
ENTRYPOINT ["tini", "--", "python", "/opt/tule/tule_agent.py"]
